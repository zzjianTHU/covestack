import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type {Express,Request,Response,NextFunction} from 'express';
import {ChatRequestSchema,LaunchTaskSchema,CreateMemberSchema,RevokeMemberSchema,CreateNodeSchema,ProbeNodeSchema,
  CreatePublishedAgentSchema,UpdatePublishedAgentSchema,ShareSessionSchema,type ActorIdentity,type ExecNode,type ProjectBoardSnapshot} from '@coveworker/shared';
import {Access,digest,secret,unauthorized} from './access.js';
import {CollaborationStore,RequestError} from '../db/collaboration.js';
import {mapProjectRow,mapSessionRow,mapWorktreeRow} from '../db/database.js';
import {SshWorkerNode} from '../workers/ssh-worker.js';
import {PublishedRuns} from '../orchestrator/published-runs.js';
import type {PmoOrchestrator} from '../orchestrator/pmo.js';
import {DiffFeedbackSchema,HandoffSessionSchema,FanoutTaskSchema,type WorktreeFileManifest,type WorktreeFileDiff,type Decision} from '@coveworker/shared';
import {atomic} from '../db/collaboration.js';
import {mapGoalRow,mapDecisionRow} from '../db/database.js';
import {createDecisionRecord} from '../orchestrator/decisions.js';
import {scanDestructiveDbChanges} from '../delivery/db-guard.js';
import type {PatchSnapshot} from '../orchestrator/published-runs.js';
import {ZodError} from 'zod';

import {mountPreview} from './preview.js';

