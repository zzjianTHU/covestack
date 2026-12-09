import {createServer} from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {AddressInfo} from 'node:net';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createDaemonRuntime,type DaemonRuntime} from '../src/api/server.js';

let runtime:DaemonRuntime,root:string,url:string,owner:string,port:number;
const project='proj-coveworker';
const upstream=createServer((req,res)=>{
  res.setHeader('Content-Type',req.url==='/asset'?'text/plain':'text/html');
  res.end(req.url==='/asset'?'asset':'<body><a href="/asset">示例</a></body>');
});
beforeEach(async()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'cove-preview-'));
  vi.stubEnv('COVE_RUNNER_ROOT',path.join(root,'runner'));
  vi.stubEnv('COVE_REQUIRE_AUTH','1');
  const ssh=path.join(root,'ssh');
  fs.writeFileSync(ssh,'#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift 2\nexec "$@"\n',{mode:0o755});
  vi.stubEnv('COVE_SSH_BIN',ssh);
  vi.stubEnv('COVE_SSH_LOOPBACK_PYTHON','0');
  runtime=createDaemonRuntime({defaultRepoPath:root,seedDemoData:false,skipInitialHealthCheck:true,
    paths:{port:0,dataDir:root,dbPath:path.join(root,'db'),worktreeRoot:path.join(root,'trees'),snapshotRoot:path.join(root,'snap'),
      mcpConfigRoot:path.join(root,'mcp'),heartbeatIntervalMs:30000,stallThresholdMs:90000}});
  await Promise.all([runtime.server,upstream].map(s=>new Promise<void>(resolve=>s.listen(0,'127.0.0.1',resolve))));
  url='http://127.0.0.1:'+(runtime.server.address() as AddressInfo).port;
  port=(upstream.address() as AddressInfo).port;
  owner=fs.readFileSync(path.join(root,'owner.key'),'utf8');
  runtime.db.prepare('INSERT INTO exec_nodes(id,project_id,name,kind,ssh_host,repo_path,created_at,updated_at) VALUES(?,?,?,?,?,?,0,0)')
    .run('remote',project,'remote','ssh','fixture',root);
  for (const id of ['local','remote']) runtime.db.prepare('INSERT INTO worktrees(id,project_id,branch_name,path,base_branch,created_at,exec_node_id) VALUES(?,?,?,?,?,0,?)')
    .run(id,project,'preview',root,'main',id==='remote'?id:null);
});
afterEach(async()=>{
  upstream.closeAllConnections();
  await Promise.all([runtime.close(),new Promise(resolve=>upstream.close(resolve))]);
  vi.unstubAllEnvs();fs.rmSync(root,{recursive:true,force:true});
});
it.each(['local','remote'])('serves isolated preview HTML and assets through %s transport',async tree=>{
  const endpoint=url+'/api/preview/'+tree+'/'+port;
  const headers={authorization:'Bearer '+owner};
  const response=await fetch(endpoint+'/?designMode=1',{headers});
  expect(response.status).toBe(200);
  expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
  const html=await response.text();
  expect(html).toContain('cove:picked-element');
  const asset=html.match(/href="([^"]+\/asset)"/)![1];
  const moduleResource=await fetch(url+asset,{headers:{origin:'null'}});
  expect(moduleResource.headers.get('access-control-allow-origin')).toBe('null');
  expect(await moduleResource.text()).toBe('asset');
  const plain=await fetch(endpoint+'/',{headers});
  expect(await plain.text()).not.toContain('cove:picked-element');
  const bootstrap=await fetch(endpoint+'/asset?token='+owner,{redirect:'manual'});
  expect(bootstrap.headers.get('location')).toBe('/api/preview/'+tree+'/'+port+'/asset');
  const cookie=bootstrap.headers.get('set-cookie')!.split(';')[0];
  expect(await (await fetch(endpoint+'/asset',{headers:{cookie}})).text()).toBe('asset');
  expect((await fetch(endpoint+'/asset',{method:'HEAD',headers})).status).toBe(200);
});
it('checks identity, tree visibility and destination port before proxying',async()=>{
  const headers={authorization:'Bearer '+owner,'content-type':'application/json'};
  for(const unsafe of [0,80,4321,65536,(runtime.server.address() as AddressInfo).port])
    expect((await fetch(url+'/api/preview/local/'+unsafe,{headers})).status).toBe(400);
  const endpoint=url+'/api/preview/local/'+port;
  expect((await fetch(endpoint)).status).toBe(401);
  const {token}=await (await fetch(url+'/api/projects/'+project+'/members',{method:'POST',headers,body:JSON.stringify({name:'Member'})})).json() as {token:string};
  expect((await fetch(endpoint,{headers:{authorization:'Bearer '+token}})).status).toBe(403);
});

it('permits replies only in the initiating member cabin and invalidates preview on revocation',async()=>{
  const ownerHeaders={authorization:'Bearer '+owner,'content-type':'application/json'};
  const createMember=async(name:string)=>(await (await fetch(url+'/api/projects/'+project+'/members',{
    method:'POST',headers:ownerHeaders,body:JSON.stringify({name})})).json()) as {token:string;member:{id:string}};
  const alice=await createMember('Alice'), bob=await createMember('Bob');
  runtime.db.prepare(`INSERT INTO sessions(id,project_id,title,role_id,worktree_id,initiator_member_id,visibility,created_at,updated_at)
    VALUES('cabin',?,'Review','role-pmo','local',?,'shared',0,0)`).run(project,alice.member.id);
  const card={kind:'ask_question',questionCard:{id:'question',sessionId:'cabin',status:'pending',questions:[{id:'answer',question:'Continue?'}]}};
  runtime.db.prepare("INSERT INTO messages(id,session_id,sender_type,content,metadata,created_at) VALUES('question','cabin','system','',?,0)").run(JSON.stringify(card));
  const answer=(token:string)=>fetch(url+'/api/sessions/cabin/questions/question/answer',{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({answers:{answer:'Yes'}})});
  expect((await answer(bob.token)).status).toBe(403);
  expect((await answer(alice.token)).status).toBe(200);
  const endpoint=url+'/api/preview/local/'+port+'/asset';
  const response=await fetch(endpoint,{headers:{authorization:'Bearer '+bob.token}});
  expect(response.status).toBe(200);
  const cookie=response.headers.get('set-cookie')!.split(';')[0];
  await fetch(url+'/api/members/'+bob.member.id+'/revoke',{method:'POST',headers:ownerHeaders,body:'{}'});
  expect((await fetch(endpoint,{headers:{cookie}})).status).toBe(401);
});
