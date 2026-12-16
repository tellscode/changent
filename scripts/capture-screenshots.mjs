import { spawn } from 'node:child_process';
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
const server = spawn(process.execPath, ['scripts/e2e-server.mjs'], { env: { ...process.env, E2E_PORT: '3155' }, stdio: 'ignore' });
const base = 'http://127.0.0.1:3155';
async function wait() { for (let i=0;i<60;i++){ try { if ((await fetch(base+'/api/health')).ok) return; } catch {} await new Promise(r=>setTimeout(r,150)); } throw new Error('server'); }
try {
  await wait();
  const boot = await (await fetch(base+'/api/bootstrap')).json();
  const csrf = boot.csrfToken;
  const h = { 'x-changent-csrf': csrf, 'content-type': 'application/json' };
  const call = async (m,p,b,extra={}) => { const r=await fetch(base+p,{method:m,headers:{...h,...extra},...(b!==undefined?{body:JSON.stringify(b)}:{})}); return r.json(); };
  await call('POST','/api/secrets',{name:'DEMO_API_KEY',value:'demo-safe-value-not-real',scope:'global'});
  const cfg = await call('POST','/api/items',{category:'config',slug:'provider-demo',displayName:'Provider Demo',description:'Root provider configuration for the demo project',configKey:'provider',value:{apiKey:'{{secret:DEMO_API_KEY}}',model:'demo-model'}});
  const ctx = await call('POST','/api/items',{category:'context',slug:'project-guide',displayName:'Project Guide',description:'Shared project conventions',body:'Follow the repository guide.\n\nToken placeholder: {{secret:DEMO_API_KEY}}'});
  const agent = await call('POST','/api/items',{category:'agent',slug:'reviewer',displayName:'Code Reviewer',description:'Reviews pull requests',content:'---\ndescription: Reviews pull requests for correctness\nmode: subagent\n---\nReview changes carefully.'});
  const p1='11111111-1111-4111-8111-111111111111';
  let st = await call('GET',`/api/projects/${p1}`);
  st = await call('POST',`/api/projects/${p1}/current/toggle`,{expectedToken:st.token,itemId:cfg.id,enabled:true});
  await call('POST',`/api/projects/${p1}/current/toggle`,{expectedToken:st.token,itemId:ctx.id,enabled:true});
  st = await call('GET',`/api/projects/${p1}`);
  await call('POST',`/api/projects/${p1}/current/toggle`,{expectedToken:st.token,itemId:agent.id,enabled:true});
  await call('POST',`/api/projects/${p1}/save-as-profile`,{expectedToken:(await call('GET',`/api/projects/${p1}`)).token,name:'Starter Profile',description:'Balanced configuration for demos'});
  await call('POST',`/api/projects/${p1}/apply`,{}, {'Idempotency-Key':'demo-apply-1'});
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  const shots = [
    ['current-workspace', `/projects/${p1}/current`, 700],
    ['library', '/library', 700],
    ['secrets', '/secrets', 700],
    ['history', `/projects/${p1}/history`, 700],
  ];
  for (const [name, path, waitMs] of shots) {
    await page.goto(base + path, { waitUntil: 'networkidle' });
    await page.waitForTimeout(waitMs);
    await page.screenshot({ path: `web/next-app/public/screenshots/${name}.png`, fullPage: false });
  }
  await browser.close();
  console.log('screenshots captured');
} finally {
  server.kill('SIGTERM');
}
