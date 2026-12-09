import { randomBytes } from 'node:crypto';
import type { Express, Request } from 'express';
import type { ActorIdentity } from '@coveworker/shared';
import type { Access } from './access.js';
import type { PublishedRuns } from '../orchestrator/published-runs.js';
import { mapWorktreeRow } from '../db/database.js';

const picker = `<script>(() => {
  let hovered, saved;
  function reset() {
    if (hovered) {
      hovered.style.setProperty('outline', saved[0], saved[1]);
      hovered = null;
    }
  }
  document.addEventListener('pointerover', e => {
    reset();
    if (!(e.target instanceof HTMLElement)) return;
    hovered = e.target;
    saved = [hovered.style.outline, hovered.style.getPropertyPriority('outline')];
    hovered.style.setProperty('outline', '2px solid #2563eb', 'important');
  }, true);
  document.addEventListener('pointerout', reset, true);
  window.addEventListener('click', e => {
    e.preventDefault(); e.stopImmediatePropagation();
    const el = e.target;
    if (!(el instanceof Element)) return;
    reset();
    const parts = [];
    for (let p = el; p; p = p.parentElement) {
      if (p.id) { parts.unshift('#' + CSS.escape(p.id)); break; }
      const index = p.parentElement ? [...p.parentElement.children].indexOf(p) + 1 : 1;
      parts.unshift(p.localName + ':nth-child(' + index + ')');
    }
    const css = getComputedStyle(el);
    const computedStyles = Object.fromEntries(['display','color','background-color','font-size','font-family','padding','margin','width','height'].map(k => [k,css.getPropertyValue(k)]));
    window.parent.postMessage({type:'cove:picked-element',tagName:el.tagName,selector:parts.join(' > '),textPreview:el.textContent.trim().slice(0,240),htmlSnippet:el.outerHTML.slice(0,3000),computedStyles},'*');
  }, true);
})();</script>`;

export function mountPreview(app: Express, access: Access, runs: PublishedRuns) {
  const tickets = new Map<string, {actor: ActorIdentity; scope:string; expires:number}>();
  app.get(['/api/preview/:tree/:port','/api/preview/:tree/:port/*'], async (req:Request,res) => {
    const treeId = String(req.params.tree), port = Number(req.params.port);
    const scope = '/api/preview/'+encodeURIComponent(treeId)+'/'+port;
    const url = new URL(req.originalUrl,'http://localhost');
    const cookie = /(?:^|;\s*)cove_preview=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
    const parts=url.pathname.split('/').slice(5);
    const resource=parts[0]==='~asset';
    const credential=resource ? parts[1] : cookie;
    const ticket=credential ? tickets.get(credential) : undefined;
    let actor:ActorIdentity|null;
    if(resource || (cookie && !req.headers.authorization && !url.searchParams.has('token'))) {
      actor=ticket && ticket.scope===scope && ticket.expires>Date.now() ? ticket.actor : null;
      if(actor?.kind==='member' && !runs.store.row('SELECT 1 FROM workspace_members WHERE id=? AND active=1',actor.id)) actor=null;
    } else actor=access.actor(req,true);
    if (!actor) return res.sendStatus(401);
    if (actor.kind==='member' && !runs.store.sessions(actor).some(s=>s.worktreeId===treeId)) return res.sendStatus(403);
    if (!/^\d+$/.test(String(req.params.port)) || port<1024 || port>65535 || port===4321 || port===req.socket.localPort) return res.status(400).json({error:'预览端口不可用'});
    const row=runs.store.row("SELECT * FROM worktrees WHERE id=? AND status='active'",treeId);
    if (!row) return res.sendStatus(404);
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
      'Content-Security-Policy':"sandbox allow-scripts; frame-ancestors 'self'; form-action 'none'; object-src 'none'"});
    if(resource) res.set('Access-Control-Allow-Origin','null');
    let assetKey=credential;
    if (!ticket || url.searchParams.has('token') || req.headers.authorization) {
      for (const [key,ticket] of tickets) if(ticket.expires<=Date.now()) tickets.delete(key);
      const key=randomBytes(32).toString('base64url');
      assetKey=key;
      tickets.set(key,{actor,scope,expires:Date.now()+300000});
      res.cookie('cove_preview',key,{httpOnly:true,path:scope,sameSite:'strict',secure:req.secure,maxAge:300000});
      if(url.searchParams.has('token')) {
        url.searchParams.delete('token');
        return res.redirect(303,url.pathname+url.search);
      }
    }
    const design=url.searchParams.get('designMode')==='1';
    url.searchParams.delete('designMode');
    const upstreamPath=(resource ? parts.slice(2) : parts).join('/');
    const assetRoot=scope+'/~asset/'+assetKey+'/';
    try {
      const result=await runs.treeRequest<{status:number;mime:string;body:string;location?:string}>(mapWorktreeRow(row),'http_proxy',
        {port,method:req.method,path:'/'+upstreamPath+url.search});
      if(result.status>=300 && result.status<400 && result.location) {
        const host='http://127.0.0.1:'+port;
        const destination=new URL(result.location,host+'/'+upstreamPath);
        if(destination.origin!==host) return res.status(502).json({error:'预览服务重定向到了其他地址'});
        if(design) destination.searchParams.set('designMode','1');
        return res.redirect(result.status,assetRoot+destination.pathname.slice(1)+destination.search+destination.hash);
      }
      let body=Buffer.from(result.body,'base64');
      if(/^text\/html\b/i.test(result.mime)) {
        const dir=upstreamPath.slice(0,upstreamPath.lastIndexOf('/')+1);
        let html=body.toString('utf8').replace(/(\s(?:src|href)\s*=\s*["'])\/(?!\/)/gi, '$1'+assetRoot);
        const base='<base href="'+assetRoot+dir.replace(/"/g,'%22')+'">';
        html=/<head(?:\s[^>]*)?>/i.test(html) ? html.replace(/<head(?:\s[^>]*)?>/i,match=>match+base) : base+html;
        if(design) html=/<\/body\s*>/i.test(html)?html.replace(/<\/body\s*>/i,()=>picker+'</body>'):html+picker;
        body=Buffer.from(html);
      }
      if(resource && /javascript|ecmascript/i.test(result.mime)) {
        const js=body.toString('utf8').replace(/(\b(?:from\s*|import\s*(?:\(\s*)?)['"])\/(?!\/)/g,'$1'+assetRoot);
        body=Buffer.from(js);
      } else if(resource && /^text\/css/i.test(result.mime)) {
        body=Buffer.from(body.toString('utf8').replace(/(url\(\s*['"]?)\/(?!\/)/gi,'$1'+assetRoot));
      }
      res.status(result.status).set('Content-Type',result.mime).end(body);
    } catch { res.status(502).json({error:'无法读取工作舱预览服务'}); }
  });
}
