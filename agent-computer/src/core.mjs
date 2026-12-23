import crypto from 'node:crypto';

export const ACTIONS = ['open','search','click','type','read','screenshot','scroll','wait'];
const RISKY = /\b(submit|login|log in|sign in|purchase|buy|checkout|pay|send|delete|confirm order|place order)\b/i;

export function timingSafeEqualStr(a='', b='') {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
export function isAuthorized(req, key) {
  if (!key) return false;
  const h = req.headers?.authorization || '';
  return timingSafeEqualStr(h.replace(/^Bearer\s+/i,''), key);
}
export function safeUrl(input) {
  let u; try { u = new URL(String(input)); } catch { return null; }
  if (!['http:','https:'].includes(u.protocol) || u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
  const ip = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ip) { const [a,b] = ip.slice(1).map(Number);
    if (a===10||a===127||a===0||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===169&&b===254)) return null; }
  if (host.includes(':')) return null; // no raw IPv6 literals in MVP
  return u.toString();
}
export function isRiskyStep(step={}) {
  if (['submit','login','purchase'].includes(step.action)) return true;
  return RISKY.test([step.action, step.selector, step.text, step.label, step.url].filter(Boolean).join(' '));
}
export function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 20) throw new Error('steps must be 1-20 items');
  return steps.map((s,i) => {
    if (!ACTIONS.includes(s?.action)) throw new Error(`step ${i}: bad action`);
    const out = { action:s.action };
    for (const k of ['url','query','selector','text','label']) if (s[k] != null) out[k]=String(s[k]).slice(0,2000);
    if (s.ms != null) out.ms = Math.min(10000, Math.max(0, Number(s.ms)||0));
    if (out.action==='open' && !safeUrl(out.url)) throw new Error(`step ${i}: unsafe url`);
    if (out.action==='search' && !out.query) throw new Error(`step ${i}: query required`);
    if (['click','type'].includes(out.action) && !out.selector && !out.label) throw new Error(`step ${i}: selector or label required`);
    if (out.action==='type' && out.text == null) throw new Error(`step ${i}: text required`);
    return out;
  });
}

// Isolated sessions + FIFO queue. Adapter: {openSession(id), runStep(session,step), closeSession(id)}
export class AgentComputer {
  constructor(adapter, { concurrency=2 }={}) {
    this.adapter=adapter; this.concurrency=concurrency;
    this.sessions=new Map(); this.tasks=new Map(); this.queue=[]; this.running=0;
  }
  async createSession(ownerId='owner') {
    const id=crypto.randomUUID();
    const handle=await this.adapter.openSession(id);
    const s={id, ownerId:String(ownerId).slice(0,200), handle, createdAt:Date.now(), lastUrl:null};
    this.sessions.set(id,s); return {id, ownerId:s.ownerId, createdAt:s.createdAt};
  }
  async closeSession(id, ownerId) {
    const s=this.sessions.get(id); if(!s||s.ownerId!==String(ownerId)) return false;
    this.sessions.delete(id); await this.adapter.closeSession?.(s.handle); return true;
  }
  submit({sessionId, ownerId='owner', steps}) {
    const s=this.sessions.get(sessionId);
    if(!s||s.ownerId!==String(ownerId)) throw Object.assign(new Error('session not found'),{status:404});
    const task={id:crypto.randomUUID(), sessionId, ownerId:s.ownerId, steps:validateSteps(steps),
      status:'queued', index:0, logs:[], results:[], createdAt:Date.now(), approvedThrough:-1};
    this.tasks.set(task.id,task); this.queue.push(task); this.pump();
    return this.view(task);
  }
  view(t){ return {id:t.id,sessionId:t.sessionId,status:t.status,index:t.index,logs:t.logs.slice(-100),
    results:t.results, pendingStep:t.status==='waiting_approval'?t.steps[t.index]:null, createdAt:t.createdAt}; }
  getTask(id,ownerId){ const t=this.tasks.get(id); return t&&t.ownerId===String(ownerId)?this.view(t):null; }
  approve(id,ownerId,approved=true){
    const t=this.tasks.get(id); if(!t||t.ownerId!==String(ownerId)) return null;
    if(t.status!=='waiting_approval') return this.view(t);
    if(!approved){ t.status='blocked'; t.logs.push({at:Date.now(),status:'blocked',message:'Approval declined'}); return this.view(t); }
    t.approvedThrough=t.index; t.status='queued'; this.queue.push(t); this.pump(); return this.view(t);
  }
  cancel(id,ownerId){ const t=this.tasks.get(id); if(!t||t.ownerId!==String(ownerId)) return null;
    if(!['done','failed','blocked'].includes(t.status)){t.status='cancelled'; t.logs.push({at:Date.now(),status:'cancelled',message:'Cancelled'});} return this.view(t); }
  pump(){ while(this.running<this.concurrency && this.queue.length){ const t=this.queue.shift();
    if(t.status==='cancelled') continue; this.running++; this.run(t).finally(()=>{this.running--; this.pump();}); } }
  async run(t){
    const s=this.sessions.get(t.sessionId);
    if(!s){t.status='failed'; t.logs.push({at:Date.now(),status:'failed',message:'Session closed'}); return;}
    t.status='running';
    try{
      while(t.index<t.steps.length){
        if(t.status==='cancelled') return;
        const step=t.steps[t.index];
        if(isRiskyStep(step) && t.approvedThrough<t.index){
          t.status='waiting_approval';
          t.logs.push({at:Date.now(),status:'waiting_approval',message:`Approval needed: ${step.action} ${step.label||step.selector||step.url||''}`.trim()});
          return;
        }
        t.logs.push({at:Date.now(),status:'running',message:`${step.action} ${step.url||step.query||step.label||step.selector||''}`.trim()});
        const r=await this.adapter.runStep(s.handle,step);
        if(r?.url) s.lastUrl=r.url;
        t.results.push({step:t.index,action:step.action,...r});
        t.logs.push({at:Date.now(),status:'done',message:`${step.action} done${r?.title?': '+r.title:''}`});
        t.index++;
      }
      t.status='done';
    }catch(e){ t.status='failed'; t.logs.push({at:Date.now(),status:'failed',message:String(e?.message||e).slice(0,500)}); }
  }
}
