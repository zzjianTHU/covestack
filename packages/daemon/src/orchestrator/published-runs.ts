import {randomUUID} from 'node:crypto';
import type {ActorIdentity, PublishedAgent, ServerWsEvent, Session, TaskRun, WorktreeRecord} from '@coveworker/shared';
import {CollaborationStore, RequestError, atomic} from '../db/collaboration.js';
import {mapEngineRow,mapSessionRow,mapGoalRow,mapMessageRow,mapTaskRunRow} from '../db/database.js';
import type {RunTokens} from '../mcp/scope.js';
import type {WorkerTaskResult,WorkerTaskHooks} from '../workers/types.js';
import {RemoteRunFailed,SshWorkerNode} from '../workers/ssh-worker.js';
import type {WorkerRegistry} from '../workers/registry.js';
import {resolveApiConnection} from '../adapters/api-engine.js';

interface Submission {
  content:string; title?:string; publishedAgentId?:string; execNodeId?:string;
  clientRequestId?:string; baseCommitSha?:string; syncLocalChanges?:boolean;
  modelOverride?:string; effortOverride?:string; track?:string; roleId?:string;
}
export interface PatchSnapshot {
  patch: string;
  patchDigest: string;
  baseCommitSha: string;
  sourceHeadSha: string;
  filesChanged: string[];
  trackedAdditions: string[];
}
interface DispatchContext {
  goalId?: string;
  metadata?: Record<string, unknown>;
  handoff?: {
    source: TaskRun;
    snapshot?: PatchSnapshot;
    fork: boolean;
    record: () => void;
  };
}
export class PublishedRuns {
  constructor(readonly store:CollaborationStore, readonly registry:WorkerRegistry,readonly tokens:RunTokens,
    readonly broadcast:(e:ServerWsEvent)=>void,readonly port:()=>number) {}
  private closing = false;
  private readonly recovery = new Set<Promise<void>>();

  async close() {
    this.closing = true;
    for (const node of this.store.nodes()) this.worker(node.id).detach();
    await Promise.allSettled(this.recovery);
  }

  private finish(run:TaskRun,result:WorkerTaskResult,failure?:RemoteRunFailed) {
    const s=this.store, now=Date.now(), head=result.headCommitSha || run.baseCommitSha;
    const id='msg-'+randomUUID();
    atomic(s.db,()=>{
      if (!s.run(`UPDATE task_runs SET status=?,error=?,token_input=?,token_output=?,head_commit_sha=?,handoff_summary=?,finished_at=?
        WHERE id=? AND status IN ('running','stalled')`,failure?'failed':'completed',failure?.message ?? null,result.inputTokens,result.outputTokens,head,result.handoffSummary,now,run.id).changes)
        throw new Error('aborted');
      s.run("UPDATE sessions SET status=?,head_commit_sha=?,token_used=token_used+?,updated_at=? WHERE id=?",failure?'error':'idle',head,result.inputTokens+result.outputTokens,now,run.sessionId);
      s.run('UPDATE worktrees SET head_commit_sha=? WHERE id=?',head,run.worktreeId || null);
      s.run("INSERT INTO messages(id,session_id,sender_type,role_id,content,created_at) VALUES(?,?,'role',?,?,?)",id,run.sessionId,run.roleId,result.finalText,now);
    });
    this.broadcast({type:'message:created',payload:{sessionId:run.sessionId,messageId:id}});
    return mapMessageRow(s.row('SELECT * FROM messages WHERE id=?',id)!);
  }

  private hooks(run:TaskRun,engineType:string):WorkerTaskHooks {
    const s=this.store, payload={runId:run.id,sessionId:run.sessionId,goalId:run.goalId,roleId:run.roleId};
    return {
      onHeartbeat:()=>s.run('UPDATE task_runs SET last_heartbeat_at=? WHERE id=?',Date.now(),run.id),
      onTextDelta:delta=>this.broadcast({type:'run:delta',payload:{...payload,delta}}),
      onTraceStep:step=>this.broadcast({type:'run:trace',payload:{...payload,step}}),
      onPlanUpdate:items=>this.broadcast({type:'run:plan',payload:{...payload,items}}),
      onExternalSessionId:id=>s.run('UPDATE sessions SET external_session_id=? WHERE id=?',id,run.sessionId),
      onRateLimit:(_id,_message,ms)=>s.run('UPDATE node_engines SET cooldown_until=? WHERE node_id=? AND engine_id=?',Date.now()+ms,run.workerNodeId,engineType)
    };
  }

