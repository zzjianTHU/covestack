import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';

const projectId = 'proj-coveworker';
const project = '/api/projects/' + projectId;
let root: string, repo: string, bin: string, base: string, owner: string;
let runtime: DaemonRuntime;

const ssh = String.raw`#!/usr/bin/env python3
import base64, json, os, re, subprocess, sys, tempfile, time
from pathlib import Path
root = Path(os.environ["COVE_RUNNER_ROOT"])
os.environ["HOME"] = str(root.parent)
host, *cmd = sys.argv[sys.argv.index("--")+1:]
if host in ("denied", "offline"):
    sys.exit("Permission denied" if host == "denied" else "Connection refused")
if cmd[-1] == "probe" and (root.parent/"hold-probe").exists():
    (root.parent/"probing").touch()
    until = time.monotonic()+5
    while (root.parent/"hold-probe").exists() and time.monotonic()<until: time.sleep(.02)
if cmd[-1] == "attach":
    source = sys.stdin.buffer.read()
    data = json.loads(base64.b64decode(re.findall(rb'b64decode\("([A-Za-z0-9+/=]+)"\)', source)[-1]))
    with (root.parent/"attaches").open("a") as f:
        print(data["afterSeq"], file=f)
    with tempfile.TemporaryFile() as script:
        script.write(source)
        script.seek(0)
        os.dup2(script.fileno(), 0)
        os.execvp(cmd[0], cmd)
if cmd[-1] == "run" and (root.parent/"drop").exists():
    (root.parent/"drop").unlink()
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    for line in proc.stdout:
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
        if json.loads(line)["type"] == "text_delta":
            proc.terminate()
            proc.wait()
            sys.exit(255)
else:
    os.execvp(cmd[0], cmd)
`;

const cli = String.raw`#!/usr/bin/env python3
import json, os, subprocess, sys, time
from pathlib import Path
args = sys.argv[1:]
if args in (["--version"], ["login", "status"]):
    print("fixture")
    sys.exit(0)
def emit(**e): print(json.dumps(e), flush=True)
root = Path.home()
codex = Path(sys.argv[0]).name == "codex"
prompt = (args[-1] if codex else args[args.index("-p")+1]).splitlines()[-1]
if codex:
    assert args[0] == "exec" and "mcp_servers.coveworker.enabled=true" in args
    if prompt == "follow":
        assert args[:3] == ["exec","resume","--json"] and args[-2] == "thread-one"
        assert '--cd' not in args and '--sandbox' not in args and 'sandbox_mode="workspace-write"' in args
    else:
        assert args[:3] == ["exec","--json","--cd"] and Path(args[3]).resolve() == Path.cwd()
    emit(type="thread.started", thread_id="thread-one")
    emit(type="item.completed", item={"type":"command_execution","command":"read README.md"})
else:
    assert "--output-format" in args
    if "agy" in Path(sys.argv[0]).name:
        assert "--settings" in args
        if prompt == "follow": assert args[args.index("--conversation")+1] == "thread-one"
    else: assert "--settings" not in args
    emit(event="init",conversation_id="thread-one")
    emit(event="step_update",step_update={"step_type":"run_command","state":"DONE","tool_name":"read_file"})
def delta(value):
    if codex: emit(type="item.completed",item={"type":"agent_message","text":value})
    else: emit(event="step_update",step_update={"step_type":"agent_response","text_delta":value})
if prompt != "fallback": delta("start ")
if prompt == "edit": Path("new.txt").write_text("private changes\n")
if prompt == "follow":
    assert Path("new.txt").read_text() == "private changes\n"
    Path("new.txt").write_text("second turn\n")
if prompt == "block":
    until = time.monotonic()+15
    while not (root/"release").exists() and time.monotonic()<until: time.sleep(.02)
if prompt.startswith("restart"): time.sleep(1.5)
if prompt == "halt":
    child = subprocess.Popen([sys.executable,"-c","import time;time.sleep(20)"])
    (root/"pids").write_text(json.dumps([os.getpid(),child.pid]))
    child.wait()
if prompt == "drop": time.sleep(.25)
if prompt != "fallback": delta(prompt)
if codex: emit(type="turn.completed",usage={"input_tokens":7,"output_tokens":3})
else:
    emit(event="result",result={"conversation_id":"thread-one","usage":{"input_tokens":9,"cache_read_tokens":2,"output_tokens":3},
        "response":"fallback text","status":"ERROR" if prompt.endswith("error") else "OK","error":"fixture failure"})
`;

