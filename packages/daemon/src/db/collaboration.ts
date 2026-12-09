import {randomUUID} from 'node:crypto';
import type {ActorIdentity, Project, ExecNode, NodeProbeResult, PublishedAgent, WorkspaceMember} from '@coveworker/shared';
import {mapProjectRow, mapSessionRow, type DbHandle} from './database.js';

export class RequestError extends Error {
  constructor(readonly status:number,message:string, readonly category?:string) { super(message); }
}
export function atomic<T>(db:DbHandle, fn:()=>T): T {
  db.exec('BEGIN IMMEDIATE');
  try {const result=fn(); db.exec('COMMIT'); return result;}
  catch(err) {db.exec('ROLLBACK'); throw err;}
}
export class CollaborationStore {
  constructor(readonly db:DbHandle) {}
  rows(sql:string,...args:unknown[]) {return this.db.prepare(sql).all(...args) as Record<string,any>[];}
  row(sql:string,...args:unknown[]) {return this.db.prepare(sql).get(...args) as Record<string,any>|undefined;}
  run(sql:string,...args:unknown[]) {return this.db.prepare(sql).run(...args);}
  sessions(actor:ActorIdentity) {
    return this.rows(`SELECT s.*, COALESCE(a.name,r.name) AS agent_name, n.name AS node_name FROM sessions s
      LEFT JOIN published_agents a ON a.id=s.published_agent_id LEFT JOIN roles r ON r.id=s.role_id
      LEFT JOIN exec_nodes n ON n.id=s.exec_node_id WHERE s.project_id=? AND (s.initiator_member_id=? OR s.visibility='shared')
      ORDER BY s.updated_at DESC`,actor.projectIds[0],actor.id).map(row=>({
        ...mapSessionRow(row), displayAgentName:row.agent_name, displayNodeName:row.node_name || '本机',
      }));
  }
  projects(actor:ActorIdentity):Project[] {
    return this.rows('SELECT * FROM projects ORDER BY created_at').filter(r=>actor.projectIds.includes(r.id)).map(r=>{
      const p=mapProjectRow(r);
      if(actor.kind==='owner') return p;
      return {repoPath:'',deliveryProfile:{autoCreatePr:false,maxReviewRounds:2,autoMergeLowRisk:false,autoCleanupWorktree:false,blockDestructiveDb:true},
        id:p.id,name:p.name,defaultBranch:p.defaultBranch,firstPrinciples:p.firstPrinciples,createdAt:p.createdAt,updatedAt:p.updatedAt};
    });
  }
  members(projectId:string):WorkspaceMember[] {
    return this.rows('SELECT id,project_id AS projectId,name,active,created_at AS createdAt,revoked_at AS revokedAt FROM workspace_members WHERE project_id=?',projectId)
      .map(r=>({...r,active:!!r.active}) as WorkspaceMember);
  }
  nodes(projectId?:string):ExecNode[] {
    return this.rows(`SELECT n.*, (SELECT count(*) FROM task_runs r WHERE worker_node_id=n.id AND r.status='running') AS busy
      FROM exec_nodes n WHERE (? IS NULL OR project_id=?) ORDER BY created_at,id`,projectId??null,projectId??null).map(r=>{
      const probe:NodeProbeResult|null=r.last_probe_json ? JSON.parse(r.last_probe_json):null;
      return {id:r.id,projectId:r.project_id,name:r.name,kind:r.kind,sshHost:r.ssh_host,repoPath:r.repo_path,
        maxConcurrency:r.max_concurrency,status:r.status,capabilities:probe?.engines.filter(e=>e.available && e.signedIn).map(e=>e.engineType) || [],
        activeRunCount:r.busy,lastSeenAt:r.last_seen_at,lastProbe:probe,branch:probe?.branch,headSha:probe?.headSha,createdAt:r.created_at,updatedAt:r.updated_at};
    });
  }
  saveProbe(id:string,probe:NodeProbeResult) {
    atomic(this.db,()=>{
      this.run('UPDATE exec_nodes SET status=?,last_probe_json=?,last_seen_at=COALESCE(?,last_seen_at),updated_at=? WHERE id=?',
        probe.status,JSON.stringify(probe),probe.status==='offline'?null:probe.checkedAt,probe.checkedAt,id);
      this.run('DELETE FROM node_engines WHERE node_id=?',id);
      for(const e of probe.engines) this.run(`INSERT INTO node_engines(node_id,engine_id,binary_path,health_status,health_message,version,last_checked_at)
        VALUES(?,?,?,?,?,?,?)`,id,e.engineType,e.binaryPath||'',e.signedIn?'ok':'missing',e.detail||'',e.version??null,probe.checkedAt);
    });
  }
  usage(actor:ActorIdentity,id:string) {
    return this.row(`SELECT count(CASE WHEN status IN ('completed','running','queued','stalled') THEN 1 END) AS runs,
      COALESCE(sum(token_input+token_output),0) AS tokens FROM task_runs WHERE initiator_member_id IS ?
      AND published_agent_id=? AND started_at>=?`,actor.kind==='owner'?null:actor.id,id,Date.now()-86400000)!;
  }
  agents(actor:ActorIdentity):PublishedAgent[] {
    return this.rows(`SELECT a.*,r.primary_engine_id AS engine,e.type AS engineType,p.default_branch FROM published_agents a
      JOIN roles r ON r.id=a.role_id JOIN engines e ON e.id=r.primary_engine_id JOIN projects p ON p.id=a.project_id`)
      .filter(r=>actor.projectIds.includes(r.project_id)).flatMap(r=>{
        const members=this.rows('SELECT member_id FROM published_agent_members WHERE published_agent_id=?',r.id).map(v=>v.member_id);
        if(actor.kind==='member' && (!r.enabled || !members.includes(actor.id))) return [];
        const usage=this.usage(actor,r.id);
        const nodes=this.rows('SELECT node_id FROM published_agent_nodes WHERE published_agent_id=? ORDER BY rowid',r.id).map(v=>v.node_id);
        return [{id:r.id,projectId:r.project_id,name:r.name,roleId:r.role_id,description:r.description,
          engineId:r.engine,engineType:r.engineType,permission:r.permission,allowHandoff:!!r.allow_handoff,
          dailyRunLimit:r.daily_run_limit,dailyTokenLimit:r.daily_token_limit,nodeIds:nodes,
          ...(actor.kind==='owner'?{memberIds:members}:{}),enabled:!!r.enabled,defaultBranch:r.default_branch,
          remainingRuns24h:Math.max(0,r.daily_run_limit-usage.runs),remainingTokens24h:Math.max(0,r.daily_token_limit-usage.tokens),
          createdAt:r.created_at,updatedAt:r.updated_at}];
      });
  }
  visibleNodes(actor:ActorIdentity) {
    const grants=new Set(this.agents(actor).flatMap(a=>a.nodeIds));
    return this.nodes().filter(n=>actor.projectIds.includes(n.projectId) && (actor.kind==='owner'||grants.has(n.id))).map(n=>{
      if(actor.kind==='owner') return n;
      const {sshHost,repoPath,lastProbe,...safe}=n;
      return safe;
    });
  }
  saveAgent(actor:ActorIdentity,data:Omit<PublishedAgent,'id'|'engineId'|'engineType'|'createdAt'|'updatedAt'>,id=randomUUID() as string) {
    atomic(this.db,()=>{
      if(!this.row('SELECT id FROM roles WHERE id=?',data.roleId)) throw new RequestError(400,'Unknown role');
      for(const [table,ids] of [['exec_nodes',data.nodeIds],['workspace_members',data.memberIds||[]]] as const)
        for(const ref of new Set(ids)) if(!this.row('SELECT id FROM '+table+' WHERE id=? AND project_id=?',ref,data.projectId))
          throw new RequestError(400,'Grant belongs to another project or does not exist');
      const now=Date.now();
      this.run(`INSERT INTO published_agents(id,project_id,role_id,name,description,permission,allow_handoff,daily_run_limit,daily_token_limit,enabled,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET role_id=excluded.role_id,name=excluded.name,description=excluded.description,
        permission=excluded.permission,allow_handoff=excluded.allow_handoff,daily_run_limit=excluded.daily_run_limit,
        daily_token_limit=excluded.daily_token_limit,enabled=excluded.enabled,updated_at=excluded.updated_at`,id,data.projectId,data.roleId,data.name,data.description,
        data.permission,+data.allowHandoff,data.dailyRunLimit,data.dailyTokenLimit,+data.enabled,now,now);
      for(const [table,ids] of [['published_agent_nodes',data.nodeIds],['published_agent_members',data.memberIds||[]]] as const) {
        this.run('DELETE FROM '+table+' WHERE published_agent_id=?',id);
        for(const ref of new Set(ids)) this.run('INSERT INTO '+table+' VALUES(?,?)',id,ref);
      }
    });
    return this.agents(actor).find(a=>a.id===id);
  }
}