  reconcileActiveRuns() {
    const s=this.store;
    atomic(s.db,()=>{
      s.run(`UPDATE sessions SET status='error',updated_at=? WHERE id IN
        (SELECT r.session_id FROM task_runs r JOIN exec_nodes n ON n.id=r.worker_node_id WHERE r.status='queued')`,Date.now());
      s.run(`UPDATE task_runs SET status='failed',error='Daemon restarted before dispatch',finished_at=?
        WHERE status='queued' AND worker_node_id IN (SELECT id FROM exec_nodes)`,Date.now());
    });
    for (const row of s.rows(`SELECT r.*, e.type AS engine_type FROM task_runs r JOIN exec_nodes n ON n.id=r.worker_node_id
      JOIN engines e ON e.id=r.engine_id WHERE r.status IN ('running','stalled')`)) {
      const run=mapTaskRunRow(row), worker=this.worker(run.workerNodeId);
      const recover=async()=>{
        try {
          const result=await worker.attach(run.id,run.engineId,this.hooks(run,row.engine_type));
          if (!this.closing) this.finish(run,result);
        } catch(err) {
          if (this.closing) return;
          if (err instanceof RemoteRunFailed && s.row('SELECT status FROM task_runs WHERE id=?',run.id)?.status!=='cancelled') {
            this.finish(run,err.result,err);
          } else if(s.run("UPDATE task_runs SET status='stalled' WHERE id=? AND status IN ('running','stalled')",run.id).changes) {
            // A missing transport is inconclusive. Keep the journal recoverable.
            return;
          }
        }
        if(!this.closing) {
          this.broadcast({type:'run:status',payload:{run:mapTaskRunRow(s.row('SELECT * FROM task_runs WHERE id=?',run.id)!)}});
          this.broadcast({type:'session:updated',payload:{session:mapSessionRow(s.row('SELECT * FROM sessions WHERE id=?',run.sessionId)!)}});
        }
      };
      const task=worker.slot(recover);
      this.recovery.add(task);
      void task.finally(()=>this.recovery.delete(task));
    }
  }
  worker(id:string) {
    const node=this.store.nodes().find(n=>n.id===id);
    if(!node) throw new RequestError(404,'Unknown node');
    let worker=this.registry.getNode(id);
    if(!(worker instanceof SshWorkerNode) || worker.node.repoPath!==node.repoPath) {
      worker=new SshWorkerNode(node); this.registry.registerNode(worker);
    }
    return worker as SshWorkerNode;
  }
  agent(actor:ActorIdentity, projectId:string, input:Submission):PublishedAgent {
    if(!input.publishedAgentId && actor.kind==='owner') {
      const role=this.store.row('SELECT * FROM roles WHERE id=?',input.roleId || 'role-backend');
      if(!role) throw new RequestError(400,'Unknown role');
      return {id:'',projectId,roleId:role.id,name:role.name,description:'',enabled:true,engineId:role.primary_engine_id,
        engineType:this.store.row('SELECT type FROM engines WHERE id=?',role.primary_engine_id)!.type,
        permission:role.permission==='read_only'?'read_only':'worktree_write',nodeIds:this.store.nodes(projectId).map(n=>n.id),
        allowHandoff:false,dailyRunLimit:Infinity,dailyTokenLimit:Infinity,createdAt:0,updatedAt:0};
    }
    const agent=this.store.agents(actor).find(a=>a.id===input.publishedAgentId && a.projectId===projectId && a.enabled);
    if(!agent) throw new RequestError(403,'Published Agent access denied');
    return agent;
  }
  treeRequest<T>(tree: WorktreeRecord, op: string, args: Record<string, unknown> = {}) {
    return this.worker(tree.execNodeId || 'local-'+tree.projectId).request<T>(op, {
      treeId:tree.id, baseCommitSha:tree.baseCommitSha, baseBranch:tree.baseBranch,
      ...(!tree.execNodeId ? {localTreePath:tree.path} : {}), ...args,
    });
  }

  async submit(actor:ActorIdentity,projectId:string,input:Submission,existing?:Session, ctx:DispatchContext={}) {
    const plan=await this.plan(actor,projectId,input,existing,ctx);
    atomic(this.store.db,plan.reserve);
    return plan.execute();
  }