function git(...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}
async function start() {
  runtime = createDaemonRuntime({ defaultRepoPath: repo, seedDemoData: false, skipInitialHealthCheck: true,
    paths: { port: 0, dataDir: root, dbPath: path.join(root, 'daemon.db'), worktreeRoot: path.join(root, 'trees'),
      snapshotRoot: path.join(root, 'snap'), mcpConfigRoot: path.join(root, 'mcp'), heartbeatIntervalMs: 30000, stallThresholdMs: 90000 } });
  await new Promise<void>(resolve => runtime.server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + (runtime.server.address() as {port:number}).port;
  owner = fs.readFileSync(path.join(root, 'owner.key'), 'utf8');
}
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-phase1-'));
  repo = path.join(root, 'repo');
  bin = path.join(root, '.local/bin');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin, {recursive:true});
  git('init', '-qb', 'main');
  git('config','user.name','Fixture');
  git('config','user.email','fixture@example.test');
  git('config','commit.gpgsign','false');
  fs.writeFileSync(path.join(repo,'README.md'),'original\n');
  git('add','.'); git('commit','-qm','first');
  for(const name of ['codex','agy','custom-gemini','claude','ssh']) {
    fs.writeFileSync(path.join(bin,name), name==='ssh'?ssh:cli,{mode:0o755});
  }
  vi.stubEnv('COVE_SSH_BIN',path.join(bin,'ssh'));
  vi.stubEnv('COVE_RUNNER_ROOT',path.join(root,'remote'));
  vi.stubEnv('COVE_SSH_LOOPBACK_PYTHON','0');
  await start();
  runtime.db.prepare("UPDATE engines SET binary_path='agy' WHERE id='gemini'").run();
});
afterEach(async () => {
  fs.writeFileSync(path.join(root,'release'),'');
  await runtime.close();
  vi.unstubAllEnvs();
  fs.rmSync(root,{recursive:true,force:true});
});

async function api(url:string, token=owner, body?:object, headers:Record<string,string>={}) {
  const r=await fetch(base+url,{method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json',...headers},
    body:body?JSON.stringify(body):undefined});
  return {status:r.status,data:await r.json() as any};
}
async function create(url:string,body:object) {
  const r=await api(url,owner,body);
  expect(r.status,JSON.stringify(r.data)).toBe(201);
  return r.data;
}
const member=(name:string)=>create(project+'/members',{name});
const node=(sshHost='worker',repoPath=repo)=>create(project+'/nodes',{sshHost,repoPath,name:sshHost,maxConcurrency:1});
async function agent(nodeIds:string[],memberIds:string[],engine='codex',extra:object={}) {
  const roleId=engine==='codex'?'role-backend':'role-pmo';
  runtime.db.prepare('UPDATE roles SET primary_engine_id=? WHERE id=?').run(engine,roleId);
  return create(project+'/published-agents',{name:engine,roleId,permission:'worktree_write',nodeIds,memberIds,...extra});
}
const launch=(token:string,id:string,content:string,extra:object={},headers:Record<string,string>={})=>
  api(project+'/tasks/launch',token,{publishedAgentId:id,content,...extra},headers);
async function waitFor<T>(read:()=>T,timeout=8000):Promise<NonNullable<T>> {
  const end=Date.now()+timeout;
  do { const result=read(); if(result) return result; await delay(15); } while(Date.now()<end);
  throw new Error('Timed out waiting for '+read.toString());
}
async function socket(token:string) {
  const events:any[]=[];
  const ws=new WebSocket(base.replace('http:','ws:')+'/ws?token='+token);
  ws.on('message',data=>events.push(JSON.parse(data.toString())));
  await once(ws,'open');
  return events;
}
function runRow(status:string) {
  return runtime.db.prepare('SELECT * FROM task_runs WHERE status=?').get(status) as Record<string,any>|undefined;
}

