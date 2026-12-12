import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from '../server.mjs';
import { TraceOpsOrchestrator } from '../src/orchestrator.mjs';
import { verifyPacket } from '../src/integrity.mjs';

async function start(t, options={}) {
  const orchestrator = new TraceOpsOrchestrator({mcpUrl:'', token:'',defaultDatapackId:'api-test'});
  const server=createServer({orchestrator,...options});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const url=`http://127.0.0.1:${server.address().port}`;
  const request=(path,init={})=>fetch(url+path,init);
  const post=(path,body={},headers={})=>request('/api/'+path,{method:'POST',body:JSON.stringify(body),
    headers:{'Content-Type':'application/json',...headers}});
  const json=async (path,body)=>{
    const response=body===undefined?await request('/api/'+path):await post(path,body);
    assert.equal(response.status,200, path);
    assert.equal(response.headers.get('cache-control'),'no-store');
    return response.json();
  };
  return {request,post,json};
}
test('Health and state report the actual runtime and common datapack',async t=>{
  const {json}=await start(t);
  const h=await json('health');
  assert.deepEqual(h,{ok:true,service:'traceops-meko',version:'2.0.0',mode:'mirror',
    modeLabel:'Deterministic Local Meko Protocol Mirror',initialized:true,datapackId:'api-test'});
  const s=await json('state');
  assert.equal(s.datapackId,h.datapackId);
  assert.equal(s.memories.length,0);
  assert.ok(s.toolLog.length>0);
});
test('Merely loading live API state does not trigger remote writes or expose credentials',async t=>{
  const token=crypto.randomUUID();
  const orchestrator=new TraceOpsOrchestrator({mcpUrl:'http://127.0.0.1:1/mcp',token});
  const {json}=await start(t,{orchestrator});
  const h=await json('health');
  assert.equal(h.mode,'remote');
  assert.equal(h.initialized,false);
  const state=await json('state');
  assert.ok(!JSON.stringify(state).includes(token));
  assert.equal(state.toolLog.length,0);
  const custom=await json('analyze-sql',{sql:'DELETE FROM t;'});
  assert.equal(custom.patchArtifactId,null);
  assert.equal(custom.state.toolLog.length,0);
});
test('API supports v1 single memory review and true partial recall',async t=>{
  const {json}=await start(t);
  const {run:c}=await json('run-incident',{});
  const {promotion}=await json('promote',{memoryId:c.candidateMemoryId,approvedBy:'local'});
  assert.equal(promotion.newScope,'shared');
  const {run:w}=await json('run-incident',{incidentId:'INC-202'});
  assert.equal(w.totalTokens,5940);
  assert.equal(w.mode,'partial-recall');
});
test('API supports reviewed batches, revocation and reset',async t=>{
  const {json}=await start(t);
  const {run:c}=await json('run-incident',{incidentId:'INC-301'});
  const r=await json('promote',{memoryIds:c.candidateMemoryIds,approvedBy:'operator'});
  assert.equal(r.promotions.length,2);
  const {run:w}=await json('run-incident',{incidentId:'INC-302'});
  assert.equal(w.totalTokens,2400);
  const {aggregate}=await json('benchmark');
  assert.equal(aggregate.completed,1);
  const {revocation,state}=await json('revoke',{memoryId:c.candidateMemoryIds[0],approvedBy:'operator'});
  assert.equal(revocation.newScope,'private');
  assert.equal(state.aggregate.completed,0);
  const reset=await json('reset',{});
  assert.equal(reset.state.memories.length,0);
});
test('API pruning control does not alter the promotion ledger',async t=>{
  const {json}=await start(t);
  const {run}=await json('run-incident',{incidentId:'INC-401'});
  await json('promote',{memoryIds:run.candidateMemoryIds,approvedBy:'test'});
  const off=await json('run-incident',{incidentId:'INC-402',pruneRejected:false});
  const on=await json('run-incident',{incidentId:'INC-402',pruneRejected:true});
  assert.equal(off.run.deadEndsCount,1);
  assert.equal(on.run.deadEndsCount,0);
  assert.deepEqual(off.state.reviews,on.state.reviews);
});
test('API custom analysis returns a patch, digest and retrieved context list',async t=>{
  const {json}=await start(t);
  const out=await json('analyze-sql',{sql:'CREATE INDEX ix ON ledger (k);',explain:'Storage Read Requests: 1200'});
  assert.equal(out.analysis.findingsCount,2);
  assert.match(out.analysis.checksum,/^[0-9a-f]{64}$/);
  assert.match(out.analysis.safeSqlPatch,/CONCURRENTLY/);
  assert.ok(Array.isArray(out.recalledContext));
  assert.ok(out.state.artifacts.some(a=>a.artifactId===out.patchArtifactId));
});
test('API exports the sealed packet and rejects an altered nested value',async t=>{
  const {json}=await start(t);
  await json('run-incident',{});
  const packet=await json('export');
  assert.ok(verifyPacket(packet));
  assert.deepEqual(await json('verify',packet),{valid:true});
  packet.payload.pairs[0].cold.totalTokens--;
  assert.deepEqual(await json('verify',{packet}),{valid:false});
});
test('Streaming incident path exposes each tool call and each agent stage in order',async t=>{
  const {post}=await start(t);
  const r=await post('run-incident',{incidentId:'INC-201'},{Accept:'application/x-ndjson'});
  assert.equal(r.status,200);
  const events=(await r.text()).trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).type,'complete');
  assert.deepEqual(events.filter(e=>e.type==='stage').map(e=>e.index),[0,1,2]);
  assert.deepEqual(events.filter(e=>e.type==='frame').map(e=>e.frame),events.at(-1).state.toolLog);
});
test('Streamed errors are reported in-band',async t=>{
  const {post}=await start(t);
  const r=await post('run-incident',{incidentId:'bad'},{Accept:'application/x-ndjson'});
  assert.equal(JSON.parse(await r.text()).type,'error');
});
for(const [path,value,status] of [
  ['run-incident',{incidentId:'INC-999'},400],['run-incident',{autoPromote:true},400],
  ['run-incident',{pruneRejected:'false'},400],['run-incident',{incidentId:201},400],
  ['promote',{},400],['promote',{memoryId:'none',approvedBy:'operator'},404],['promote',{memoryIds:[]},400],
  ['revoke',{},400],['analyze-sql',{sql:42},400],['analyze-sql',{share:1},400],['analyze-sql',{title:'x'.repeat(161)},400],
  ['reset',null,400],['reset',[],400]
]) test(`POST /api/${path} validates ${JSON.stringify(value).slice(0,60)}`,async t=>{
  const {post}=await start(t);
  const r=await post(path,value);
  assert.equal(r.status,status);assert.ok((await r.json()).error);
});
test('JSON content type, parse errors and payload size are enforced',async t=>{
  const {request,post}=await start(t);
  const r=await request('/api/reset',{method:'POST',body:'{','headers':{'Content-Type':'application/json'}});
  assert.equal(r.status,400);
  assert.equal((await post('reset',{}, {'Content-Type':'text/plain'})).status,415);
  assert.equal((await post('analyze-sql',{sql:'x'.repeat(262145)})).status,413);
});
test('Cross-origin replay requests cannot mutate state',async t=>{
  const {json,post}=await start(t);
  assert.equal((await post('run-incident',{}, {Origin:'https://unrelated.invalid'})).status,403);
  assert.deepEqual((await json('state')).incidentRuns,{});
});
test('Unknown routes and wrong methods return intentional JSON errors',async t=>{
  const {request,post}=await start(t);
  assert.equal((await request('/api/nothing')).status,404);
  assert.equal((await request('/api/reset')).status,405);
  assert.equal((await post('state')).status,405);
  assert.equal((await request('/api/health',{method:'DELETE'})).status,405);
});
test('Only the server entry document opts in to the local API',async t=>{
  const a=await start(t), b=await start(t,{staticOnly:true});
  const page=await a.request('/?x=123');
  assert.match(await page.text(),/data-runtime="server"/);
  assert.equal(page.headers.get('x-content-type-options'),'nosniff');
  assert.match(await (await b.request('/')).text(),/data-runtime="standalone"/);
  assert.equal((await b.request('/api/health')).status,404);
});
for (const [file,mime] of [['app.js','text/javascript'],['lib/engine.mjs','text/javascript'],['lib/pg-analyzer.mjs','text/javascript'],
  ['styles.css','text/css'],['mark.svg','image/svg+xml'],['fonts/Geist.woff2','font/woff2']]) {
  test(`Local static bytes and MIME match ${file}`,async t=>{
    const {request}=await start(t);
    const r=await request('/'+file+'?v=2');
    assert.equal(r.status,200);
    assert.equal(r.headers.get('content-type').split(';')[0],mime);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()),await readFile('docs/'+file));
  });
}
test('HEAD is bodyless and repository-only files are not served',async t=>{
  const {request}=await start(t);
  const r=await request('/',{method:'HEAD'});
  assert.equal(r.status,200);assert.equal(await r.text(),'');
  for(const file of ['/.env','/.env.example','/package.json','/server.mjs','/src/orchestrator.mjs','/README.md','/lib/']) {
    assert.equal((await request(file)).status,404);
  }
});
