import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { chromium } from '../scripts/chromium.mjs';
import { createServer } from '../server.mjs';
import { TraceOpsOrchestrator } from '../src/orchestrator.mjs';
import { canonicalJson, verifyPacket } from '../src/integrity.mjs';

const capture = process.argv.includes('--screenshots');
const hosted = process.env.TRACEOPS_PAGES_TEST === '1';
const origins = {}, servers = [];
let b, downloads;
const el = s => `document.querySelector(${JSON.stringify(s)})`;
const value = s => b.evaluate(`${el(s)}?.innerText`);
const click = s => b.click(s);
const action = name => click(`[data-action="${name}"]`);
const complete = () => b.waitFor(`!${el('#btn-reset')}.disabled && ${el('#error')}.hidden`);
const view = async name => {
  await click(`[data-view="${name}"]`);
  await b.waitFor(`!${el('#'+name)}.hidden`);
  await b.settle();
};
const choose = async key => {
  await b.evaluate(`(() => { const picker = ${el('#pair-select')}; picker.value='${key}'; picker.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await b.settle();
};
const submit = async name => {
  await action(name);
  await complete();
};
async function approveAll() {
  await action('review');
  await b.waitFor('document.querySelector("dialog").open');
  await click('#confirm-review');
  await complete();
}
async function screenshot(name) {
  if (!capture) return;
  await b.evaluate('window.scrollTo(0,0)');
  await b.settle();
  assert.deepEqual(await b.screenshot('assets/'+name+'.png'),[1440,900]);
}
async function assertLayout(width) {
  const result = await b.evaluate(`(() => {
    const visible = [...document.querySelectorAll('header a, header button, main section:not([hidden]) button, .panel-head, .kpi, .page-heading, .scope-panel, .workflow, .pipeline li')].filter(el=>el.offsetWidth);
    const clipped = visible.filter(el=>{
      const r=el.getBoundingClientRect();
      return r.left < -1 || r.right > innerWidth+1 || (el.scrollWidth>el.clientWidth+2 && getComputedStyle(el).overflowX !== 'auto');
    }).map(el=>el.outerHTML.slice(0,110));
    const collisions = [];
    for (const selector of ['nav','.workflow','.kpi-grid','.scenario-row','.metrics-head','.summary','.audit-checks','.panel-head','.page-heading','.wire-row','.agent-info','.payload-tabs','.memory-row']) {
      for(const container of document.querySelectorAll(selector)){
        const parts=[...container.children].map(el=>el.getBoundingClientRect()).filter(r=>r.width && r.height);
        for(let i=0;i<parts.length;i++)for(const q of parts.slice(i+1)){
          const p=parts[i];
          if(Math.min(p.right,q.right) - Math.max(p.left,q.left)>1 && Math.min(p.bottom,q.bottom) - Math.max(p.top,q.top)>1)
            collisions.push(selector);
        }
      }
    }
    for (const node of document.querySelectorAll('main section:not([hidden]) .node')) {
      const box=node.querySelector('.plate').getBoundingClientRect();
      if(!box.width)continue;
      for(const text of node.querySelectorAll('text')) {
        const t=text.getBoundingClientRect();
        if(t.left<box.left||t.right>box.right||t.top<box.top||t.bottom>box.bottom) clipped.push(text.textContent);
      }
    }
    return { width:innerWidth, scroll:document.documentElement.scrollWidth, clipped, collisions, error:document.querySelector('#error').innerText };
  })()`);
  assert.deepEqual(result,{width,scroll:width,clipped:[],collisions:[],error:''});
}

before(async()=>{
  if (capture) await mkdir('assets',{recursive:true});
  if (hosted) origins.static='https://webinstudio-plugins.github.io/traceops-meko/';
  else for(const name of ['static','server']) {
    const orchestrator = new TraceOpsOrchestrator({ mcpUrl:'',token:'' });
    const server=createServer({ staticOnly:name==='static',orchestrator });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    servers.push(server);
    origins[name]=`http://127.0.0.1:${server.address().port}/`;
  }
  b=await chromium();
  downloads=await mkdtemp(resolve('.qa','downloads-'));
  await b.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
});
after(async()=>{
  for(const server of servers){ server.closeAllConnections();server.close(); }
  await b?.cleanup();
  if(downloads?.startsWith(resolve('.qa','downloads-'))) await rm(downloads,{recursive:true,force:true,maxRetries:4});
});
const modes=hosted||capture ? ['static'] : ['static','server'];
for (const mode of modes) {
  test(`${mode} loads the correct runtime with CPU-only rendering and no API probe on Pages`,async()=>{
    await b.viewport(1440,900);
    b.requests.length=0;
    await b.navigate(origins[mode]);
    assert.equal(await b.evaluate('document.documentElement.dataset.runtime'),mode==='static'?'standalone':'server');
    assert.equal(await value('#runtime-badge'),'Deterministic Local Meko Protocol Mirror');
    assert.equal(await b.evaluate('document.querySelectorAll("nav a").length'),4);
    assert.equal(await b.evaluate('document.createElement("canvas").getContext("webgl")===null'),true);
    assert.ok(await b.evaluate("document.fonts.check('14px Geist') && document.fonts.check('12px GeistMono')"));
    assert.equal(b.requests.some(url=>url.includes('/api/')),mode==='server');
    await assertLayout(1440);
  });
  test(`${mode} graph supports direct inspection, keyboard selection and expansion`,async()=>{
    await click('[data-node=pool]');
    assert.match(await value('.trace-detail'),/idle slots/);
    await b.evaluate(`${el('[data-node=raft]')}.focus()`);
    await b.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter'});
    assert.match(await value('.trace-detail'),/Heartbeat/);
    await action('expand');
    assert.ok(await b.evaluate('document.querySelector("dialog").open'));
    assert.ok(await b.evaluate('new Set([...document.querySelectorAll("[id]")].map(e=>e.id)).size===document.querySelectorAll("[id]").length'));
    await click('#dialog [data-node=fix]');
    assert.match(await value('#dialog .trace-detail'),/SKIP LOCKED/);
    await click('#dialog .icon-btn');
  });
  test(`${mode} private-only recall repeats all cold steps and dead ends`,async()=>{
    await submit('cold');
    assert.match(await value('#kpi-tokens'),/9,420/);
    await action('review');
    assert.equal(await b.evaluate('document.querySelectorAll(".review-item input:checked").length'),3);
    await click('#dialog .icon-btn');
    await submit('warm');
    assert.match(await value('.phase'),/No recall/);
    assert.equal((await value('#kpi-tokens')).match(/9,420/g).length,2);
    assert.equal((await value('#kpi-deadends')).match(/2/g).length,2);
  });
  test(`${mode} withholding both rejected traces leaves 5,940 tokens and two dead ends`,async()=>{
    await action('review');
    await click('.review-item:nth-child(1) input');
    await click('.review-item:nth-child(2) input');
    await click('#confirm-review');await complete();
    await submit('warm');
    assert.match(await value('#kpi-tokens'),/5,940/);
    assert.match(await value('.phase'),/Partial/);
  });
  test(`${mode} enabling promotion and toggling pruning changes real usage records`,async()=>{
    await approveAll();
    await submit('warm');
    assert.match(await value('#kpi-tokens'),/2,680/);
    await click('.switch');await complete();
    assert.match(await value('#kpi-tokens'),/5,940/);
    await click('.switch');await complete();
    assert.match(await value('#kpi-tokens'),/2,680/);
    assert.match(await value('.kpi'),/71\.5%/);
    assert.equal(await b.evaluate('document.querySelectorAll(".pipeline li.done").length'),3);
    assert.equal(await b.evaluate('document.querySelectorAll(".edge.cyan").length'),4);
    await assertLayout(1440);
    await screenshot('01_war_room_decision_graph');
    await action('patch');
    assert.match(await value('#dialog-code'),/FOR UPDATE SKIP LOCKED/);
    await click('#dialog .icon-btn');
    await click('[data-agent="2"]');
    assert.match(await value('#dialog'),/1,660 tokens/);
    await click('#dialog .icon-btn');
  });
  test(`${mode} incident selector switches pairs and memory panels can promote and revoke individually`,async()=>{
    await choose('B');
    assert.match(await value('.scenario-row'),/INC-301/);
    await submit('cold');
    await choose('C');await submit('cold');
    await view('memory');
    assert.equal(await b.evaluate('document.querySelectorAll("[data-action=promote]").length'),4);
    await submit('revoke');
    assert.equal(await b.evaluate('document.querySelectorAll("[data-action=promote]").length'),5);
    await submit('promote');
    await submit('promote');
    assert.equal(await b.evaluate('document.querySelectorAll("[data-action=promote]").length'),3);
    assert.match(await value('.coverage'),/14 \/ 14/);
    await assertLayout(1440);
    await screenshot('02_meko_memory_mcp_wire');
    await action('coverage');
    assert.equal(await b.evaluate('document.querySelectorAll(".coverage-row").length'),14);
    await click('#dialog .icon-btn');
  });
  test(`${mode} all wire filters, row selection and payload tabs work`,async()=>{
    for(const filter of ['Memory','Datapacks','Conversations','Artifacts','Search','Usage']) {
      await click(`[data-filter="${filter}"]`);
      const name=JSON.parse(await value('#mcp-inspector')).params.name;
      const prefix={Memory:'memory_',Datapacks:'datapack_',Conversations:'conversation_',Artifacts:'artifact_',Usage:'track_token_usage'};
      assert.ok(filter==='Search'?name.endsWith('_search'):name.startsWith(prefix[filter]));
    }
    await click('.wire-row[data-frame]:nth-child(3)');
    const req=JSON.parse(await value('#mcp-inspector'));
    assert.equal(req.jsonrpc,'2.0');assert.equal(req.method,'tools/call');
    await click('[data-payload=response]');
    assert.equal(JSON.parse(await value('#mcp-inspector')).id,req.id);
    await click('[data-filter=All]');
    await action('artifacts');
    await click('[data-artifact="0"]');
    assert.ok(JSON.parse(await value('#dialog-code')).checksum);
    await click('#dialog .icon-btn');
  });
  test(`${mode} analyzer shows lock modes, all four presets and copyable, escaped custom SQL`,async()=>{
    await view('sql');
    assert.match(await value('.lock-line'),/ACCESS EXCLUSIVE/);
    assert.match(await value('.patch pre'),/CREATE INDEX CONCURRENTLY/);
    assert.equal(await b.evaluate('document.querySelectorAll("[data-preset]").length'),4);
    await assertLayout(1440);
    await screenshot('03_ysql_explain_analyzer');
    await action('lock-guide');
    assert.match(await value('#dialog'),/SHARE UPDATE EXCLUSIVE/);
    assert.match(await value('#dialog'),/YSQL online/);
    await click('#dialog .icon-btn');
    for(const [idx,code] of [[1,'YB-STORAGE-READ-AMPLIFICATION'],[2,'YB-40001-RETRY'],[3,'YB-GEO-PLACEMENT']]) {
      await click(`[data-preset="${idx}"]`);
      assert.ok(await b.evaluate(`[...document.querySelectorAll(".hazards code")].some(c=>c.textContent==="${code}")`));
      await click('.finding-scroll summary');
      assert.ok(await b.evaluate('document.querySelector(".hazards details").open'));
    }
    await click('[data-clear=explain]');
    const write = async sql => {
      await b.evaluate(`(() => {const t=${el('#sql-input')}; t.value=${JSON.stringify(sql)}; t.dispatchEvent(new Event('input'));})()`);
    };
    await write('CREATE INDEX CONCURRENTLY idx_live ON "new_orders"(id);');
    await b.waitFor(`${el('.lock-line')}.innerText.includes("SHARE UPDATE EXCLUSIVE")`);
    await write('CREATE INDEX idx_live ON "new_orders"(id); /* <img id=unsafe src=x> */ DELETE FROM invoices;');
    await action('analyze');
    assert.equal(await b.evaluate('document.querySelector("#unsafe")===null'),true);
    assert.match(await value('.patch pre'),/CREATE INDEX CONCURRENTLY idx_live/);
    assert.match(await value('.hazards'),/DELETE/);
    // Exercise the copy path without overwriting the operator's clipboard.
    await b.evaluate('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text=>{window.__copy=text}}});true');
    await action('copy-patch');
    assert.equal(await b.evaluate('window.__copy'),await b.evaluate('document.querySelector(".patch pre").textContent'));
    await action('analysis-digest');
    assert.match(JSON.parse(await value('#dialog-code')).checksum,/^[a-f0-9]{64}$/);
    await click('#dialog .icon-btn');
    await click('[data-preset="0"]');
  });
  test(`${mode} review and replay produces all three complete pairs and aggregate evidence`,async()=>{
    await view('benchmark');
    await submit('run-all');
    await b.waitFor('document.querySelector("dialog").open');
    assert.equal(await b.evaluate('document.querySelectorAll(".review-item input:checked").length'),7);
    await click('#confirm-review');
    await complete();
    assert.match(await value('.summary'),/70\.0%/);
    assert.match(await value('.summary'),/17,020 tokens saved/);
    assert.equal(await b.evaluate('document.querySelectorAll(".bars .bar-value").length'),6);
    assert.match(await value('.digest code'),/^[a-f0-9]{64}$/);
    await action('verify');
    await b.waitFor(`${el('#verify-status')}.innerText.includes("verified")`);
    await assertLayout(1440);
    await screenshot('04_cold_warm_benchmark_audit');
    for (const [metric,expected] of [['Steps','6,2,5,2,5,2'],['Dead ends','2,0,1,0,1,0'],['Tokens','9,420,2,680,7,760,2,400,7,120,2,200']]) {
      await click(`[data-metric="${metric}"]`);
      assert.equal(await b.evaluate('[...document.querySelectorAll(".bars .bar-value")].map(n=>n.textContent).join(",")'),expected);
    }
  });
  test(`${mode} tamper blocks export and restored download independently verifies with Node crypto`,async()=>{
    await action('tamper');
    await action('verify');
    assert.match(await value('#verify-status'),/mismatch/);
    assert.equal(await b.evaluate('document.querySelector("[data-action=export]").disabled'),true);
    await action('packet');
    assert.equal(JSON.parse(await value('#dialog-code')).payload.aggregate.warmRecallTokens,7281);
    await click('#dialog .icon-btn');
    await action('tamper');await action('verify');
    await b.waitFor(`${el('#verify-status')}.innerText.includes("verified")`);
    await action('export');
    const file = join(downloads,'traceops-handoff.json');
    let raw;
    for(let i=0;i<100 && !raw;i++){
      try { raw=await readFile(file,'utf8'); } catch { await delay(50); }
    }
    assert.ok(raw,'exported JSON file');
    const packet=JSON.parse(raw);
    assert.ok(verifyPacket(packet));
    assert.equal(raw,canonicalJson(packet));
    assert.equal(packet.checksum,createHash('sha256').update(canonicalJson(packet.payload)).digest('hex'));
    assert.equal(packet.checksum,await value('.digest code'));
    assert.equal(packet.payload.aggregate.tokensSaved,17020);
    assert.ok(!raw.includes('new_orders'));
    await rm(file);
  });
  test(`${mode} print layout contains the checksummed three-pair postmortem`,async()=>{
    await b.send('Emulation.setEmulatedMedia',{media:'print'});
    try {
      assert.equal(await b.evaluate('getComputedStyle(document.querySelector("#workbench")).display'),'none');
      assert.equal(await b.evaluate('document.querySelectorAll("#print-report article").length'),3);
      assert.ok(await b.evaluate('document.querySelector("#print-report").offsetHeight>0'));
      assert.match(await value('#print-report'),/INC-401.*INC-402/);
      assert.match(await value('#print-report'),/SHA-256 integrity checksum/i);
    } finally {
      await b.send('Emulation.setEmulatedMedia',{media:'screen',features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    }
  });
  for(const [width,height] of [[1440,900],[1280,800],[390,844]]){
    for(const name of ['war','memory','sql','benchmark']) {
      test(`${mode} ${name} has no clipped controls or overlapping panels at ${width}×${height}`,async()=>{
        await b.viewport(width,height);
        await view(name);
        if (name==='war') {
          for(const key of ['B','C','A']) {
            await choose(key);
            assert.equal(await b.evaluate('document.querySelectorAll("#war .node").length'),key==='A'?5:4);
            await assertLayout(width);
          }
        } else await assertLayout(width);
      });
    }
  }
  test(`${mode} mobile controls can reset, review and replay on a 390px screen`,async()=>{
    await action('reset');await submit('confirm-reset');
    assert.match(await value('#verify-status'),/No incidents yet/);
    await view('memory');
    assert.equal(await b.evaluate('document.querySelectorAll("[data-memory]").length'),0);
    await view('war');await choose('B');await submit('cold');
    await approveAll();await submit('warm');
    assert.match(await value('#kpi-tokens'),/2,400/);
    await click('.switch');await complete();
    assert.match(await value('#kpi-tokens'),/3,940/);
    await view('benchmark');await action('verify');
    await b.waitFor(`${el('#verify-status')}.innerText.includes("verified")`);
    await assertLayout(390);
  });
  test(`${mode} has zero console errors, exceptions, failed HTTP responses or foreign origins`,async()=>{
    assert.deepEqual(b.errors,[]);
    assert.deepEqual(b.requests.filter(url=>url.startsWith('http') && !url.startsWith(origins[mode])),[]);
    if(mode==='static') assert.deepEqual(b.requests.filter(url=>url.includes('/api/')),[]);
  });
}
