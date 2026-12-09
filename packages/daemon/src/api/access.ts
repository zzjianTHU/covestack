import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import type {IncomingMessage} from 'node:http';
import type {ActorIdentity, ServerWsEvent} from '@coveworker/shared';
import type {DbHandle} from '../db/database.js';
import {isAllowedHost, isAllowedLocalRequest, isAllowedOrigin} from './local-access.js';

export const unauthorized = '请使用有效的访问凭证登录';
export const digest = (token:string) => createHash('sha256').update(token).digest();
export const secret = () => randomBytes(32).toString('base64url');
const loopHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
export function loopback(req:IncomingMessage) {
  return ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '') &&
    loopHost.test(req.headers.host || '');
}
function trustedEntries() {
  const origins = new Set<string>(), hosts = new Set<string>();
  for (const raw of (process.env.COVE_TRUSTED_ORIGINS || '').split(',').map(x=>x.trim()).filter(Boolean)) {
    try {
      const url = new URL(raw.includes('://') ? raw : 'http://'+raw);
      origins.add(url.origin.toLowerCase()); hosts.add(url.host.toLowerCase());
    } catch { /* Ignore invalid configuration entries. */ }
  }
  return {origins, hosts};
}
export function isAllowedControlOrigin(origin: string | undefined) {
  if (isAllowedOrigin(origin)) return true;
  if (!origin) return true;
  return trustedEntries().origins.has(origin.trim().toLowerCase());
}
export function isAllowedControlRequest(req: IncomingMessage) {
  if (isAllowedLocalRequest(req)) return true;
  const {origins, hosts} = trustedEntries();
  const host = (req.headers.host || '').trim().toLowerCase();
  const rawOrigin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
  const origin = rawOrigin?.trim().toLowerCase();
  const previewResource = origin==='null' && (req.method==='GET' || req.method==='HEAD') &&
    /^\/api\/preview\/[^/]+\/\d+\/~asset\/[A-Za-z0-9_-]{43}\//.test(req.url || '');
  return (isAllowedHost(req.headers.host) || hosts.has(host)) &&
    (!origin || previewResource || isAllowedOrigin(rawOrigin) || origins.has(origin));
}
export class Access {
  readonly ownerKey: string;
  constructor(readonly db:DbHandle, dataDir:string) {
    fs.mkdirSync(dataDir,{recursive:true});
    const file = path.join(dataDir,'owner.key');
    try { fs.writeFileSync(file,secret(),{flag:'wx',mode:0o600}); }
    catch(e) {if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e;}
    fs.chmodSync(file,0o600);
    this.ownerKey=fs.readFileSync(file,'utf8').trim();
    if (!this.ownerKey) throw new Error('Empty owner.key');
  }
  actor(req:IncomingMessage, ws=false): ActorIdentity | null {
    const auth=req.headers.authorization;
    const query=ws ? new URL(req.url || '/', 'http://localhost').searchParams.get('token') : null;
    const token=auth === undefined ? query : /^Bearer (\S+)$/i.exec(auth)?.[1] ?? '';
    if (token === null ? loopback(req) && process.env.COVE_REQUIRE_AUTH!=='1' :
        timingSafeEqual(digest(token),digest(this.ownerKey))) {
      const projects=this.db.prepare('SELECT id FROM projects').all() as {id:string}[];
      return {kind:'owner',id:'owner',name:'管理员',projectIds:projects.map(p=>p.id)};
    }
    if (!token) return null;
    const hash=digest(token);
    const member=this.db.prepare('SELECT * FROM workspace_members WHERE token_hash=? AND active=1').get(hash.toString('hex')) as
      {id:string;name:string;project_id:string;token_hash:string}|undefined;
    return member && timingSafeEqual(hash,Buffer.from(member.token_hash,'hex')) ?
      {kind:'member',id:member.id,name:member.name,projectIds:[member.project_id]} : null;
  }
  visible(actor:ActorIdentity,sessionId:string,write=false) {
    if (actor.kind==='owner') return true;
    return !!this.db.prepare(`SELECT 1 FROM sessions WHERE id=? AND project_id=? AND
      (initiator_member_id=? OR (visibility='shared' AND ?=0))`).get(sessionId,actor.projectIds[0],actor.id,Number(write));
  }
  event(actor:ActorIdentity,event:ServerWsEvent) {
    if(actor.kind==='owner') return true;
    switch(event.type) {
      case 'message:created': case 'run:delta': case 'run:trace': case 'run:plan': case 'loop:updated':
        return this.visible(actor,event.payload.sessionId);
      case 'run:status': return this.visible(actor,event.payload.run.sessionId);
      case 'session:updated': return this.visible(actor,event.payload.session.id);
      case 'board:updated': return actor.projectIds.includes(event.payload.projectId) &&
        (!event.payload.goal || !!this.db.prepare(`SELECT 1 FROM sessions WHERE project_id=? AND goal_id=?
        AND (initiator_member_id=? OR visibility='shared')`).get(event.payload.projectId,event.payload.goal.id,actor.id));
      default:return false;
    }
  }
}
