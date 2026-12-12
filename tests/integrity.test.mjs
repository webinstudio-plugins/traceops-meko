import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { canonicalJson, sha256, makePacket, verifyPacket } from '../src/integrity.mjs';
import { TraceOpsOrchestrator } from '../src/orchestrator.mjs';

const native = bytes => createHash('sha256').update(bytes).digest('hex');
for(const text of ['', 'abc', 'a'.repeat(55), 'b'.repeat(56), 'x'.repeat(63), 't'.repeat(64),'t'.repeat(65),'a'.repeat(1000000),'복구 🚦 café é']) {
  test(`Portable SHA-256 matches node:crypto for ${Buffer.byteLength(text)} bytes`,async()=>{
    assert.equal(sha256(text), native(text));
    const bytes=new TextEncoder().encode(text);
    assert.equal(sha256(bytes),Buffer.from(await crypto.subtle.digest('SHA-256',bytes)).toString('hex'));
  });
}
test('Canonical JSON sorts nested object keys while preserving array order and Unicode',()=>{
  const left = {z:[2,1], b:{y:3,x:'가'}, a:null};
  const right = {a:null,b:{x:'가',y:3},z:[2,1]};
  assert.equal(canonicalJson(left),'{"a":null,"b":{"x":"가","y":3},"z":[2,1]}');
  assert.equal(canonicalJson(left),canonicalJson(right));
  assert.notEqual(canonicalJson(left),canonicalJson({...left,z:[1,2]}));
});
test('Strings are escaped according to JSON, including control characters',()=>{
  const v = ['line\nbreak',-0, 1e-7, true, null,'\\',"\""];
  assert.equal(canonicalJson(v),JSON.stringify(v));
});
for(const bad of [undefined,NaN,Infinity,1n,new Date(),[1,undefined],{x:undefined}]) {
  test(`Reject non-JSON value of type ${Object.prototype.toString.call(bad)} · ${String(bad)}`,()=>{
    assert.throws(()=>canonicalJson(bad),TypeError);
  });
}
test('Reject circular JSON without failing verification on invalid input',()=>{
  const cyclic={};cyclic.value=cyclic;
  assert.throws(()=>canonicalJson(cyclic),TypeError);
  assert.equal(verifyPacket(cyclic),false);
});
const engine = new TraceOpsOrchestrator({mcpUrl:'',token:'',defaultDatapackId:'audit'});
const cold = await engine.runIncident('INC-201');
const privatePacket=engine.exportPacket();
await engine.promoteMemory(cold.candidateMemoryId,{approvedBy:'test-reviewer'});
await engine.runIncident('INC-202');
const packet=engine.exportPacket();
test('Handoff excludes unreviewed text, full SQL and timing metadata',()=>{
  const serialized=canonicalJson(privatePacket);
  for(const m of engine.getState().memories) {
    assert.ok(!serialized.includes(m.content));
    if (m.scope==='private') assert.ok(!canonicalJson(packet).includes(m.title));
  }
  assert.doesNotMatch(serialized,/latency_ms|requestPayload|responsePayload|timestamp|SELECT /);
  assert.equal(packet.payload.pairs[0].approvedTraces.length,1);
});
test('Custom SQL cannot alter a benchmark packet or be exported by mistake',async()=>{
  await engine.analyzeCustomSql({sql:'CREATE INDEX private_query ON private_table(key);'});
  assert.deepEqual(engine.exportPacket(),packet);
});
test('Full packet survives canonical export and reparse with a native digest',()=>{
  const exported=JSON.parse(canonicalJson(packet));
  assert.equal(verifyPacket(exported),true);
  assert.equal(exported.checksum,native(canonicalJson(exported.payload)));
});
for(const [change,mutate] of Object.entries({
  'warm token count':p=>p.payload.pairs[0].warm.totalTokens++,
  'decision text':p=>p.payload.pairs[0].approvedTraces[0].text='changed',
  'reviewer':p=>p.payload.pairs[0].approvedTraces[0].reviewer='changed',
  'recalled ID':p=>p.payload.pairs[0].warm.recalledMemoryIds[0]='other',
  'usage event':p=>p.payload.pairs[0].cold.usage[0].inputTokens++,
  'aggregate':p=>p.payload.aggregate.stepsAfter--,
  'unknown envelope field':p=>p.other=true,
  'expected checksum':p=>p.checksum='f'.repeat(64),
  'deleted payload':p=>delete p.payload
})) test(`Reject tampered ${change}`,()=>{
  const copy=structuredClone(packet);
  mutate(copy);
  assert.equal(verifyPacket(copy),false);
  assert.equal(verifyPacket(packet),true);
});
test('Creating a packet snapshots its payload',()=>{
  const content={format:'traceops/handoff-v2',v:1};
  const snap=makePacket(content);
  content.v=3;
  assert.equal(snap.payload.v,1);
  assert.equal(verifyPacket(snap),true);
});
test('CLI always replays in an isolated mirror with explicit fixture approval',()=>{
  const cmd=spawnSync(process.execPath,['scripts/benchmark.mjs','--approve-fixtures','--json'],
    {encoding:'utf8',env:{...process.env,MEKO_MCP_URL:'http://127.0.0.1:1/mcp',CUDA_VISIBLE_DEVICES:''}});
  assert.equal(cmd.status,0,cmd.stderr);
  const docket=JSON.parse(cmd.stdout);
  assert.equal(verifyPacket(docket),true);
  assert.equal(docket.payload.aggregate.tokensSaved,17020);
  assert.equal(docket.payload.pairs.length,3);
});
