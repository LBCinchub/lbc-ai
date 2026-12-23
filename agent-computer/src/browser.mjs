import { safeUrl } from './core.mjs';

// Playwright headless Chromium adapter. One browser, isolated context per session.
export class PlaywrightAdapter {
  constructor(){ this.browser=null; }
  async ensure(){
    if(!this.browser){
      const { chromium } = await import('playwright');
      this.browser = await chromium.launch({ headless:true, args:['--no-sandbox','--disable-dev-shm-usage'] });
    }
    return this.browser;
  }
  async openSession(){
    const browser=await this.ensure();
    const context=await browser.newContext({ viewport:{width:1280,height:800} });
    const page=await context.newPage();
    page.setDefaultTimeout(15000);
    // Block navigation to private/unsafe targets (basic SSRF guard; DNS rebinding needs egress firewall in prod).
    await page.route('**/*', route=>{
      const u=route.request().url();
      if(u.startsWith('data:')||u.startsWith('blob:')) return route.continue();
      return safeUrl(u) ? route.continue() : route.abort();
    });
    return {context,page};
  }
  async closeSession(h){ await h?.context?.close().catch(()=>{}); }
  locator(page,step){
    if(step.selector) return page.locator(step.selector).first();
    return page.getByText(step.label,{exact:false}).first();
  }
  async meta(page){ return {url:page.url(), title:await page.title().catch(()=>'' )}; }
  async runStep(h,step){
    const {page}=h;
    switch(step.action){
      case 'open': await page.goto(safeUrl(step.url),{waitUntil:'domcontentloaded'}); return this.meta(page);
      case 'search': await page.goto('https://duckduckgo.com/?q='+encodeURIComponent(step.query),{waitUntil:'domcontentloaded'}); return this.meta(page);
      case 'click': await this.locator(page,step).click(); await page.waitForLoadState('domcontentloaded').catch(()=>{}); return this.meta(page);
      case 'type': { const loc=step.selector?page.locator(step.selector).first():page.getByLabel(step.label).first();
        await loc.fill(step.text); return this.meta(page); }
      case 'read': { const text=await page.evaluate(()=>document.body?.innerText||'');
        return {...await this.meta(page), text:text.slice(0,8000)}; }
      case 'screenshot': { const buf=await page.screenshot({type:'jpeg',quality:60});
        return {...await this.meta(page), screenshot_base64:buf.toString('base64'), format:'jpeg'}; }
      case 'scroll': await page.mouse.wheel(0,800); return this.meta(page);
      case 'wait': await page.waitForTimeout(step.ms||1000); return this.meta(page);
      default: throw new Error('unknown action');
    }
  }
}
