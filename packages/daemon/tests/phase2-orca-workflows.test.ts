import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createDaemonRuntime,type DaemonRuntime} from '../src/api/server.js';
import {createWorktree,mergeWorktreeToLocal} from '../src/workers/worktree.js';

const pid='proj-coveworker', project='/api/projects/'+pid;
let root:string,repo:string,base:string,url:string,owner:string,runtime:DaemonRuntime;
const cli=String.raw`#!/usr/bin/env python3
import sys, json, time, os, subprocess
from pathlib import Path
args=sys.argv[1:]
if args in (['--version'],['login','status']):
    print("test")
    sys.exit()
codex=Path(sys.argv[0]).name=='codex'
prompt=args[-1] if codex else args[args.index('-p')+1]
result='done'
if 'seed edits' in prompt:
    Path('README.md').write_text('committed\n')
    subprocess.run(['git','commit','-qam','worktree commit'],check=True)
    Path('README.md').write_text('committed\nunstaged\n')
    Path('new.txt').write_bytes(b'x\ny')
    Path('binary.bin').write_bytes(bytes(range(256)))
    Path('windows.txt').write_bytes(b'one\r\ntwo\r\n')
elif '修改意见:' in prompt:
    assert Path('new.txt').read_bytes()==b'x\ny'
    assert '[文件 new.txt · 第 1-2 行]' in prompt and '> x\n> y' in prompt
    assert '[文件 README.md · 第 1 行] (old)' in prompt
    Path('new.txt').write_text('reviewed\n')
    result='fixed'
elif 'continue writing' in prompt:
    assert 'workspace-write' in args and 'resume' not in args
    Path('next.txt').write_text('second writer')
elif 'agent_handoff' in prompt:
    assert 'resume' not in args and '--conversation' not in args
    assert 'read-only' in args
    assert Path('new.txt').read_bytes()==b'x\ny'
    assert Path('README.md').read_bytes()==b'committed\nunstaged\n'
    assert Path('binary.bin').read_bytes()==bytes(range(256))
    assert Path('windows.txt').read_bytes()==b'one\r\ntwo\r\n'
    result='reviewed '+str(Path.cwd())
elif 'two concurrent branches' in prompt:
    rendezvous=Path(os.environ['COVE_RUNNER_ROOT'])
    (rendezvous/('ready-'+Path.cwd().name)).touch()
    for i in range(200):
        if len(list(rendezvous.glob('ready-*')))==2: break
        time.sleep(.02)
    else: raise RuntimeError('branches did not overlap')
    Path('answer.txt').write_text(Path.cwd().name)
if codex:
    print(json.dumps(dict(type='thread.started',thread_id='codex-thread')))
    print(json.dumps(dict(type='item.completed', item=dict(type='agent_message',text=result))))
else:
    print(json.dumps(dict(event='init', conversation_id='agy-thread')))
    print(json.dumps(dict(event='result',result=dict(status='OK',response=result))))
`;
function git(dir:string,...args:string[]) {
  return execFileSync('git',['-C',dir,...args],{encoding:'utf8'}).trim();
}
beforeEach(async()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'cove-phase2-'));
  repo=path.join(root,'repo');
  fs.mkdirSync(repo);
  git(repo,'init','-qb','main');git(repo,'config','user.email','fixture@example.test');git(repo,'config','user.name','Fixture');
  fs.writeFileSync(path.join(repo,'.gitattributes'),'windows.txt text eol=lf\n');
  fs.writeFileSync(path.join(repo,'README.md'),'original\n');
  git(repo,'add','.');git(repo,'commit','-qm','base');base=git(repo,'rev-parse','HEAD');
  for(const name of ['codex','agy']) fs.writeFileSync(path.join(root,name),cli,{mode:0o755});
  const shim=path.join(root,'ssh');
  fs.writeFileSync(shim,"#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift 2\nexec \"$@\"\n",{mode:0o755});
  vi.stubEnv('COVE_SSH_BIN',shim);
  vi.stubEnv('COVE_RUNNER_ROOT',path.join(root,'runner'));
  vi.stubEnv('COVE_SSH_LOOPBACK_PYTHON','0');
  runtime=createDaemonRuntime({defaultRepoPath:repo,seedDemoData:false,skipInitialHealthCheck:true,
    paths:{port:0,dataDir:root,dbPath:path.join(root,'db'),worktreeRoot:path.join(root,'trees'),snapshotRoot:path.join(root,'snap'),
      mcpConfigRoot:path.join(root,'mcp'),heartbeatIntervalMs:30000,stallThresholdMs:90000}});
  await new Promise<void>(resolve=>runtime.server.listen(0,'127.0.0.1',resolve));
  url='http://127.0.0.1:'+(runtime.server.address() as {port:number}).port;
  owner=fs.readFileSync(path.join(root,'owner.key'),'utf8');
  for(const [engine,name] of [['gemini','agy'],['codex','codex']])
    runtime.db.prepare('UPDATE engines SET binary_path=? WHERE id=?').run(path.join(root,name),engine);
});
afterEach(async()=>{await runtime.close();vi.unstubAllEnvs();fs.rmSync(root,{recursive:true,force:true});});
async function request(endpoint:string,token:string,body?:object,headers:Record<string,string>={}) {
  const r=await fetch(url+endpoint,{method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json',...headers},
    body:body?JSON.stringify(body):undefined});
  return {status:r.status,body:await r.json() as any};
}
async function ok(endpoint:string,token=owner,body?:object) {
  const response=await request(endpoint,token,body);
  expect(response.status,JSON.stringify(response.body)).toBeLessThan(300);
  return response.body;
}
const member=(name:string)=>ok(project+'/members',owner,{name});
const node=(name:string,repoPath=repo)=>ok(project+'/nodes',owner,{name,sshHost:name,repoPath,maxConcurrency:2});
async function agent(nodeId:string,memberId:string,engine='gemini',extra:object={}) {
  const roleId=engine==='codex'?'role-backend':'role-pmo';
  runtime.db.prepare('UPDATE roles SET primary_engine_id=? WHERE id=?').run(engine,roleId);
  return ok(project+'/published-agents',owner,{roleId,name:engine,nodeIds:[nodeId],memberIds:[memberId],permission:'worktree_write',...extra});
}
const launch=(token:string,publishedAgentId:string,content='seed edits')=>ok(project+'/tasks/launch',token,{publishedAgentId,content});
function treePath(id:string) {
  return (runtime.db.prepare('SELECT path FROM worktrees WHERE id=?').get(id) as {path:string}).path;
}
async function localTree() {
  return createWorktree({db:runtime.db,worktreeRoot:path.join(root,'trees'),repoPath:repo,projectId:pid});
}
describe('Phase 2 collaboration',()=>{
  it.each(['local','ssh'])('loads complete modified and new file hunks on %s',async(kind)=>{
    const alice=await member('Alice'),bob=await member('Bob');
    let id:string,token:string;
    if(kind==='ssh') {
      const session=(await launch(alice.token,(await agent((await node('A')).id,alice.member.id)).id,'start')).session;
      id=session.worktreeId;token=alice.token;
    } else {id=(await localTree()).id;token=owner;}
    const dir=treePath(id), diff='/api/worktrees/'+id+'/diff';
    const large=Array.from({length:6000},(_,i)=>'source line '+i).join('\n');
    fs.writeFileSync(path.join(dir,'new file.txt'),large);
    fs.writeFileSync(path.join(dir,'README.md'),large);
    fs.writeFileSync(path.join(dir,'staged.txt'),'first\nsecond\n');git(dir,'add','staged.txt');
    const manifest=await ok(diff+'/files',token);
    expect(manifest).toMatchObject({worktreeId:id,baseCommitSha:base,headCommitSha:base,totalFiles:3,totalInsertions:12002,totalDeletions:1});
    for(const [name,status] of [['README.md','M'],['new file.txt','U'],['staged.txt','A']]) {
      const file=await ok(diff+'/file?path='+encodeURIComponent(name),token);
      expect(file).toMatchObject({status,isBinary:false,path:name});
      const added=file.hunks[0].lines.filter((l:any)=>l.type==='add');
      expect(added[0].newLine).toBe(1);
      if(status!=='M') expect(file.hunks[0].header).toBe('@@ -0,0 +1,'+added.length+' @@');
      if(status!=='A') {
        expect(added.at(-1)).toMatchObject({content:'source line 5999',newLine:6000});
        expect(file.rawPatch.length).toBeGreaterThan(48000);
      }
    }
    for(const bad of ['../README.md','/etc/passwd']) expect((await request(diff+'/file?path='+encodeURIComponent(bad),token)).status).toBe(400);
    expect((await request(diff+'/files',bob.token)).status).toBe(403);
    if(kind==='ssh') {
      const session=(await ok('/api/sessions',alice.token))[0];
      await ok('/api/sessions/'+session.id+'/share',alice.token,{shared:true});
      expect((await ok(diff+'/files',bob.token)).totalFiles).toBe(3);
    }
  });
  it('distinguishes tracked renames from an untracked copy of a deleted file',async()=>{
    const tree=await localTree(),diff='/api/worktrees/'+tree.id+'/diff';
    git(tree.path,'mv','README.md','renamed.md');
    const renamed=await ok(diff+'/files');
    expect(renamed.files).toMatchObject([{status:'R',oldPath:'README.md',path:'renamed.md'}]);
    git(tree.path,'reset','-q','HEAD');
    const manifest=await ok(diff+'/files');
    expect(manifest.files).toMatchObject([{status:'D',path:'README.md',deletions:1},{status:'U',path:'renamed.md',insertions:1}]);
    const file=await ok(diff+'/file?path=renamed.md');
    expect(file.hunks[0].lines).toEqual([{type:'add',content:'original',newLine:1}]);
    fs.symlinkSync(path.join(root,'owner.key'),path.join(tree.path,'link'));
    const link=await ok(diff+'/file?path=link');
    expect(link.rawPatch).not.toContain(owner);
    expect(link.hunks[0].lines[0].content).toBe(path.join(root,'owner.key'));
  });
  it('dispatches annotated fixes exactly once on the original worktree',async()=>{
    const alice=await member('Alice'),bob=await member('Bob'),n=await node('A'),a=await agent(n.id,alice.member.id);
    const {session}=await launch(alice.token,a.id);
    const endpoint='/api/sessions/'+session.id+'/diff-feedback';
    const annotations=[{filePath:'new.txt',startLine:1,endLine:2,snippet:'x\ny',comment:'replace'},
      {filePath:'README.md',startLine:1,side:'old',comment:'verify'}];
    const data={annotations,generalNote:'check both',clientRequestId:'review-2'};
    expect((await request(endpoint,bob.token,data)).status).toBe(403);
    const [one,two]=await Promise.all([ok(endpoint,alice.token,data),ok(endpoint,alice.token,data)]);
    expect(one).toEqual(two);expect(one.userMessage.metadata).toEqual({kind:'diff_annotations',annotations,worktreeId:session.worktreeId,commitSha:session.headCommitSha});
    expect(one.runs[0]).toMatchObject({sessionId:session.id,worktreeId:session.worktreeId});
    expect(one.userMessage.content).toContain('总体意见: check both');
    expect(fs.readFileSync(path.join(treePath(session.worktreeId),'new.txt'),'utf8')).toBe('reviewed\n');
    expect((await ok('/api/sessions/'+session.id+'/runs',alice.token))).toHaveLength(2);
  });
  it.each(['cross','same','fork'])('relays the exact code state to Codex for a %s-node review',async(mode)=>{
    const alice=await member('Alice'),first=await node('A');
    let target=first;
    if(mode==='cross') {
      const clone=path.join(root,'clone');git(repo,'clone','-q',repo,clone);target=await node('B',clone);
    }
    const writer=await agent(first.id,alice.member.id),reviewer=await agent(target.id,alice.member.id,'codex',{permission:'read_only'});
    const {session,chatResult}=await launch(alice.token,writer.id);
    const sid='/api/sessions/'+session.id;
    const data={targetPublishedAgentId:reviewer.id,handoffNote:'inspect all changes',acceptanceCriteria:'match bytes',forkWorktree:mode==='fork'};
    const result=await ok(sid+'/handoff',alice.token,data),run=result.runs[0];
    expect(run).toMatchObject({sessionId:session.id,workerNodeId:target.id,baseCommitSha:base,parentRunId:chatResult.runs[0].id,status:'completed'});
    expect(run.worktreeId===session.worktreeId).toBe(mode==='same');
    expect(result.assistantMessages[0].content).toBe('reviewed '+fs.realpathSync(treePath(run.worktreeId)));
    expect(fs.existsSync(treePath(run.worktreeId))).toBe(true);
    const messages=await ok(sid+'/messages',alice.token),meta=messages.find((m:any)=>m.metadata?.kind==='agent_handoff').metadata;
    expect(meta).toMatchObject({fromRunId:run.parentRunId,fromAgentId:writer.id,toAgentId:reviewer.id,baseCommitSha:base,
      sourceHeadSha:session.headCommitSha,filesChanged:['README.md','binary.bin','new.txt','windows.txt'],patchDigest:expect.stringMatching(/^[0-9a-f]{64}$/)});
    expect(meta.sourceHeadSha).not.toBe(base);
    const capsule=runtime.pmo.getTaskCapsule(session.goalId)!;
    expect(capsule.fileMap).toEqual(meta.filesChanged);expect(capsule.handoffLayer).toContain(meta.patchDigest);
    expect((await ok('/api/worktrees/'+run.worktreeId+'/diff/files',alice.token)).totalFiles).toBe(4);
  });
  it('reserves fanout quotas atomically and runs isolated branches concurrently at one commit',async()=>{
    const alice=await member('Alice'),n=await node('A'),a=await agent(n.id,alice.member.id,'gemini',{dailyRunLimit:1}),
      b=await agent(n.id,alice.member.id,'codex');
    const endpoint=project+'/tasks/fanout',target={publishedAgentId:a.id},data={content:'two concurrent branches',baseCommitSha:base};
    expect((await request(endpoint,alice.token,{...data,targets:[target,target]})).status).toBe(429);
    expect(await ok('/api/sessions',alice.token)).toHaveLength(0);
    const {goal,branches}=await ok(endpoint,alice.token,{...data,targets:[target,{publishedAgentId:b.id}]});
    expect(goal.track).toBe('main');expect(new Set(branches.map((x:any)=>x.worktreeId)).size).toBe(2);
    for(const {session,run,worktreeId} of branches) {
      expect(session.goalId).toBe(goal.id);expect(run).toMatchObject({goalId:goal.id,status:'completed',baseCommitSha:base});
      const dir=treePath(worktreeId);
      expect(git(dir,'branch','--show-current')).toMatch(/^cove\/fanout-/);
      expect(fs.readFileSync(path.join(dir,'answer.txt'),'utf8')).toBe(path.basename(dir));
    }
  });
  it('queues a destructive merge request, shares its session and scopes pending questions',async()=>{
    const alice=await member('Alice'),bob=await member('Bob'),a=await agent((await node('A')).id,alice.member.id);
    const {session}=await launch(alice.token,a.id,'start'),sid='/api/sessions/'+session.id;
    expect((await request(sid+'/request-merge',alice.token,{})).status).toBe(409);
    fs.writeFileSync(path.join(treePath(session.worktreeId),'migration.sql'),'-- filler\n'.repeat(7000)+'DROP TABLE accounts;\n');
    const question=await ok(sid+'/questions',owner,{questions:[{question:'Proceed?',options:[{label:'Yes'},{label:'No'}]}]});
    expect((await ok(project+'/needs-you',bob.token)).pendingQuestions).toHaveLength(0);
    const decision=await ok(sid+'/request-merge',alice.token,{});
    expect(decision.riskType).toBe('db_destructive');
    expect(decision.options.map((o:any)=>o.id)).toEqual(['opt-approve-pr','opt-approve-merge','opt-revise']);
    expect((await ok(project+'/needs-you')).mergeRequests).toContainEqual(decision);
    expect(await ok(project+'/needs-you',bob.token)).toEqual({pendingQuestions:[question.questionCard]});
    expect((await request(sid+'/request-merge',bob.token,{})).status).toBe(403);
  });
  it('runs local PMO annotations in the existing checkout even when a snippet mentions another role',async()=>{
    const tree=await localTree(),now=Date.now(),sid='local-feedback';
    runtime.db.prepare("UPDATE roles SET primary_engine_id='mock',primary_model='cove-sim-v1' WHERE id='role-pmo'").run();
    runtime.db.prepare(`INSERT INTO sessions(id,project_id,title,role_id,worktree_id,base_commit_sha,created_at,updated_at)
      VALUES(?,?,'local task','role-pmo',?,?,?,?)`).run(sid,pid,tree.id,base,now,now);
    const worker=runtime.workerRegistry.pickWorker('mock');
    const execute=vi.spyOn(worker,'execute').mockImplementation(async spec=>{
      expect(spec.cwd).toBe(tree.path);
      expect(spec.prompt).toContain('[文件 README.md · 第 1 行]');
      fs.writeFileSync(path.join(spec.cwd,'README.md'),'fixed locally\n');
      return {finalText:'fixed',handoffSummary:'fixed',inputTokens:1,outputTokens:1,steps:[],artifactIds:[]};
    });
    const reply=await ok('/api/sessions/'+sid+'/diff-feedback',owner,{annotations:[
      {filePath:'README.md',startLine:1,snippet:'@backend',comment:'correct the example'}]});
    expect(reply.userMessage.metadata).toMatchObject({kind:'diff_annotations',worktreeId:tree.id,commitSha:base});
    expect(execute).toHaveBeenCalledTimes(1);
    expect(reply.runs[0]).toMatchObject({sessionId:sid,worktreeId:tree.id});
    expect(fs.readFileSync(path.join(tree.path,'README.md'),'utf8')).toBe('fixed locally\n');
  });
  it('checks source handoff permission, target grant and quota before switching a session',async()=>{
    const alice=await member('Alice'),bob=await member('Bob'),n=await node('A');
    const source=await agent(n.id,alice.member.id,'gemini',{allowHandoff:false});
    const target=await agent(n.id,alice.member.id,'codex',{dailyTokenLimit:0});
    const privateAgent=await agent(n.id,bob.member.id,'codex');
    const {session}=await launch(alice.token,source.id,'start'),sid='/api/sessions/'+session.id;
    const handoff=(data:object)=>request(sid+'/handoff',alice.token,data);
    expect((await handoff({targetPublishedAgentId:target.id})).status).toBe(403);
    runtime.db.prepare('UPDATE published_agents SET allow_handoff=1 WHERE id=?').run(source.id);
    expect((await handoff({targetRoleId:'role-pmo'})).status).toBe(403);
    expect((await handoff({targetPublishedAgentId:privateAgent.id})).status).toBe(403);
    expect((await handoff({targetPublishedAgentId:target.id})).status).toBe(429);
    expect(await ok(sid+'/runs',alice.token)).toHaveLength(1);
    runtime.db.prepare('UPDATE published_agents SET daily_token_limit=100 WHERE id=?').run(target.id);
    const transferred=await handoff({targetPublishedAgentId:target.id,handoffNote:'continue writing'});
    expect(transferred.status).toBe(200);
    expect(transferred.body.runs[0].worktreeId).toBe(session.worktreeId);
  });
  it('refuses dirty host checkouts before checkpointing and merges after the host is clean',async()=>{
    const tree=await localTree(),opts={db:runtime.db,repoPath:repo,worktreeId:tree.id,snapshotRoot:path.join(root,'snap')};
    fs.writeFileSync(path.join(tree.path,'feature'),'feature');
    fs.writeFileSync(path.join(repo,'README.md'),'local edit');
    await expect(mergeWorktreeToLocal(opts)).rejects.toThrow('主工作区存在未提交改动');
    expect(git(tree.path,'rev-parse','HEAD')).toBe(base);
    expect(fs.readFileSync(path.join(repo,'README.md'),'utf8')).toBe('local edit');
    git(repo,'restore','README.md');
    expect((await mergeWorktreeToLocal(opts)).targetBranch).toBe('main');
    expect(fs.readFileSync(path.join(repo,'feature'),'utf8')).toBe('feature');
  });
});
