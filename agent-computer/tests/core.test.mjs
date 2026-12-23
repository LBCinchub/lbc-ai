import test from 'node:test'; import assert from 'node:assert';
import { AgentComputer, safeUrl, isRiskyStep, isAuthorized, validateSteps } from '../src/core.mjs';
const fake={async openSession(id){return{id,log:[]}},async closeSession(){},
  async runStep(h,s){h.log.push(s.action);return{url:s.url||'https://example.com',title:'Ex',text:'hello'}}};
const wait=async(fn)=>{for(let i=0;i<50;i++){if(fn())return;await new Promise(r=>setTimeout(r,10));}throw new Error('timeout')};

test('auth + ssrf guard',()=>{
  assert.equal(isAuthorized({headers:{authorization:'Bearer k'}},'k'),true);
  assert.equal(isAuthorized({headers:{authorization:'Bearer x'}},'k'),false);
  assert.equal(safeUrl('http://127.0.0.1/admin'),null);
  assert.equal(safeUrl('http://192.168.1.1'),null);
  assert.ok(safeUrl('https://hajwheels.com'));
});
test('risky detection + validation',()=>{
  assert.equal(isRiskyStep({action:'click',label:'Pay now'}),true);
  assert.equal(isRiskyStep({action:'read'}),false);
  assert.throws(()=>validateSteps([{action:'open',url:'http://localhost'}]));
});
test('queue runs, pauses for approval, resumes, owner isolation',async()=>{
  const c=new AgentComputer(fake); const s=await c.createSession('mister-t');
  const t=c.submit({sessionId:s.id,ownerId:'mister-t',steps:[
    {action:'open',url:'https://example.com'},{action:'click',label:'Submit order'},{action:'read'}]});
  await wait(()=>c.getTask(t.id,'mister-t').status==='waiting_approval');
  assert.equal(c.getTask(t.id,'someone-else'),null);
  c.approve(t.id,'mister-t',true);
  await wait(()=>c.getTask(t.id,'mister-t').status==='done');
  assert.equal(c.getTask(t.id,'mister-t').results.length,3);
});
test('declined approval blocks',async()=>{
  const c=new AgentComputer(fake); const s=await c.createSession('o');
  const t=c.submit({sessionId:s.id,ownerId:'o',steps:[{action:'click',label:'Login'}]});
  await wait(()=>c.getTask(t.id,'o').status==='waiting_approval');
  assert.equal(c.approve(t.id,'o',false).status,'blocked');
});
