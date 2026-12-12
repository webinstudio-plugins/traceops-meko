import test from 'node:test';
import assert from 'node:assert/strict';
import { MekoClient, OFFICIAL_MEKO_TOOLS } from '../src/meko-client.mjs';
import { TraceOpsOrchestrator } from '../src/orchestrator.mjs';
import { createHash } from 'node:crypto';

const make = () => new MekoClient({ mcpUrl: '', token: '', defaultDatapackId:'sandbox' });
const cid = 'conversation_id', dp = 'datapack_id', agent = 'agent_id';
const required = {
  datapack_create: ['name', cid], datapack_list: [cid], datapack_describe: [cid, dp],
  conversation_create: [agent,'title'], conversation_add_message: [cid,dp,agent,'input','output'],
  conversation_get: [cid,dp,agent,'include_messages'],
  memory_add: ['text',cid,dp,agent,'metadata'], memory_search: [cid,dp,agent,'query'],
  memory_promote: [cid,agent,dp,'memory_ids'], artifact_put: [cid,dp,'filename','content_type','content_base64'],
  artifact_get: [cid,dp,'content_hash'], knowledgebase_search: [cid,dp,'query'],
  context_search: [cid,dp,'query','force_source'], track_token_usage: [cid,dp,'name','model','input_tokens','output_tokens','total_tokens']
};
async function trace() {
  const engine = new TraceOpsOrchestrator({ mekoClient:make() });
  const c = await engine.runIncident('INC-201');
  await engine.promoteMemories(c.candidateMemoryIds,{ approvedBy:'reviewer' });
  await engine.runIncident('INC-202');
  return engine.getState().toolLog;
}
const log = await trace();
test('The reference replay exercises all fourteen named MCP tools',()=>{
  assert.deepEqual([...OFFICIAL_MEKO_TOOLS].sort(),Object.keys(required).sort());
  assert.equal(OFFICIAL_MEKO_TOOLS.length,14);
  assert.equal(new Set(log.map(f=>f.tool)).size,14);
  assert.equal(new Set(log.map(f=>f.id)).size,log.length);
});
for (const [tool,keys] of Object.entries(required)) {
  test(`${tool} wire arguments, JSON-RPC correlation and telemetry`, () => {
    const calls = log.filter(f=>f.tool===tool);
    assert.ok(calls.length);
    for (const f of calls) {
      const { requestPayload:req, responsePayload:res } = f;
      assert.deepEqual(req,{jsonrpc:'2.0',id:f.id,method:'tools/call',params:{name:tool,arguments:req.params.arguments}});
      assert.equal(res.id,req.id);
      assert.equal(res.jsonrpc,'2.0');
      assert.equal(res.result.content[0].text,res.result.structuredContent.result);
      assert.ok(JSON.parse(res.result.content[0].text));
      const args=req.params.arguments;
      for(const key of keys) assert.ok(Object.hasOwn(args,key),tool+' missing '+key);
      for(const extra of ['title_fake','approved_by','incident_id','scope','trace_type','step','candidate_for_promotion','memory_id','baseline_tokens','artifact_id']) {
        assert.ok(!Object.hasOwn(args,extra));
      }
      assert.equal(f.method,'tools/call');
      assert.ok(['shared','private'].includes(f.scope));
      assert.equal(f.mode,'mirror');
      assert.ok(Number.isFinite(f.latency_ms) && f.latency_ms>=0);
      assert.equal(f.tokens,args.total_tokens||0);
      assert.equal(f.error,null);
    }
  });
}
test('The same mirror script reproduces every request and response byte', async()=>{
  const bytes = rows => rows.map(e=>JSON.stringify([e.requestPayload,e.responsePayload]));
  assert.deepEqual(bytes(await trace()),bytes(log));
});
test('A historical memory_add frame remains private after promotion',()=>{
  const f = log.find(l=>l.tool==='memory_add');
  assert.equal(f.scope,'private');
  assert.equal(f.result.scope,'private');
  assert.equal(f.result.promotedBy,null);
  assert.equal(typeof f.requestPayload.params.arguments.metadata,'string');
  assert.equal(JSON.parse(f.requestPayload.params.arguments.metadata).incidentId,'INC-201');
});
test('Unrecognized tools cannot be sent',async()=>{
  const client=make();
  await assert.rejects(client.callTool('memory_revoke'),/Unknown/);
  assert.throws(()=>client.buildJsonRpcPayload('constructor'),/Unknown/);
  assert.equal(client.mirror.toolLog.length,0);
});
test('Users cannot bypass review by requesting a direct write to shared scope',async()=>{
  const c=make();
  await assert.rejects(c.callTool('memory_add',{text:'must stay private',scope:'shared'}),/private/);
  assert.equal(c.mirror.memories.length,0);
});
const opts = { datapack_id:'one', agent_id:'a', incident_id:'INC-1', conversation_id:'abc123' };
const secret = 'ultraviolet queue marker';
async function setup() {
  const c=make();
  const {result}=await c.callTool('memory_add',{...opts,text:secret});
  return [c,result.memoryId];
}
const cases = {
  'same owner, incident and thread': [{...opts,scope:'private'},true],
  'other agent': [{...opts,agent_id:'b'},false],
  'other incident': [{...opts,incident_id:'INC-2'},false],
  'other conversation': [{...opts,conversation_id:'other'},false],
  'other datapack': [{...opts,datapack_id:'two'},false],
  'missing incident': [{...opts,incident_id:undefined},false],
  'anonymous reader': [{...opts,agent_id:undefined},false],
  'shared-only query': [{...opts,scope:'shared'},false],
  'scope all without an owner': [{datapack_id:'one',scope:'all'},false]
};
for (const tool of ['memory_search','context_search']) {
  for(const [name,[filter,readable]] of Object.entries(cases)) {
    test(`${tool} restricts private scope · ${name}`,async()=>{
      const [c,id]=await setup();
      const frame=await c.callTool(tool,{...filter,query:'ultraviolet'});
      assert.equal(frame.result.memories.some(m=>m.memoryId===id),readable);
      assert.equal(JSON.stringify(frame.responsePayload).includes(secret),readable);
      assert.equal(frame.result.sharedRecallHit,false);
    });
  }
}
for(const tool of ['memory_search','context_search','knowledgebase_search']) {
  test(`${tool} learns only after approval and stops recalling after revocation`,async()=>{
    const [c,id]=await setup();
    const query=async (pack='one')=>(await c.callTool(tool,{...opts,query:'ultraviolet',agent_id:'a2',incident_id:'INC-2',scope:'shared',datapack_id:pack})).result;
    assert.equal((await query()).sharedRecallHit,false);
    const ack=await c.callTool('memory_promote',{...opts,memory_id:id,approved_by:'shift lead'});
    assert.deepEqual(ack.requestPayload.params.arguments.memory_ids,[id]);
    assert.equal(ack.scope,'shared');
    assert.equal((await query()).memories[0].memoryId,id);
    assert.equal((await query('two')).sharedRecallHit,false);
    c.revokeMemory(id,{datapackId:'one',approvedBy:'shift lead'});
    assert.equal((await query()).memories.length,0);
    assert.throws(()=>c.restoreRecall(id,{datapackId:'one',approvedBy:'shift lead'}),/memory_promote/);
  });
}
test('Cross-datapack promotion cannot change a memory',async()=>{
  const [c,id]=await setup();
  await assert.rejects(c.callTool('memory_promote',{...opts,datapack_id:'other',memory_id:id,approved_by:'ops'}),/datapack/);
  assert.equal(c.mirror.memories[0].scope,'private');
});
test('An empty approval is refused even with a valid ID',async()=>{
  const [c,id]=await setup();
  await assert.rejects(c.callTool('memory_promote',{...opts,memory_id:id,approved_by:' '}),/reviewer/);
});
test('Responses and input metadata are not mutable references into the datastore',async()=>{
  const c=make();
  const tags=['queue'];
  const f=await c.callTool('memory_add',{...opts,content:secret,tags});
  tags.push('more'); f.result.scope='shared'; f.result.tags.push('extra');
  assert.deepEqual(c.mirror.memories[0].tags,['queue']);
  assert.equal(c.mirror.toolLog[0].result.scope,'private');
});
test('Conversation session IDs reconnect without duplicating messages with the same seed',async()=>{
  const c=make();
  const args={agent_id:'triage',session_id:'stable'};
  const first=(await c.callTool('conversation_create',args)).result;
  const second=(await c.callTool('conversation_create',args)).result;
  assert.equal(first.conversationId,second.conversationId);
  const turn={agent_id:'triage',conversation_id:first.conversationId,content:'one',seed:'same'};
  for(let n=0;n<2;n++) await c.callTool('conversation_add_message',turn);
  assert.equal((await c.callTool('conversation_get',turn)).result.message_count,1);
  assert.deepEqual(first.messages,[]);
});
for(const tool of ['conversation_get','conversation_add_message']) {
  test(`${tool} rejects a mismatched owner or datapack`,async()=>{
    const c=make(),conv=(await c.callTool('conversation_create',{agent_id:'owner'})).result;
    const a={conversation_id:conv.conversationId,content:'wrong target'};
    await assert.rejects(c.callTool(tool,{...a,agent_id:'other'}),/not found/);
    await assert.rejects(c.callTool(tool,{...a,agent_id:'owner',datapack_id:'elsewhere'}),/not found/);
    assert.equal(c.mirror.toolLog.at(-1).error,'Conversation not found for this agent');
  });
}
test('Artifacts are content-addressed, deduplicated and scoped by datapack',async()=>{
  const c=make(), content='복구 · café 🚦';
  const args={name:'report.txt',content};
  const first=(await c.callTool('artifact_put',args)).result;
  await c.callTool('artifact_put',{...args,name:'renamed.txt'});
  assert.equal(c.mirror.artifacts.size,1);
  assert.equal(first.sizeBytes,Buffer.byteLength(content));
  assert.equal(first.artifactId,createHash('sha256').update(content).digest('hex'));
  const get={content_hash:first.artifactId};
  assert.equal((await c.callTool('artifact_get',get)).result.content,content);
  await assert.rejects(c.callTool('artifact_get',{...get,datapack_id:'other'}),/not found/);
});
test('Unknown artifacts fail explicitly and leave an inspectable error frame',async()=>{
  const c=make();
  await assert.rejects(c.callTool('artifact_get',{content_hash:'none'}),/not found/);
  assert.equal(c.mirror.toolLog.at(-1).responsePayload.id,c.mirror.toolLog.at(-1).id);
});
for(const [name,bad] of Object.entries({negative:{input_tokens:-1},float:{output_tokens:0.5},overflow:{input_tokens:2**54},
  mismatch:{total_tokens:1},nonNumeric:{output_tokens:'4'},infinite:{input_tokens:Infinity}})) {
  test(`track_token_usage rejects ${name} without changing the ledger`,async()=>{
    const c=make();
    await assert.rejects(c.callTool('track_token_usage',bad),/Token/);
    assert.deepEqual(c.mirror.tokenUsage,[]);
  });
}