export function mountCollaboration(app:Express,access:Access,runs:PublishedRuns,pmo:PmoOrchestrator,disconnect:(member:string)=>void, notifyDecision:(decision:Decision)=>void) {
  const s=runs.store;
  const actor=(res:Response)=>res.locals.actor as ActorIdentity;
  const route=(fn:(req:Request,res:Response,next:NextFunction)=>unknown)=>(req:Request,res:Response,next:NextFunction)=>
    Promise.resolve().then(()=>fn(req,res,next)).catch(err=>{
      res.status(err instanceof RequestError?err.status:err instanceof ZodError?400:500).json({error:err.message,...(err.category?{category:err.category}:{})});
    });
  const deny=()=>{throw new RequestError(403,'Access denied');};
  mountPreview(app,access,runs);
  app.use('/api',route((req,res,next)=>{
    if (req.method === 'OPTIONS') return next();
    if (req.path === '/peer/info' || req.path.startsWith('/peer/v1/')) return next();
    const who=access.actor(req);
    if(!who) return res.status(401).json({error:unauthorized});
    res.locals.actor=who;
    if(who.kind==='owner') return next();
    const pid=who.projectIds[0];
    if(req.query.projectId!==undefined && req.query.projectId!==pid) deny();
    const [_,collection,id,action,extra,...rest]=req.path.split('/');
    if(collection==='projects' && id && id!==pid) deny();
    if(req.method==='GET' && ['/auth/whoami','/projects','/sessions','/published-agents','/worktrees'].includes(req.path)) return next();
    if(!extra && !rest.length && collection==='projects' && id===pid && req.method==='GET' && ['board','nodes','published-agents','needs-you'].includes(action)) return next();
    if(['/projects/'+pid+'/tasks/launch','/projects/'+pid+'/tasks/fanout'].includes(req.path) && req.method==='POST') return next();
    if(collection==='sessions' && action==='questions' && extra && rest.length===1 && rest[0]==='answer' && req.method==='POST' && access.visible(who,id,true)) return next();
    if(collection==='sessions' && id && !extra && !rest.length &&
       (req.method==='GET' && ['messages','runs'].includes(action) || req.method==='POST' && ['chat','cancel','share','diff-feedback','handoff','request-merge'].includes(action)) &&
       access.visible(who,id,req.method==='POST')) return next();
    if(collection==='worktrees' && req.method==='GET' && ((action==='diff' && (!extra || ['files','file'].includes(extra))) || (action==='patch' && !extra)) && !rest.length &&
      s.sessions(who).some(v=>v.worktreeId===id)) return next();
    return deny();
  }));
  app.get('/api/auth/whoami',(req,res)=>{
    const who=actor(res);res.json({actor:who,projects:s.projects(who),nodes:s.visibleNodes(who),publishedAgents:s.agents(who)});
  });
  app.get('/api/projects',(req,res,next)=>actor(res).kind==='member'?res.json(s.projects(actor(res))):next());
  app.get('/api/sessions',(req,res,next)=>actor(res).kind==='member'?res.json(s.sessions(actor(res))):next());
  app.get('/api/worktrees',(req,res,next)=>{
    const who=actor(res); if(who.kind==='owner') return next();
    const ids=new Set(s.sessions(who).map(v=>v.worktreeId));
    res.json(s.rows('SELECT * FROM worktrees WHERE project_id=?',who.projectIds[0]).filter(w=>ids.has(w.id)).map(mapWorktreeRow).map(w=>({...w,path:'',snapshotPath:null})));
  });
  app.get('/api/projects/:id/board',(req,res,next)=>{
    const who=actor(res);
    const member=who.kind==='owner' && req.headers['x-cove-board-member'] ? String(req.headers['x-cove-board-member']) : who.kind==='member'?who.id:null;
    if(member) {
      const identity:ActorIdentity={kind:'member',id:member,name:'',projectIds:[String(req.params.id)]};
      const visible=s.sessions(identity);
      const sessionIds=new Set(visible.map(v=>v.id)), goals=new Set(visible.map(v=>v.goalId)), trees=new Set(visible.map(v=>v.worktreeId));
      const json=res.json.bind(res);
      res.json=(board:ProjectBoardSnapshot)=>json({project:s.projects(identity)[0],goals:board.goals.filter(g=>goals.has(g.id)),
        dependencies:(board.dependencies || []).filter(d=>goals.has(d.fromGoalId) && goals.has(d.toGoalId)),
        ideas:[],decisions:[],worktrees:board.worktrees.filter(w=>trees.has(w.id)).map(w=>({...w,path:'',snapshotPath:null})),
        activeRuns:board.activeRuns.filter(r=>sessionIds.has(r.sessionId))});
    }
    next();
  });
  app.get('/api/sessions/:id/runs',(req,res)=>res.json(s.rows('SELECT * FROM task_runs WHERE session_id=? ORDER BY started_at',req.params.id).map(mapTaskRunRow)));
  app.post('/api/sessions/:id/share',route((req,res)=>{
    const {shared}=ShareSessionSchema.parse(req.body);
    if(!s.run('UPDATE sessions SET visibility=?,updated_at=? WHERE id=?',shared?'shared':'private',Date.now(),req.params.id).changes) throw new RequestError(404,'Unknown session');
    const session=mapSessionRow(s.row('SELECT * FROM sessions WHERE id=?',req.params.id)!);
    runs.broadcast({type:'session:updated',payload:{session}}); res.json(session);
  }));
  app.get('/api/projects/:id/members',(req,res)=>res.json(s.members(String(req.params.id))));
  app.post('/api/projects/:id/members',route((req,res)=>{
    const {name}=CreateMemberSchema.parse(req.body), token=secret(),id='member-'+randomUUID();
    s.run('INSERT INTO workspace_members(id,project_id,name,token_hash,created_at) VALUES(?,?,?,?,?)',id,req.params.id,name,digest(token).toString('hex'),Date.now());
    res.status(201).json({member:s.members(String(req.params.id)).find(m=>m.id===id),token});
  }));
  const memberRuns=(id:string)=>{
    if(!s.row('SELECT 1 FROM workspace_members WHERE id=?',id)) throw new RequestError(404,'Unknown member');
    return s.rows("SELECT id,status FROM task_runs WHERE initiator_member_id=? AND status IN ('queued','running','stalled')",id);
  };
  app.get('/api/members/:id/revoke-preview',route((req,res)=>{
    const active=memberRuns(String(req.params.id));res.json({memberId:req.params.id,queuedRuns:active.filter(r=>r.status==='queued').length,runningRuns:active.filter(r=>r.status!=='queued').length});
  }));
  app.post('/api/members/:id/revoke',route((req,res)=>{
    const {terminateRunning}=RevokeMemberSchema.parse(req.body||{});
    const id=String(req.params.id),active=memberRuns(id);
    s.run('UPDATE workspace_members SET active=0,revoked_at=COALESCE(revoked_at,?) WHERE id=?',Date.now(),id);
    disconnect(id);
    for(const [token,scope] of runs.tokens.active) if(scope.memberId===id) runs.tokens.active.delete(token);
    for(const run of active) if(terminateRunning || run.status==='queued') runs.cancel({id:run.id});
    res.json({ok:true});
  }));
  app.get('/api/projects/:id/nodes',(req,res)=>res.json(s.visibleNodes(actor(res)).filter(n=>n.projectId===req.params.id)));
  app.post(['/api/projects/:id/nodes','/api/projects/:id/nodes/probe'],route(async(req,res)=>{
    const save=req.path.endsWith('/nodes');
    const data=save?CreateNodeSchema.parse(req.body):ProbeNodeSchema.parse(req.body);
    if(data.kind==='ssh' && !data.sshHost) throw new RequestError(400,'sshHost required');
    const now=Date.now();
    const node:ExecNode={...data,id:'node-'+randomUUID(),name:'probe',maxConcurrency:2,projectId:String(req.params.id),status:'offline',createdAt:now,updatedAt:now,activeRunCount:0,capabilities:[]};
    const probe=await new SshWorkerNode(node).probeNode();
    if(!save) return res.json(probe);
    const {name,maxConcurrency}=CreateNodeSchema.parse(req.body);
    s.run('INSERT INTO exec_nodes(id,project_id,name,kind,ssh_host,repo_path,max_concurrency,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      node.id,node.projectId,name,data.kind,data.sshHost||'',data.repoPath,maxConcurrency,now,now);
    s.saveProbe(node.id,probe);runs.worker(node.id);
    res.status(201).json(s.nodes(node.projectId).find(n=>n.id===node.id));
  }));
  app.post('/api/nodes/:id/probe',route(async(req,res)=>{
    const worker=runs.worker(String(req.params.id));
    const probe=await worker.probeNode();
    s.saveProbe(worker.id,probe);
    res.json(probe);
  }));
  app.delete('/api/nodes/:id',route((req,res)=>{
    const id=String(req.params.id);
    if(s.row("SELECT 1 FROM worktrees WHERE exec_node_id=? AND status='active'",id) ||
       s.row("SELECT 1 FROM task_runs WHERE worker_node_id=? AND status IN ('running','queued','stalled')",id) ||
       id.startsWith('local-')) throw new RequestError(409,'Node in use');
    s.run('DELETE FROM exec_nodes WHERE id=?',id);runs.registry.unregisterNode(id);res.json({ok:true});
  }));
  app.get(['/api/published-agents','/api/projects/:id/published-agents'],(req,res)=>res.json(s.agents(actor(res)).filter(a=>!req.params.id||a.projectId===req.params.id)));
  app.post(['/api/published-agents','/api/projects/:id/published-agents'],route((req,res)=>{
    const data=CreatePublishedAgentSchema.parse({...req.body,projectId:req.params.id||req.body.projectId});
    res.status(201).json(s.saveAgent(actor(res),data));
  }));
  app.patch('/api/published-agents/:id',route((req,res)=>{
    const old=s.agents(actor(res)).find(a=>a.id===req.params.id);
    if(!old) throw new RequestError(404,'Unknown published agent');
    res.json(s.saveAgent(actor(res),{...old,...UpdatePublishedAgentSchema.parse(req.body)},old.id));
  }));
  app.delete('/api/published-agents/:id',(req,res)=>{s.run('DELETE FROM published_agents WHERE id=?',req.params.id);res.json({ok:true});});

  const pending=new Map<string,{path:string;result:Promise<unknown>}>();
  async function respondOnce(req:Request,res:Response,id:string|undefined,status:number,execute:()=>Promise<unknown>) {
    const who=actor(res),clientRequestId=req.get('Idempotency-Key') ?? id;
    if(clientRequestId!==undefined && (!clientRequestId || clientRequestId.length>256)) throw new RequestError(400,'Invalid idempotency key');
    if(!clientRequestId) return res.status(status).json(await execute());
    const key=JSON.stringify([who.id,clientRequestId]),path=req.path;
    const old=s.row('SELECT * FROM idempotency_keys WHERE actor_key=? AND client_request_id=?',who.id,clientRequestId);
    if(old) {
      if(old.method_path!==path) throw new RequestError(409,'Idempotency key used for another resource');
      return res.status(old.response_status).json(JSON.parse(old.response_json));
    }
    const inflight=pending.get(key);
    if(inflight) {
      if(inflight.path!==path) throw new RequestError(409,'Idempotency key used for another resource');
      return res.status(status).json(await inflight.result);
    }
    const result=Promise.resolve().then(execute).then(body=>{
      s.run('INSERT INTO idempotency_keys VALUES(?,?,?,?,?,?)',who.id,clientRequestId,path,status,JSON.stringify(body),Date.now());
      return body;
    });
    pending.set(key,{path,result});
    try {res.status(status).json(await result);} finally {pending.delete(key);}
  }
  app.post(['/api/projects/:id/tasks/launch','/api/sessions/:id/chat'],route(async(req,res)=>{
    const launch=req.path.endsWith('/tasks/launch'),who=actor(res),id=String(req.params.id);
    const data=(launch?LaunchTaskSchema:ChatRequestSchema).parse(req.body);
    const row=!launch?s.row('SELECT * FROM sessions WHERE id=?',id):undefined;
    if(!launch && !row) throw new RequestError(404,'Unknown session');
    if(row?.pmo_role==='archived_readonly') throw new RequestError(400,'该 PMO 班次已换班归档为只读');
    const clientRequestId=req.get('Idempotency-Key')??data.clientRequestId;
    if(clientRequestId!==undefined && (!clientRequestId || clientRequestId.length>256)) throw new RequestError(400,'Invalid idempotency key');
    const selected=!!(data.publishedAgentId||data.execNodeId||data.baseCommitSha||row?.exec_node_id||who.kind==='member');
    const input={...data,roleId:data.roleId || row?.role_id,clientRequestId,...(who.kind==='owner' && !data.publishedAgentId && row?.published_agent_id ? {publishedAgentId:row.published_agent_id}:{})};
    if(selected) runs.agent(who,launch?id:row!.project_id,input);
    const isAsync=!launch && (('async' in data && data.async===true) || req.query.async==='1');
    if(isAsync) {
      return respondOnce(req,res,clientRequestId,202,async()=>{
        if(selected) {
          const plan=await runs.plan(who,row!.project_id,input,mapSessionRow(row!));
          atomic(s.db,plan.reserve);
          void plan.execute().catch(err=>console.error('[CoveWorker Daemon] async published chat failed:',err));
        } else {
          void pmo.handleChat(id,data).catch(err=>console.error('[CoveWorker Daemon] async chat failed:',err));
        }
        return {accepted:true,sessionId:id};
      });
    }
    const status=launch?201:200;
    const execute=()=>selected?runs.submit(who,launch?id:row!.project_id,input,row?mapSessionRow(row):undefined):
      launch?pmo.launchTaskFromPrompt(id,LaunchTaskSchema.parse(data)):pmo.handleChat(id,data);
    return respondOnce(req,res,clientRequestId,status,execute);
  }));
  function sessionById(id:string) {
    const row=s.row('SELECT * FROM sessions WHERE id=?',id);
    if(!row) throw new RequestError(404,'Unknown session');
    return mapSessionRow(row);
  }
  function activeTree(id?:string|null) {
    const row=s.row("SELECT * FROM worktrees WHERE id=? AND status='active'",id || null);
    if(!row) throw new RequestError(404,'Active worktree required');
    return mapWorktreeRow(row);
  }
  app.get('/api/worktrees/:id/diff/files',route(async(req,res)=>{
    res.json(await runs.treeRequest<WorktreeFileManifest>(activeTree(String(req.params.id)),'diff_files'));
  }));
  app.get('/api/worktrees/:id/patch',route(async(req,res)=>{
    const tree=activeTree(String(req.params.id));
    const snap=await runs.treeRequest<PatchSnapshot>(tree,'export_patch');
    res.json({
      worktreeId:tree.id,
      branchName:tree.branchName,
      baseCommitSha:snap.baseCommitSha,
      headCommitSha:snap.sourceHeadSha,
      filesChanged:snap.filesChanged,
      patch:Buffer.from(snap.patch,'base64').toString('utf8'),
    });
  }));
  app.get('/api/worktrees/:id/diff/file',route(async(req,res)=>{
    const path=req.query.path;
    if(typeof path!=='string' || !path || path.includes('\0') || path.startsWith('/') || path.split('/').includes('..'))
      throw new RequestError(400,'Invalid relative path');
    const diff=await runs.treeRequest<WorktreeFileDiff|false>(activeTree(String(req.params.id)),'diff_file',{path});
    if(!diff) throw new RequestError(404,'File has no changes');
    res.json(diff);
  }));
  app.post('/api/sessions/:id/diff-feedback',route((req,res)=>{
    const data=DiffFeedbackSchema.parse(req.body), who=actor(res);
    return respondOnce(req,res,data.clientRequestId,200,async()=>{
      const session=sessionById(String(req.params.id));
      if(session.pmoRole==='archived_readonly') throw new RequestError(400,'Archived session');
      const content=data.annotations.map(a=>[
        `[文件 ${a.filePath} · 第 ${a.startLine}${a.endLine===undefined?'':'-'+a.endLine} 行] (${a.side || 'new'})`,
        ...(a.snippet===undefined?[]:a.snippet.split('\n').map(line=>'> '+line)),
        '修改意见: '+a.comment,
      ].join('\n')).concat(data.generalNote===undefined?[]:['总体意见: '+data.generalNote]).join('\n\n');
      const metadata={kind:'diff_annotations',annotations:data.annotations,worktreeId:session.worktreeId ?? null,
        commitSha:session.headCommitSha || session.baseCommitSha || null};
      const input={content,roleId:data.roleId || session.roleId,publishedAgentId:data.publishedAgentId || session.publishedAgentId || undefined,
        clientRequestId:req.get('Idempotency-Key') ?? data.clientRequestId};
      return session.execNodeId || session.publishedAgentId
        ? runs.submit(who,session.projectId,input,session,{metadata})
        : pmo.handleChat(session.id,{...input,metadata});
    });
  }));
  app.post('/api/sessions/:id/handoff',route((req,res)=>{
    const data=HandoffSessionSchema.parse(req.body), who=actor(res);
    return respondOnce(req,res,data.clientRequestId,200,async()=>{
      const session=sessionById(String(req.params.id)), pid=session.projectId;
      if(session.pmoRole==='archived_readonly') throw new RequestError(400,'Archived session');
      const input={publishedAgentId:data.targetPublishedAgentId,roleId:data.targetRoleId,execNodeId:data.targetExecNodeId,
        content:'',clientRequestId:req.get('Idempotency-Key') ?? data.clientRequestId};
      const target=runs.agent(who,pid,input);
      if(who.kind==='member' && session.publishedAgentId &&
        !s.row('SELECT allow_handoff FROM published_agents WHERE id=?',session.publishedAgentId)?.allow_handoff)
        throw new RequestError(403,'Source agent disallows handoff');
      const sourceRow=s.row("SELECT * FROM task_runs WHERE session_id=? AND status='completed' ORDER BY finished_at DESC,rowid DESC LIMIT 1",session.id);
      if(!sourceRow) throw new RequestError(409,'No completed source run');
      const source=mapTaskRunRow(sourceRow);
      const snapshot=session.worktreeId ? await runs.treeRequest<PatchSnapshot>(activeTree(session.worktreeId),'export_patch') : undefined;
      const baseCommitSha=snapshot?.baseCommitSha || session.baseCommitSha || source.baseCommitSha;
      const filesChanged=snapshot?.filesChanged || [];
      const metadata={kind:'agent_handoff',fromRunId:source.id,fromAgentId:source.publishedAgentId || source.roleId,
        toAgentId:target.id || target.roleId,baseCommitSha,sourceHeadSha:snapshot?.sourceHeadSha || source.headCommitSha,
        patchDigest:snapshot?.patchDigest ?? null,filesChanged};
      const content=JSON.stringify({...metadata,handoffSummary:source.handoffSummary || '',
        handoffNote:data.handoffNote || '',acceptanceCriteria:data.acceptanceCriteria || ''},null,2);
      const messageId='msg-'+randomUUID();
      return runs.submit(who,pid,{...input,content,baseCommitSha:baseCommitSha || undefined},session,{
        handoff:{source,snapshot,fork:!!data.forkWorktree,record:()=>{
          if(session.goalId) pmo.upsertTaskCapsule(session.goalId,{handoffLayer:content,fileMap:filesChanged,updatedBySessionId:session.id});
          s.run("INSERT INTO messages(id,session_id,sender_type,content,metadata,created_at) VALUES(?,?,'system',?,?,?)",
            messageId,session.id,content,JSON.stringify(metadata),Date.now());
          runs.broadcast({type:'message:created',payload:{sessionId:session.id,messageId}});
        }},
      });
    });
  }));
  app.post('/api/projects/:id/tasks/fanout',route((req,res)=>{
    const data=FanoutTaskSchema.parse(req.body),who=actor(res),pid=String(req.params.id);
    return respondOnce(req,res,data.clientRequestId,201,async()=>{
      if(!s.row('SELECT 1 FROM projects WHERE id=?',pid)) throw new RequestError(404,'Unknown project');
      const goalId='goal-'+randomUUID();
      const plan=(i:number,baseCommitSha?:string)=>runs.plan(who,pid,{...data.targets[i],content:data.content,
        title:data.targets[i].label || data.title,baseCommitSha,clientRequestId:data.clientRequestId},undefined,{goalId});
      const first=await plan(0,data.baseCommitSha);
      const plans=[first,...await Promise.all(data.targets.slice(1).map((_,i)=>plan(i+1,first.base)))];
      atomic(s.db,()=>{
        const now=Date.now();
        s.run("INSERT INTO goals(id,project_id,title,description,track,created_at,updated_at) VALUES(?,?,?,?,'main',?,?)",
          goalId,pid,data.title || data.content.slice(0,80),data.content,now,now);
        for(const plan of plans) plan.reserve();
      });
      // Reservations are durable. Return each terminal run (including engine failures)
      // so replaying a fanout never launches successful siblings a second time.
      await Promise.allSettled(plans.map(plan=>plan.execute()));
      const branches=plans.map(plan=>plan.branch());
      return {goal:mapGoalRow(s.row('SELECT * FROM goals WHERE id=?',goalId)!),branches};
    });
  }));
  app.post('/api/sessions/:id/request-merge',route(async(req,res)=>{
    const session=sessionById(String(req.params.id)), tree=activeTree(session.worktreeId);
    const requester=actor(res);
    if ((session.initiatorMemberId || null)!==(requester.kind==='member' ? requester.id : null))
      throw new RequestError(403,'Only the session initiator may request merge');
    const snapshot=await runs.treeRequest<PatchSnapshot>(tree,'export_patch');
    if(!snapshot.filesChanged.length) throw new RequestError(409,'Worktree has no changes');
    const patch=Buffer.from(snapshot.patch,'base64').toString('utf8');
    const lineage=s.rows('SELECT id,parent_run_id AS parentRunId FROM task_runs WHERE session_id=? ORDER BY started_at',session.id);
    const decision=atomic(s.db,()=>{
      if(!s.run("UPDATE sessions SET visibility='shared' WHERE id=? AND worktree_id=?",session.id,tree.id).changes)
        throw new RequestError(409,'Session worktree changed');
      return createDecisionRecord(s.db,runs.broadcast,{projectId:session.projectId,goalId:session.goalId,
        title:'申请合入变更：'+session.title,
        summary:JSON.stringify({kind:'merge_request',sessionId:session.id,initiator:session.initiatorName || actor(res).name,
          branch:tree.branchName,baseCommitSha:snapshot.baseCommitSha,headCommitSha:snapshot.sourceHeadSha,
          patchDigest:snapshot.patchDigest,filesChanged:snapshot.filesChanged,lineage}),
        recommendation:'审查改动后选择合入方式',riskType:scanDestructiveDbChanges(patch).length?'db_destructive':'normal',
        diffPreview:patch.slice(0,48000),options:[
          {id:'opt-approve-pr',label:'创建 PR',consequence:'通过 PR 审查合入'},
          {id:'opt-approve-merge',label:'同意合并',consequence:'允许合入本地主分支'},
          {id:'opt-revise',label:'退回修改',consequence:'继续在会话中修订'},
        ]});
    });
    notifyDecision(decision);
    runs.broadcast({type:'session:updated',payload:{session:sessionById(session.id)}});
    res.status(201).json(decision);
  }));
  app.get('/api/projects/:id/needs-you',route((req,res)=>{
    const who=actor(res), pid=String(req.params.id);
    const pendingQuestions=s.rows(`SELECT m.metadata FROM messages m JOIN sessions s ON s.id=m.session_id
      WHERE s.project_id=? AND (? OR s.visibility='shared' OR s.initiator_member_id=?)
      AND json_extract(m.metadata,'$.kind')='ask_question'
      AND json_extract(m.metadata,'$.questionCard.status')='pending' ORDER BY m.created_at DESC`,pid,+(who.kind==='owner'),who.id)
      .map(row=>JSON.parse(row.metadata).questionCard);
    if(who.kind==='member') return res.json({pendingQuestions});
    const pendingDecisions=s.rows("SELECT * FROM decisions WHERE project_id=? AND status='pending' ORDER BY created_at DESC",pid).map(mapDecisionRow);
    const mergeRequests=pendingDecisions.filter(d=>{try{return JSON.parse(d.summary).kind==='merge_request';}catch{return false;}});
    const stalledGoals=s.rows("SELECT * FROM goals WHERE project_id=? AND runtime_health='stalled'",pid).map(mapGoalRow);
    res.json({pendingQuestions,pendingDecisions,mergeRequests,stalledGoals});
  }));
  app.post('/api/sessions/:id/cancel',route((req,res,next)=>{
    if(!s.row('SELECT exec_node_id FROM sessions WHERE id=?',req.params.id)?.exec_node_id) return next();
    const active=s.rows("SELECT id FROM task_runs WHERE session_id=? AND status IN ('running','queued','stalled')",req.params.id);
    for(const r of active) runs.cancel({id:r.id});
    res.json({ok:true,cancelled:active.length});
  }));
  app.all(['/api/worktrees/:id/diff','/api/worktrees/:id/cleanup','/api/worktrees/:id/merge-local'],route(async(req,res,next)=>{
    const wt=s.row('SELECT * FROM worktrees WHERE id=?',req.params.id);
    if(!wt?.exec_node_id) return next();
    const worker=runs.worker(wt.exec_node_id);
    if(req.method==='GET' && req.path.endsWith('/diff'))
      return res.json({...await worker.request<object>('diff',{treeId:wt.id,baseCommitSha:wt.base_commit_sha}),worktreeId:wt.id});
    if(req.method==='POST' && req.path.endsWith('/cleanup')) {
      if(s.row("SELECT 1 FROM task_runs WHERE worktree_id=? AND status IN ('queued','running','stalled')",wt.id)) throw new RequestError(409,'Worktree in use');
      await worker.request('cleanup',{treeId:wt.id});
      s.run("UPDATE worktrees SET status='removed',cleaned_at=? WHERE id=?",Date.now(),wt.id);
      s.run('UPDATE sessions SET worktree_id=NULL WHERE worktree_id=?',wt.id);
      s.run('UPDATE goals SET worktree_id=NULL WHERE worktree_id=?',wt.id);
      return res.json(mapWorktreeRow(s.row('SELECT * FROM worktrees WHERE id=?',wt.id)!));
    }
    if(worker.node.kind==='ssh' && req.method==='POST' && req.path.endsWith('/merge-local')) {
      if(s.row("SELECT 1 FROM task_runs WHERE worktree_id=? AND status IN ('queued','running','stalled')",wt.id))
        throw new RequestError(409,'远端工作树仍有任务运行中，请稍候再合并');
      const snapshot=await worker.request<PatchSnapshot>('export_patch',{treeId:wt.id,baseCommitSha:wt.base_commit_sha});
      if(!snapshot.filesChanged.length) throw new RequestError(409,'远端工作树暂无可合并的文件变更');
      const projRow=s.row('SELECT * FROM projects WHERE id=?',wt.project_id);
      if(!projRow) throw new RequestError(404,'Unknown project');
      const project=mapProjectRow(projRow);
      const execGit=(cwd:string,args:string[])=>promisify(execFile)('git',args,{cwd,maxBuffer:32*1024*1024});
      const result=await pmo.getWriteLock().withLock('git-wt:'+project.id,async()=>{
        const dirty=(await execGit(project.repoPath,['status','--porcelain'])).stdout.trim();
        if(dirty) throw new RequestError(409,'本地主工作区存在未提交改动，请先提交或暂存后再拉回远端分支');
        try {
          await execGit(project.repoPath,['rev-parse','--verify',`${wt.base_commit_sha}^{commit}`]);
        } catch {
          throw new RequestError(409,'本地仓库缺少该远端分支的基线 Commit，请先执行 git fetch');
        }
        const targetBranch=(await execGit(project.repoPath,['rev-parse','--abbrev-ref','HEAD'])).stdout.trim() || project.defaultBranch;
        const localWorker=runs.worker('local-'+project.id);
        const stageId='stage-'+randomUUID();
        const stage=await localWorker.request<{path:string;branchName:string}>('prepare_worktree',{
          treeId:stageId,baseCommitSha:wt.base_commit_sha,permission:'worktree_write',
        });
        try {
          await localWorker.request('import_patch',{treeId:stageId,...snapshot});
          const stageStatus=(await execGit(stage.path,['status','--porcelain'])).stdout.trim();
          const msg=typeof req.body?.commitMessage==='string' && req.body.commitMessage.trim()
            ? req.body.commitMessage.trim()
            : `Merge remote branch ${wt.branch_name} from ${worker.name}`;
          if(stageStatus) {
            await execGit(stage.path,['add','-A']);
            await execGit(stage.path,['-c','user.name=CoveStack','-c','user.email=covestack@local','commit','-m',msg]);
          }
          try {
            await execGit(project.repoPath,['-c','user.name=CoveStack','-c','user.email=covestack@local','merge','--no-edit',stage.branchName]);
          } catch (mergeErr) {
            await execGit(project.repoPath,['merge','--abort']).catch(()=>{});
            throw new RequestError(409,`远端改动合并至本地 ${targetBranch} 时出现冲突：${mergeErr instanceof Error?mergeErr.message:'Merge conflict'}`);
          }
          const commitSha=(await execGit(project.repoPath,['rev-parse','--short','HEAD'])).stdout.trim();
          return {targetBranch,commitSha};
        } finally {
          await localWorker.request('cleanup',{treeId:stageId}).catch(()=>{});
          await execGit(project.repoPath,['branch','-D',stage.branchName]).catch(()=>{});
        }
      });
      await worker.request('cleanup',{treeId:wt.id}).catch(()=>{});
      const now=Date.now();
      s.run("UPDATE worktrees SET status='archived',cleaned_at=? WHERE id=?",now,wt.id);
      s.run('UPDATE sessions SET worktree_id=NULL WHERE worktree_id=?',wt.id);
      s.run('UPDATE goals SET worktree_id=NULL WHERE worktree_id=?',wt.id);
      const updatedWt=mapWorktreeRow(s.row('SELECT * FROM worktrees WHERE id=?',wt.id)!);
      runs.broadcast({type:'board:updated',payload:{projectId:project.id}});
      return res.json({
        worktree:updatedWt,
        mergedBranch:wt.branch_name,
        targetBranch:result.targetBranch,
        commitSha:result.commitSha,
      });
    }
    return next();
  }));
}
import {mapTaskRunRow} from '../db/database.js';