  async plan(actor:ActorIdentity,projectId:string,input:Submission,existing?:Session, ctx:DispatchContext={}) {
    const s=this.store;
    let agent=this.agent(actor,projectId,input);
    if ((ctx.goalId || ctx.handoff) && input.roleId && input.roleId!==agent.roleId)
      throw new RequestError(400,'Target role differs from published agent');
    if(!ctx.handoff && existing && existing.publishedAgentId && existing.publishedAgentId!==agent.id) throw new RequestError(403,'Session is bound to another agent');
    const explicit=input.execNodeId || (ctx.handoff && !agent.nodeIds.includes(existing?.execNodeId || '') ? undefined : existing?.execNodeId);
    if(explicit && (!agent.nodeIds.includes(explicit) || (!ctx.handoff && existing?.execNodeId && explicit!==existing.execNodeId)))
      throw new RequestError(403,'Execution node access denied');
    const engine=mapEngineRow(s.row('SELECT * FROM engines WHERE id=?',agent.engineId)!);
    if (engine.type==='api') {
      const conn=resolveApiConnection(engine);
      if (!conn.baseUrl || (!conn.apiKey && !conn.isLocalEndpoint)) {
        throw new RequestError(503,`直连 API 引擎「${engine.name}」尚未配置有效的 Base URL 或 API Key`,'engine_unavailable');
      }
      engine.envVars={...(engine.envVars || {}),COVE_API_FORMAT:conn.apiFormat,COVE_API_BASE_URL:conn.baseUrl,COVE_API_KEY:conn.apiKey};
    }
    let localSnapshot:PatchSnapshot|undefined;
    let pinnedLocalBase:string|undefined;
    if(actor.kind==='owner' && input.syncLocalChanges && !existing) {
      const proj=s.row('SELECT repo_path FROM projects WHERE id=?',projectId);
      const localWorker=this.worker('local-'+projectId);
      const localProbe=await localWorker.probeNode({mock:[]});
      if(!localProbe.headSha || !proj?.repo_path) throw new RequestError(409,'本机项目尚未初始化 Git Commit，无法同步补丁');
      pinnedLocalBase=localProbe.headSha;
      const snap=await localWorker.request<PatchSnapshot>('export_patch',{localTreePath:proj.repo_path,baseCommitSha:pinnedLocalBase});
      if(snap.filesChanged.length>0) localSnapshot=snap;
    }
    const candidates=explicit?[explicit]:agent.nodeIds.slice().sort((a,b)=>Number(this.worker(b).node.status==='online')-Number(this.worker(a).node.status==='online'));
    let selected:SshWorkerNode|undefined, sha:string|undefined;
    let failure=new RequestError(503,'No granted node available','engine_unavailable');
    for(const id of candidates) {
      const worker=this.worker(id);
      const probe=await worker.probeNode({[engine.type]:engine.type==='mock'||engine.type==='api'?[]:[engine.binaryPath,engine.type==='gemini'?'agy':engine.type]});
      s.saveProbe(id,probe);
      if(!probe.ok || !worker.supportsEngine(engine.type)) {
        failure=new RequestError(503,probe.ok?'Unsupported engine':probe.message,probe.ok?'engine_unavailable':probe.category); continue;
      }
      const binary=probe.engines.find(e=>e.engineType===engine.type)?.binaryPath;
      if(binary) engine.binaryPath=binary;
      sha=pinnedLocalBase || input.baseCommitSha || existing?.baseCommitSha || probe.headSha || undefined;
      if (sha && (ctx.goalId || ctx.handoff || pinnedLocalBase)) {
        try { await worker.request('verify_base',{baseCommitSha:sha}); }
        catch {
          failure=new RequestError(409,pinnedLocalBase?'远端节点尚未拉取本机当前基线 Commit，请先 git push / fetch 同步提交历史':'Pinned base commit unavailable on target node');
          continue;
        }
      }
      selected=worker; break;
    }
    if(!selected || !sha) throw failure;
    const worker=selected, base=sha;
    const sid=existing?.id || 'sess-'+randomUUID(), goalId=existing ? existing.goalId : ctx.goalId || 'goal-'+randomUUID();
    const rid='run-'+randomUUID(), now=Date.now(),member=actor.kind==='member'?actor.id:null;
    const role=s.row('SELECT * FROM roles WHERE id=?',agent.roleId)!;
    const readSession=()=>mapSessionRow(s.row('SELECT * FROM sessions WHERE id=?',sid)!);
    const readRun=()=>mapTaskRunRow(s.row('SELECT * FROM task_runs WHERE id=?',rid)!);
    const notifyRun=()=>this.broadcast({type:'run:status',payload:{run:readRun()}});
    const reserve=()=>{
      // Re-authorize after network I/O; quota check and reservation share the same write lock.
      agent=this.agent(actor,projectId,input);
      if(!agent.nodeIds.includes(worker.id) || agent.engineId!==engine.id || agent.roleId!==role.id ||
        (member && !s.row('SELECT 1 FROM workspace_members WHERE id=? AND active=1',member))) throw new RequestError(403,'Grant changed');
      if(existing && s.row("SELECT 1 FROM task_runs WHERE session_id=? AND status IN ('queued','running','stalled')",sid))
        throw new RequestError(409,'Session already has an active run');
      if (existing) {
        const current=readSession();
        if (current.worktreeId!==existing.worktreeId || current.publishedAgentId!==existing.publishedAgentId ||
          current.execNodeId!==existing.execNodeId || current.externalSessionId!==existing.externalSessionId)
          throw new RequestError(409,'Session changed during dispatch');
      }
      if (ctx.handoff) {
        const latest=s.row("SELECT id FROM task_runs WHERE session_id=? AND status='completed' ORDER BY finished_at DESC,rowid DESC LIMIT 1",sid);
        if (latest?.id!==ctx.handoff.source.id) throw new RequestError(409,'Source run changed');
        if (member && existing?.publishedAgentId && !s.row('SELECT allow_handoff FROM published_agents WHERE id=?',existing.publishedAgentId)?.allow_handoff)
          throw new RequestError(403,'Source agent disallows handoff');
      }
      const usage=s.usage(actor,agent.id);
      if(usage.runs>=agent.dailyRunLimit) throw new RequestError(429,'已达该 Agent 24 小时调用次数上限');
      if(usage.tokens>=agent.dailyTokenLimit) throw new RequestError(429,'已达该 Agent 24 小时 Token 额度上限');
      if(!existing) {
        const title=input.title || input.content.slice(0,80);
        if (!ctx.goalId) s.run('INSERT INTO goals(id,project_id,title,description,track,assigned_role_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
          goalId,projectId,title,input.content,input.track||'main',role.id,now,now);
        s.run(`INSERT INTO sessions(id,project_id,title,mode,role_id,goal_id,initiator_member_id,initiator_name,published_agent_id,exec_node_id,base_commit_sha,created_at,updated_at)
          VALUES(?,?,?,'worker',?,?,?,?,?,?,?,?,?)`,sid,projectId,title,role.id,goalId,member,actor.name,agent.id||null,worker.id,base,now,now);
      }
      s.run("UPDATE sessions SET status='running',updated_at=? WHERE id=?",now,sid);
      s.run(`INSERT INTO task_runs(id,session_id,project_id,goal_id,role_id,worker_node_id,engine_id,status,started_at,last_heartbeat_at,initiator_member_id,published_agent_id,client_request_id,base_commit_sha,parent_run_id)
        VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?)`,rid,sid,projectId,goalId||null,role.id,worker.id,engine.id,now,now,member,agent.id||null,input.clientRequestId||null,base,ctx.handoff?.source.id || null);
    };
    const execute=async()=>{
      const messageId='msg-'+randomUUID();
      s.run("INSERT INTO messages(id,session_id,sender_type,content,created_at,metadata) VALUES(?,?,'user',?,?,?)",messageId,sid,input.content,now,JSON.stringify(ctx.metadata || null));
      this.broadcast({type:'message:created',payload:{sessionId:sid,messageId}});
      const userMessage=mapMessageRow(s.row('SELECT * FROM messages WHERE id=?',messageId)!);
      notifyRun();
      this.broadcast({type:'session:updated',payload:{session:readSession()}});
      const payload={runId:rid,sessionId:sid,goalId,roleId:role.id};
      try {
        const result=await worker.slot(async ()=>{
          if(this.closing) throw new Error('Daemon closing');
          if(!s.run("UPDATE task_runs SET status='running' WHERE id=? AND status='queued'",rid).changes) throw new Error('aborted');
          notifyRun();
          const sourceNode=existing?.execNodeId || 'local-'+projectId;
          const reuse=existing?.worktreeId && sourceNode===worker.id && !ctx.handoff?.fork;
          const persistentTree=!!(reuse || ctx.handoff || ctx.goalId || localSnapshot || agent.permission==='worktree_write');
          const treeId=reuse ? existing!.worktreeId! : persistentTree ? (ctx.goalId?'fanout-':'tree-')+randomUUID() : rid;
          const localTreePath=reuse ? s.row('SELECT path FROM worktrees WHERE id=? AND exec_node_id IS NULL',treeId)?.path : undefined;
          const reset=!!ctx.handoff && (ctx.handoff.source.engineId!==engine.id ||
            existing?.publishedAgentId!==(agent.id||null) || sourceNode!==worker.id || !reuse || existing?.roleId!==role.id);
          const seedSnapshot=ctx.handoff?.snapshot || localSnapshot;
          if(persistentTree) {
            const tree=await worker.request<{path:string;branchName:string}>('prepare_worktree',{
              treeId,localTreePath,requireExisting:!!reuse,baseCommitSha:base,permission:'worktree_write'});
            try {
              if (!reuse && seedSnapshot) await worker.request('import_patch',{treeId,...seedSnapshot});
              if(readRun().status==='cancelled') throw new Error('aborted');
              atomic(s.db,()=>{
                s.run(`INSERT OR IGNORE INTO worktrees(id,project_id,goal_id,branch_name,path,base_branch,exec_node_id,base_commit_sha,created_at)
                  VALUES(?,?,?,?,?,?,?,?,?)`,treeId,projectId,goalId||null,tree.branchName,tree.path,base,worker.id,base,Date.now());
                s.run('UPDATE goals SET worktree_id=? WHERE id=? AND (SELECT count(*) FROM sessions WHERE goal_id=?)=1',treeId,goalId||null,goalId||null);
                s.run('UPDATE task_runs SET worktree_id=? WHERE id=?',treeId,rid);
                s.run(`UPDATE sessions SET worktree_id=?,role_id=?,published_agent_id=?,exec_node_id=?,base_commit_sha=?,
                  external_session_id=CASE WHEN ? THEN NULL ELSE external_session_id END WHERE id=?`,
                  treeId,role.id,agent.id||null,worker.id,base,+reset,sid);
                ctx.handoff?.record();
              });
            } catch(err) {
              if (!reuse) await worker.request('cleanup',{treeId});
              throw err;
            }
          }
          if(readRun().status==='cancelled') throw new Error('aborted');
          const token=this.tokens.issue({projectId,sessionId:sid,goalId,permission:agent.permission,memberId:member,published:!!agent.id});
          try {
            return await worker.execute({...payload,projectId,roleSlug:role.slug,engine,
              model:input.modelOverride || role.primary_model,
              effort:input.effortOverride || role.primary_effort,
              permission:agent.permission,
              treeId,localTreePath,persistentTree,cwd:worker.node.repoPath!,baseCommitSha:base,prompt:input.content,systemPrompt:role.system_prompt,
              resumeSessionId:reset ? null : existing?.externalSessionId,mcpHttpUrl:'http://127.0.0.1:'+this.port()+'/mcp?projectId='+encodeURIComponent(projectId)+'&mcpToken='+token},
              this.hooks(readRun(),engine.type));
          } finally {this.tokens.active.delete(token);}
        });
        const assistant=this.finish(readRun(),result);
        const chatResult={runs:[readRun()],userMessage,assistantMessages:[assistant]};
        return existing ? chatResult : {session:readSession(),goal:mapGoalRow(s.row('SELECT * FROM goals WHERE id=?',goalId)!),chatResult};
      } catch(err) {
        if(this.closing) throw err;
        if (err instanceof RemoteRunFailed && readRun().status!=='cancelled') {
          this.finish(readRun(),err.result,err);
          throw err;
        }
        const cancelled=readRun().status==='cancelled'||/aborted/i.test(String(err));
        s.run('UPDATE task_runs SET status=?,error=?,finished_at=? WHERE id=?',cancelled?'cancelled':'failed',String(err),Date.now(),rid);
        s.run('UPDATE sessions SET status=?,updated_at=? WHERE id=?',cancelled?'idle':'error',Date.now(),sid);
        throw err;
      } finally {
        if (!this.closing) {
          notifyRun();
          this.broadcast({type:'session:updated',payload:{session:readSession()}});
        }
      }
    };
    return {reserve,execute,base,branch:()=>({session:readSession(),run:readRun(),worktreeId:readSession().worktreeId})};
  }
  cancel(run:Pick<TaskRun,'id'>) {
    const row=this.store.row("SELECT session_id FROM task_runs WHERE id=? AND status IN ('running','queued','stalled')",run.id);
    if (!row) return;
    this.store.run("UPDATE sessions SET status='idle',updated_at=? WHERE id=?",Date.now(),row.session_id);
    this.store.run("UPDATE task_runs SET status='cancelled',finished_at=? WHERE id=? AND status IN ('queued','running','stalled')",Date.now(),run.id);
    this.registry.cancelRunAnywhere(run.id);
  }
}
