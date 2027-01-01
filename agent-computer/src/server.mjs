import http from 'node:http';
import { AgentComputer, isAuthorized } from './core.mjs';
import { PlaywrightAdapter } from './browser.mjs';
import { createFetcher } from './fetch.mjs';
const fetcher=createFetcher();

const PORT=Number(process.env.PORT||8080);
const KEY=(process.env.LBC_API_KEY||'').trim();
const computer=new AgentComputer(new PlaywrightAdapter(),{concurrency:Number(process.env.CONCURRENCY||2)});
const send=(res,status,obj)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(obj));};
const body=req=>new Promise((resolve,reject)=>{let d='';req.on('data',c=>{d+=c;if(d.length>65536)reject(new Error('too large'));});
  req.on('end',()=>{try{resolve(d?JSON.parse(d):{});}catch{reject(new Error('bad json'));}});});

const server=http.createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://x');
    if(req.method==='GET'&&url.pathname==='/health')
      return send(res,200,{ok:true,service:'lbc-agent-computer',configured:!!KEY,sessions:computer.sessions.size,queued:computer.queue.length,running:computer.running});
    if(!KEY) return send(res,503,{error:'LBC_API_KEY not configured'});
    if(!isAuthorized(req,KEY)) return send(res,401,{error:'Unauthorized'});
    const owner=req.headers['x-lbc-owner']||'owner';
    if(req.method==='POST'&&url.pathname==='/v1/sessions') return send(res,201,await computer.createSession(owner));
    const sess=url.pathname.match(/^\/v1\/sessions\/([\w-]+)$/);
    if(req.method==='DELETE'&&sess) return send(res,200,{closed:await computer.closeSession(sess[1],owner)});
    if(req.method==='POST'&&url.pathname==='/v1/tasks'){const b=await body(req);
      return send(res,202,computer.submit({sessionId:b.sessionId,ownerId:owner,steps:b.steps}));}
    const task=url.pathname.match(/^\/v1\/tasks\/([\w-]+)(\/approve|\/cancel)?$/);
    if(task){
      if(req.method==='GET'&&!task[2]){const t=computer.getTask(task[1],owner);return t?send(res,200,t):send(res,404,{error:'not found'});}
      if(req.method==='POST'&&task[2]==='/approve'){const b=await body(req);const t=computer.approve(task[1],owner,b.approved!==false);
        return t?send(res,200,t):send(res,404,{error:'not found'});}
      if(req.method==='POST'&&task[2]==='/cancel'){const t=computer.cancel(task[1],owner);
        return t?send(res,200,t):send(res,404,{error:'not found'});}
    }
    // Fetch layer (Firecrawl-shaped): scrape / crawl / map -> clean Markdown.
    if(req.method==='POST'&&url.pathname==='/v1/fetch/scrape'){const b=await body(req);
      return send(res,200,await fetcher.scrape(b.url));}
    if(req.method==='POST'&&url.pathname==='/v1/fetch/map'){const b=await body(req);
      return send(res,200,await fetcher.map(b.url));}
    if(req.method==='POST'&&url.pathname==='/v1/fetch/crawl'){const b=await body(req);
      return send(res,200,await fetcher.crawl(b.url,{maxPages:b.maxPages}));}
    return send(res,404,{error:'not found'});
  }catch(e){ return send(res,e.status||400,{error:String(e.message||e).slice(0,300)}); }
});
server.listen(PORT,()=>console.log(`lbc-agent-computer on :${PORT} configured=${!!KEY}`));