describe('Phase 1 collaboration over the SSH runner',()=>{
  it('scopes member REST and live events, then shares read access only',async()=>{
    const alice=await member('Alice'), bob=await member('Bob'), n=await node();
    const a=await agent([n.id],[alice.member.id]);
    await agent([n.id],[bob.member.id]);
    expect((await api('/api/auth/whoami','invalid')).status).toBe(401);
    expect((await api(project+'/members',alice.token)).status).toBe(403);
    expect((await api('/api/nodes/'+n.id+'/probe',alice.token,{})).status).toBe(403);
    const who=(await api('/api/auth/whoami',alice.token)).data;
    expect(who.publishedAgents.map((v:any)=>v.id)).toEqual([a.id]);
    expect(who.projects[0].repoPath).toBe('');
    expect(who.projects[0].deliveryProfile).toEqual({autoCreatePr:false,maxReviewRounds:2,autoMergeLowRisk:false,autoCleanupWorktree:false,blockDestructiveDb:true});
    expect(who.nodes[0]).not.toHaveProperty('sshHost');
    const live=await socket(alice.token), other=await socket(bob.token);
    const first=await launch(alice.token,a.id,'edit');
    expect(first.status,JSON.stringify(first.data)).toBe(201);
    const session=first.data.session, url='/api/sessions/'+session.id, diff='/api/worktrees/'+session.worktreeId+'/diff';
    await waitFor(()=>live.some(e=>e.type==='run:delta'&&e.payload.sessionId===session.id));
    expect(other.filter(e=>JSON.stringify(e).includes(session.id))).toEqual([]);
    expect((await api('/api/sessions',bob.token)).data.map((v:any)=>v.id)).not.toContain(session.id);
    expect((await api(url+'/messages',bob.token)).status).toBe(403);
    expect((await api(diff,bob.token)).status).toBe(403);
    expect((await api(url+'/share',alice.token,{shared:true})).status).toBe(200);
    expect((await api(url+'/messages',bob.token)).data.map((m:any)=>m.content)).toContain('start edit');
    expect((await api(diff,bob.token)).data.diffText).toContain('+private changes');
    for(const trees of [(await api('/api/worktrees',bob.token)).data,(await api(project+'/board',bob.token)).data.worktrees])
      expect(trees.find((w:any)=>w.id===session.worktreeId)).toMatchObject({path:'',snapshotPath:null});
    for(const action of ['chat','cancel','share']) expect((await api(url+'/'+action,bob.token,{content:'x',shared:false})).status).toBe(403);
    await api('/api/members/'+bob.member.id+'/revoke',owner,{});
    expect((await api('/api/auth/whoami',bob.token)).status).toBe(401);
  });

  it('deduplicates concurrent and replayed launches and fairly enforces both 24h quotas',async()=>{
    const alice=await member('Alice'), n=await node(), offline=await node('offline');
    const a=await agent([n.id,offline.id],[alice.member.id],'codex',{dailyRunLimit:1});
    const remaining=async()=>(await api('/api/published-agents',alice.token)).data.find((v:any)=>v.id===a.id).remainingRuns24h;
    const unavailable=await launch(alice.token,a.id,'offline',{execNodeId:offline.id});
    expect(unavailable).toMatchObject({status:503,data:{category:'ssh_unreachable'}});
    expect(await remaining()).toBe(1);
    const body=()=>launch(alice.token,a.id,'edit',{execNodeId:n.id,clientRequestId:'same'});
    const header=()=>launch(alice.token,a.id,'edit',{execNodeId:n.id},{'Idempotency-Key':'same'});
    const [one,two]=await Promise.all([body(),header()]);
    expect(one.status).toBe(201); expect(two).toEqual(one); expect(await header()).toEqual(one);
    expect((await api('/api/sessions',alice.token)).data).toHaveLength(1);
    expect((await api('/api/sessions/'+one.data.session.id+'/runs',alice.token)).data).toHaveLength(1);
    expect(await remaining()).toBe(0);
    expect((await launch(alice.token,a.id,'again',{execNodeId:n.id})).status).toBe(429);
    const limited=await agent([n.id],[alice.member.id],'codex',{dailyTokenLimit:10});
    expect((await launch(alice.token,limited.id,'tokens')).status).toBe(201);
    expect((await launch(alice.token,limited.id,'again')).status).toBe(429);
  });

  it('probes before saving and persists each saved-node probe',async()=>{
    for(const [host,dir,category] of [['worker',root+'/missing','repo_missing'],['worker',root,'not_git_repo'],['denied',repo,'auth_failed'],['worker',repo,'ok']]) {
      const before=(await api(project+'/nodes')).data.length;
      const preview=await api(project+'/nodes/probe',owner,{sshHost:host,repoPath:dir});
      expect(preview.data.category).toBe(category);
      expect((await api(project+'/nodes')).data).toHaveLength(before);
      const saved=await node(host,dir), probe=await api('/api/nodes/'+saved.id+'/probe',owner,{});
      expect(probe.data.category).toBe(category);
      expect((await api(project+'/nodes')).data.find((n:any)=>n.id===saved.id).lastProbe).toEqual(probe.data);
      if(category==='ok') for(const {data} of [preview,probe]) {
        expect(data).toMatchObject({ok:true,branch:'main',headSha:git('rev-parse','HEAD')});
        expect(data.engines).toContainEqual(expect.objectContaining({engineType:'codex',available:true,binaryPath:path.join(bin,'codex')}));
      }
    }
  });

  it('leaves SQLite available while pre-save and saved-node probes wait on SSH',async()=>{
    const n=await node();
    for(const url of [project+'/nodes/probe','/api/nodes/'+n.id+'/probe']) {
      const hold=path.join(root,'hold-probe'), probing=path.join(root,'probing');
      fs.writeFileSync(hold,'');
      const pending=api(url,owner,{sshHost:'worker',repoPath:repo});
      try {
        await waitFor(()=>fs.existsSync(probing));
        runtime.db.exec('BEGIN IMMEDIATE; ROLLBACK;');
      } finally { fs.unlinkSync(hold); }
      expect((await pending).data.category).toBe('ok');
      fs.unlinkSync(probing);
    }
  });

  it('schedules independently per node and checks out the commit captured while queued',async()=>{
    const n=await node('A'), b=await node('B'), alice=await member('Alice');
    const a=await agent([n.id,b.id],[alice.member.id]), sha=git('rev-parse','HEAD');
    const block=launch(alice.token,a.id,'block',{execNodeId:n.id});
    await waitFor(()=>runRow('running'));
    const queued=launch(alice.token,a.id,'queued',{execNodeId:n.id});
    await waitFor(()=>runRow('queued'));
    fs.writeFileSync(path.join(repo,'README.md'),'new head\n'); git('commit','-qam','second');
    const quick=await launch(alice.token,a.id,'quick',{execNodeId:b.id});
    expect(quick.status).toBe(201); expect(runRow('queued')).toBeTruthy();
    fs.writeFileSync(path.join(root,'release'),'');
    const [first,second]=await Promise.all([block,queued]);
    expect(first.status).toBe(201);
    expect(second.data.chatResult.runs[0]).toMatchObject({baseCommitSha:sha,status:'completed'});
    const trees=(await api('/api/worktrees')).data;
    const tree=trees.find((w:any)=>w.id===second.data.session.worktreeId);
    expect(fs.readFileSync(path.join(tree.path,'README.md'),'utf8')).toBe('original\n');
    expect(git('rev-parse','HEAD')).not.toBe(sha);
  });

  it.each(['codex','gemini'])('streams %s, resumes the same worktree and includes untracked file content',async engine=>{
    const alice=await member('Alice'), n=await node(), a=await agent([n.id],[alice.member.id],engine);
    const log=await socket(alice.token);
    const first=await launch(alice.token,a.id,'edit');
    expect(first.status,JSON.stringify(first)).toBe(201);
    const sess=first.data.session;
    expect(first.data.chatResult.runs[0]).toMatchObject({tokenInput:7,tokenOutput:3});
    const second=await api('/api/sessions/'+sess.id+'/chat',alice.token,{publishedAgentId:a.id,content:'follow'});
    expect(second.status,JSON.stringify(second)).toBe(200);
    expect(second.data.assistantMessages[0].content).toBe('start follow');
    expect(log.filter(e=>e.type==='run:trace').some(e=>['command_execution','read_file'].includes(e.payload.step.label))).toBe(true);
    expect(log.filter(e=>e.type==='run:delta').map(e=>e.payload.delta)).toContain('edit');
    expect((await api('/api/worktrees/'+sess.worktreeId+'/diff',alice.token)).data.diffText).toContain('+second turn');
    expect(fs.existsSync(path.join(repo,'new.txt'))).toBe(false);
    if(engine==='gemini') {
      runtime.db.prepare("UPDATE engines SET binary_path='custom-gemini' WHERE id='gemini'").run();
      const fallback=await launch(alice.token,a.id,'fallback');
      expect(fallback.data.chatResult.assistantMessages[0].content).toBe('fallback text');
    }
  });

  it('reattaches after a mid-stream disconnect without duplicate deltas or engine execution',async()=>{
    const alice=await member('Alice'), n=await node(), a=await agent([n.id],[alice.member.id]);
    const log=await socket(alice.token);
    fs.writeFileSync(path.join(root,'drop'),'');
    const result=await launch(alice.token,a.id,'drop');
    expect(result.status,JSON.stringify(result)).toBe(201);
    expect(Number(fs.readFileSync(path.join(root,'attaches'),'utf8').trim())).toBeGreaterThan(0);
    expect(log.filter(e=>e.type==='run:delta').map(e=>e.payload.delta)).toEqual(['start ','drop']);
    const journal=fs.readFileSync(path.join(root,'remote',n.id,result.data.chatResult.runs[0].id,'events.jsonl'),'utf8');
    expect(journal.match(/Engine started/g)).toHaveLength(1);
  });

  it.each(['cancel','revoke'])('%s terminates the engine and its child within two seconds',async action=>{
    const alice=await member('Alice'), n=await node(), a=await agent([n.id],[alice.member.id]);
    const pending=launch(alice.token,a.id,'halt');
    const pidFile=path.join(root,'pids');
    await waitFor(()=>fs.existsSync(pidFile));
    const pids:number[]=JSON.parse(fs.readFileSync(pidFile,'utf8'));
    const running=runRow('running')!;
    const url='/api/members/'+alice.member.id;
    if(action==='revoke') expect((await api(url+'/revoke-preview')).data.runningRuns).toBe(1);
    const startTime=performance.now();
    const response=action==='cancel'?await api('/api/sessions/'+running.session_id+'/cancel',alice.token,{}):
      await api(url+'/revoke',owner,{terminateRunning:true});
    expect(response.status).toBe(200);
    await waitFor(()=>pids.every(pid=>{try {process.kill(pid,0); return false;} catch {return true;}}),2000);
    expect(performance.now()-startTime).toBeLessThan(2000);
    await pending;
    expect(runRow('cancelled')?.id).toBe(running.id);
  });

  it.each(['restart','restart-error'])('recovers the remote journal after runtime close (%s)',async prompt=>{
    const alice=await member('Alice'), n=await node(), a=await agent([n.id],[alice.member.id],'gemini');
    const live=await socket(alice.token);
    const pending=launch(alice.token,a.id,prompt);
    await waitFor(()=>live.some(e=>e.type==='run:delta'));
    const running=runRow('running')!;
    await runtime.close();
    await pending;
    const journal=path.join(root,'remote',n.id,running.id,'events.jsonl');
    if(prompt==='restart-error') await waitFor(()=>fs.readFileSync(journal,'utf8').includes('"type": "failed"'));
    else expect(fs.readFileSync(journal,'utf8')).not.toContain('"type": "completed"');
    await start();
    expect(await waitFor(()=>runRow(prompt==='restart'?'completed':'failed'))).toMatchObject({id:running.id});
    expect(fs.readFileSync(path.join(root,'attaches'),'utf8').trim()).toBe('0');
    if(prompt==='restart') {
      expect(runRow('completed')).toMatchObject({token_input:7,token_output:3,head_commit_sha:git('rev-parse','HEAD')});
      const messages=(await api('/api/sessions/'+running.session_id+'/messages',alice.token)).data;
      expect(messages.map((m:any)=>m.content)).toEqual(['restart','start restart']);
    } else {
      expect(runRow('failed')).toMatchObject({error:'fixture failure',token_input:7,token_output:3,head_commit_sha:git('rev-parse','HEAD')});
      const messages=(await api('/api/sessions/'+running.session_id+'/messages',alice.token)).data;
      expect(messages.map((m:any)=>m.content)).toEqual([prompt,'start '+prompt]);
    }
  });

  it('binds read-only MCP tools and board reads to the run project',async()=>{
    const alice=await member('Alice'), n=await node(), a=await agent([n.id],[alice.member.id],'codex',{permission:'read_only'});
    const pending=launch(alice.token,a.id,'block');
    const token=await waitFor(()=>[...runtime.pmo.runTokens.active.keys()][0]);
    const rpc=async(method:string,params:object)=>{
      const r=await fetch(base+'/mcp?mcpToken='+token,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
      const raw=await r.text();
      return {status:r.status,body:JSON.parse(raw.match(/^data: (.+)$/m)?.[1] || raw)};
    };
    const list=await rpc('tools/list',{});
    expect(list.body.result.tools.map((t:any)=>t.name).sort()).toEqual(['artifact_read','ask_question','board_read','context_read','plan_update']);
    const call=(name:string,id:string)=>rpc('tools/call',{name,arguments:{projectId:id}});
    const board=await call('board_read',projectId);
    expect(board.status).toBe(200); expect(board.body.result.isError).not.toBe(true);
    expect(JSON.stringify(board.body.result)).toContain(projectId);
    expect((await call('board_read','another-project')).status).toBe(403);
    for(const tool of ['goal_upsert','subagent_spawn']) expect((await call(tool,projectId)).status).toBe(403);
    fs.writeFileSync(path.join(root,'release'),'');
    expect((await pending).status).toBe(201);
  });
});
