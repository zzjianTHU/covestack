import { resolveModelProfile } from '../adapters/model-capabilities.js';
import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { EngineType, ExecNode, NodeProbeResult, TraceStep, WorkerNodeInfo } from '@coveworker/shared';
import type { WorkerNode, WorkerTaskHooks, WorkerTaskResult, WorkerTaskSpec } from './types.js';

const runner = [new URL('./remote-runner.py', import.meta.url), new URL('./workers/remote-runner.py', import.meta.url)]
  .map(url => fileURLToPath(url)).find(p => fs.existsSync(p));
type Payload = Record<string, unknown>;

export class RemoteRunFailed extends Error {
  constructor(message:string|undefined, readonly result:WorkerTaskResult) { super(message); }
}

export class SshWorkerNode implements WorkerNode {
  readonly kind = 'remote';
  get id() { return this.node.id; }
  get name() { return this.node.name; }
  private readonly transport = new AbortController();
  detach() { this.transport.abort(); }
  private active = 0;
  private waiting: Array<() => void> = [];
  private running = new Set<string>();
  constructor(readonly node: ExecNode) {}
  get local() {
    return this.node.kind === 'local' || this.node.sshHost === 'local' || process.env.COVE_SSH_LOOPBACK_PYTHON === '1';
  }
  supportsEngine(t: EngineType) { return ['claude', 'codex', 'gemini', 'api', 'mock'].includes(t); }
  getInfo(): WorkerNodeInfo {
    return { id: this.id, name: this.name, kind: this.node.kind === 'local' ? 'local' : 'remote',
      status: this.active ? 'busy' : this.node.status === 'offline' ? 'offline' : 'online',
      capabilities: this.node.capabilities, activeRunCount: this.active, lastSeenAt: this.node.lastSeenAt || 0 };
  }
  async slot<T>(fn: () => Promise<T>) {
    if (this.active >= this.node.maxConcurrency) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active++;
    try { return await fn(); }
    finally {
      const next = this.waiting.shift();
      if (next) next(); else this.active--;
    }
  }
  async request<T>(op: string, payload: Payload = {}, event?: (data: any) => void, forward?: string): Promise<T> {
    if (!runner) throw new Error('Remote runner asset missing');
    const data = JSON.stringify({ ...payload, repoPath: this.node.repoPath, nodeId: this.id });
    const args = this.local ? ['-u', runner, op] : [
      '-T', '-oBatchMode=yes', '-oConnectTimeout=5', ...(process.env.COVE_SSH_CONFIG ? ['-F', process.env.COVE_SSH_CONFIG] : []),
      ...(forward ? ['-oExitOnForwardFailure=yes','-R', forward] : []), '--', this.node.sshHost || '', 'python3', '-u', '-', op,
    ];
    const child = spawn(this.local ? 'python3' : process.env.COVE_SSH_BIN || 'ssh', args, {stdio:'pipe', signal: op === 'cancel' ? undefined : this.transport.signal});
    const completion = new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(new Error(stderr || 'SSH stream closed')));
    });
    let stderr = '';
    child.stderr.on('data', b => { stderr = (stderr + b).slice(-4000); });
    child.stdin.on('error', () => {});
    child.stdin.end(this.local ? data : fs.readFileSync(runner,'utf8') +
      '\nserve(sys.argv[1], json.loads(base64.b64decode("' + Buffer.from(data).toString('base64') + '")))\n');
    let last: T;
    const read = async () => {
      for await (const line of createInterface({input:child.stdout})) {
        const item = JSON.parse(line);
        last = item;
        event?.(item);
      }
    };
    await Promise.all([completion, read()]);
    return last!;
  }
  async probeNode(engines: Record<string,string[]> = {claude:['claude'],codex:['codex'],gemini:['agy','gemini'],mock:[]}): Promise<NodeProbeResult> {
    try { return await this.request('probe', {engines}); }
    catch (err) {
      const message = String(err);
      const category = /permission denied/i.test(message) ? 'auth_failed' :
        /python3.*(?:not found|no such file)|spawn python3 ENOENT/i.test(message) ? 'python_missing' : 'ssh_unreachable';
      return {ok:false, category, message, engines:[], status:'offline', checkedAt:Date.now()};
    }
  }
  cancel(runId: string) {
    if (!this.running.has(runId)) return false;
    void this.request('cancel',{runId}).catch(() => {});
    return true;
  }
  async execute(spec: WorkerTaskSpec, hooks: WorkerTaskHooks): Promise<WorkerTaskResult> {
    hooks.onStart?.();
    const profile = resolveModelProfile(spec.engine, spec.model || spec.engine.defaultModel, spec.effort);
    return this.stream(spec.runId, spec.engine.id, hooks, { ...spec, model: profile.model, effort: profile.effort });
  }
  attach(runId:string, engineId:string, hooks:WorkerTaskHooks) {
    return this.stream(runId, engineId, hooks);
  }
  private async stream(runId:string, engineId:string, hooks:WorkerTaskHooks, spec?:WorkerTaskSpec):Promise<WorkerTaskResult> {
    let seq = 0;
    let terminal: {type:string; message?:string; finalText?:string; headCommitSha?:string} | undefined;
    let inputTokens = 0, outputTokens = 0;
    let externalSessionId: string | undefined;
    const steps: TraceStep[] = [];
    const consume = (e: any) => {
      if (this.transport.signal.aborted) return;
      if (e.seq <= seq) return;
      if (e.seq !== seq+1) throw new Error('Remote journal sequence gap');
      seq = e.seq;
      hooks.onHeartbeat();
      switch(e.type) {
        case 'session_id': externalSessionId = e.sessionId; hooks.onExternalSessionId(e.sessionId); break;
        case 'text_delta': hooks.onTextDelta(e.delta); break;
        case 'trace_step': case 'tool_output': {
          const step: TraceStep = {id:randomUUID(), timestamp:Date.now(), kind:e.kind || 'tool',
            label:e.label || e.toolName, detail:e.detail || e.rawOutput};
          steps.push(step); hooks.onTraceStep(step); break;
        }
        case 'plan_update': hooks.onPlanUpdate?.(e.items); break;
        case 'usage': inputTokens += e.inputTokens || 0; outputTokens += e.outputTokens || 0; break;
        case 'rate_limit': hooks.onRateLimit(engineId,e.message,e.cooldownMs); break;
        case 'completed': case 'failed': terminal = e; break;
      }
    };
    this.running.add(runId);
    let proxy: http.Server | undefined;
    let forward: string | undefined;
    try {
      let url = spec?.mcpHttpUrl;
      if (!this.local && url) {
        // Forward only this capability. The desktop daemon also has a trusted loopback API.
        const target = new URL(url);
        proxy = http.createServer((req,res) => {
          if (req.url !== target.pathname+target.search || req.method !== 'POST') {res.writeHead(403).end(); return;}
          const upstream = http.request(target,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'}},
            back => {res.writeHead(back.statusCode || 502,back.headers); back.pipe(res);});
          upstream.on('error', () => res.writeHead(502).end());
          req.pipe(upstream);
        });
        await new Promise<void>((resolve,reject) => {proxy!.once('error',reject);proxy!.listen(0,'127.0.0.1',resolve);});
        const port = (proxy.address() as {port:number}).port;
        const remote = randomInt(20000,60000);
        forward = '127.0.0.1:'+remote+':127.0.0.1:'+port;
        target.port = new URL(url).port;
        const remoteUrl = new URL(url); remoteUrl.port=String(remote); url=remoteUrl.href;
      }
      const payload = {...spec,mcpHttpUrl:url};
      let lastError: unknown;
      for (let attempt=0; (!spec || attempt<5) && !terminal; attempt++) {
        this.transport.signal.throwIfAborted();
        if (attempt) await delay(100 * 2**Math.min(attempt-1,8),undefined,{signal:this.transport.signal});
        try {
          const attach = !spec || attempt > 0;
          await this.request(attach ? 'attach' : 'run', attach ? {runId,afterSeq:seq} : payload,consume,forward);
        } catch (err) {
          lastError=err;
          // A reachable runner explicitly reporting no journal never started this job.
          if (!spec && attempt >= 4 && String(err).includes('FileNotFoundError') && String(err).includes('events.jsonl')) {
            terminal={type:'failed',message:'Remote run journal missing'};
          }
        }
      }
      if (!terminal) throw lastError || new Error('Remote journal unavailable');
      const finalText=terminal.finalText || '';
      const result={finalText,handoffSummary:finalText.slice(0,420),inputTokens,outputTokens,externalSessionId,steps,artifactIds:[],
        headCommitSha:terminal.headCommitSha};
      if (terminal.type === 'failed') throw new RemoteRunFailed(terminal.message,result);
      return result;
    } finally {proxy?.close(); this.running.delete(runId);}
  }
}
