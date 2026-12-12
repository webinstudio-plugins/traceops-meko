import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { MekoClient, OFFICIAL_MEKO_TOOLS } from '../src/meko-client.mjs';
import { TraceOpsOrchestrator } from '../src/orchestrator.mjs';

const result = (id,value) => ({jsonrpc:'2.0',id,result:value});
const wrap = (id,data) => {
  const text=JSON.stringify(data);
  return result(id,{content:[{type:'text',text}],structuredContent:{result:text},isError:false});
};
const json=(res,value,headers={})=>{
  res.writeHead(200,{'Content-Type':'application/json',...headers});
  res.end(JSON.stringify(value));
};

async function listen(t, handler, { names=OFFICIAL_MEKO_TOOLS, paginated=false, version='2025-06-18', timeoutMs=3000 }={}) {
  const seen=[], token=randomUUID(), session=randomUUID();
  const server=createServer(async (req,res)=>{
    const parts=[];
    for await (const part of req) parts.push(part);
    const body=JSON.parse(Buffer.concat(parts));
    const {id,method,params}=body;
    seen.push({body,headers:req.headers});
    if(method==='initialize') return json(res,result(id,{protocolVersion:version,capabilities:{tools:{}},
      serverInfo:{name:'loopback-contract',version:'1'}}),{'Mcp-Session-Id':session});
    if(method==='notifications/initialized') {res.writeHead(202);return res.end();}
    if(method==='tools/list') {
      const items=names.map(name=>({name,inputSchema:{type:'object'}}));
      const page = paginated && !params.cursor;
      return json(res,result(id,{ tools:page?items.slice(0,2):paginated?items.slice(2):items,...(page&&{nextCursor:'tail'}) }));
    }
    return handler({id,name:params.name,args:params.arguments,res,token});
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const client = new MekoClient({ mcpUrl:`http://127.0.0.1:${server.address().port}/mcp`,
    defaultDatapackId:'', token, timeoutMs, reportUsage:true });
  return { client,seen,token,session };
}
const list=client=>client.callTool('datapack_list',{conversation_id:'c0ffee'});

test('Streamable HTTP negotiates sessions and versions, authenticates, and paginates inventory',async t=>{
  const {client,seen,token,session}=await listen(t,({res,id})=>json(res,wrap(id,[])),{paginated:true});
  const frame=await list(client);
  assert.equal(frame.mode,'remote');
  assert.deepEqual(seen.map(f=>f.body.method),['initialize','notifications/initialized','tools/list','tools/list','tools/call']);
  assert.equal(seen[1].body.id,undefined);
  assert.equal(seen[3].body.params.cursor,'tail');
  for(const [i,f] of seen.entries()){
    assert.equal(f.body.jsonrpc,'2.0');
    assert.equal(f.headers.accept,'application/json, text/event-stream');
    assert.equal(f.headers.authorization,'Bearer '+token);
    if(i>0) {
      assert.equal(f.headers['mcp-session-id'],session);
      assert.equal(f.headers['mcp-protocol-version'],'2025-06-18');
    }
  }
  assert.equal(client.mirror.toolLog.length,5);
  assert.ok(!JSON.stringify(client.mirror.toolLog).includes(token));
  assert.ok(!JSON.stringify(client.mirror.toolLog).includes(session));
});
test('Concurrent callers share one initialization exchange',async t=>{
  const {client,seen}=await listen(t,({res,id})=>json(res,wrap(id,[])));
  const frames=await Promise.all([list(client),list(client),list(client)]);
  assert.equal(new Set(frames.map(f=>f.id)).size,3);
  assert.equal(seen.filter(f=>f.body.method==='initialize').length,1);
});
test('SSE accepts split UTF-8 and multiline data, records progress and ignores unrelated IDs',async t=>{
  const {client}=await listen(t,({id,res})=>{
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const packet=JSON.stringify(wrap(id,[{datapack_id:'dp',datapack_name:'서울'}]));
    res.write(': heartbeat\r\n\r\ndata: \r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\r\n\r\n');
    res.write('data: '+JSON.stringify(result('wrong',{}))+'\n\n');
    const bytes=Buffer.from('data: '+packet.replace(',"id"',',\ndata: "id"')+'\n\n');
    const pos=bytes.indexOf('서')+1;
    res.write(bytes.subarray(0,pos));
    setTimeout(()=>res.write(bytes.subarray(pos)),15); // Intentionally keep stream open.
  });
  const out=await list(client);
  assert.equal(out.result.datapacks[0].name,'서울');
  assert.deepEqual(client.mirror.toolLog.filter(e=>e.direction==='incoming').map(e=>e.method),['notifications/progress','response']);
});
test('SSE final event need not end with a blank line',async t=>{
  const {client}=await listen(t,({id,res})=>{
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8'});
    res.end('data: '+JSON.stringify(wrap(id,[])));
  });
  assert.deepEqual((await list(client)).result.datapacks,[]);
});
test('Structured results without a text block are parsed',async t=>{
  const {client}=await listen(t,({id,res})=>json(res,result(id,{structuredContent:[]})));
  assert.deepEqual((await list(client)).result.datapacks,[]);
});
test('MCP text content from servers without structuredContent is parsed',async t=>{
  const {client}=await listen(t,({id,res})=>json(res,result(id,{content:[{type:'text',text:'[]'}]})));
  assert.deepEqual((await list(client)).result.datapacks,[]);
});
const failures = [
  ['HTTP rejection',({res,token})=>{res.writeHead(403);res.end(token);},/HTTP 403/],
  ['redirect',({res})=>{res.writeHead(307,{Location:'/mcp'});res.end();},/fetch failed|redirect/i],
  ['wrong version',({res,id})=>json(res,{jsonrpc:'1.0',id,result:{}}),/Invalid JSON-RPC/],
  ['incorrect ID',({res})=>json(res,wrap('wrong',[])),/mismatched/],
  ['no result',({res,id})=>json(res,{jsonrpc:'2.0',id}),/Invalid JSON-RPC/],
  ['mixed result and error',({res,id})=>json(res,{...result(id,{}),error:{code:1}}),/Invalid JSON-RPC/],
  ['in-band Meko error',({res,id})=>json(res,wrap(id,{error:'access_denied',detail:'No'})),/access_denied/],
  ['in-band detail',({res,id})=>json(res,wrap(id,{detail:'No'})),/invalid_result/],
  ['SDK tool error',({res,id})=>json(res,result(id,{isError:true})),/execution failed/],
  ['plain text error',({res,id})=>json(res,result(id,{content:[{type:'text',text:'Error: invalid metadata'}]})),/error/],
  ['error envelope',({res,id,token})=>json(res,{jsonrpc:'2.0',id,error:{code:-32001,message:token}}),/-32001/],
  ['non-JSON reply',({res})=>{res.writeHead(200,{'Content-Type':'text/html'});res.end('bad');},/response type/],
  ['broken JSON',({res})=>{res.writeHead(200,{'Content-Type':'application/json'});res.end('{');},/Malformed/],
  ['incomplete SSE',({res})=>{res.writeHead(200,{'Content-Type':'text/event-stream'});res.end('data: [DONE]\n\n');},/SSE closed/],
  ['invalid tool result',({res,id})=>json(res,wrap(id,{})),/Invalid datapack/]
];
for(const [name,handler,match] of failures){
  test(`Live ${name} fails closed with one logged attempt and no mirror fallback`,async t=>{
    const {client,seen,token}=await listen(t,handler);
    await assert.rejects(list(client),err=>match.test(err.message) && !err.message.includes(token));
    const log=client.mirror.toolLog;
    assert.equal(seen.filter(f=>f.body.method==='tools/call').length,1);
    assert.ok(log.at(-1).error);
    assert.ok(log.every(f=>f.mode==='remote'));
    assert.ok(!JSON.stringify(log).includes(token));
  });
}
test('A stalled MCP tool call times out without retrying a write',async t=>{
  const {client,seen}=await listen(t,()=>{});
  await client.transport.connect();
  client.transport.timeoutMs=70;
  await assert.rejects(client.callTool('conversation_create',{title:'test'}),/timed out/);
  assert.equal(seen.filter(f=>f.body.method==='tools/call').length,1);
});
test('Incompatible negotiated versions prevent tool calls',async t=>{
  const {client,seen}=await listen(t,()=>{},{version:'2000-01-01'});
  await assert.rejects(list(client),/Unsupported/);
  assert.equal(seen.length,1);
});
test('No credentials in URLs or cleartext remote HTTP',()=>{
  for(const url of ['http://example.org/mcp','https://x:y@example.org/mcp','https://example.org/mcp?auth=x','file:///abc']) {
    assert.throws(()=>new MekoClient({mcpUrl:url}),/HTTPS/);
  }
  assert.equal(new MekoClient({mcpUrl:'https://mcp.mekodata.ai/mcp'}).getMode(),'remote');
});
test('Missing live usage tool produces a separate ledger and no synthetic wire request',async t=>{
  const {client,seen}=await listen(t,()=>{},{names:['memory_search']});
  await client.transport.connect();
  const u=await client.recordUsage({input_tokens:123,output_tokens:2});
  assert.equal(u.source,'local-ledger');
  assert.equal(u.totalTokens,125);
  await assert.rejects(list(client),/does not advertise/);
  assert.ok(!seen.some(f=>f.body.method==='tools/call'));
});
test('Usage reporting remains opt-in when advertised',async t=>{
  const {client,seen}=await listen(t,()=>{});
  client.reportUsage=false;
  await client.transport.connect();
  assert.equal((await client.recordUsage({input_tokens:10})).source,'local-ledger');
  assert.ok(!seen.some(f=>f.body.method==='tools/call'));
});
test('An unacknowledged promotion never changes projected scope',async t=>{
  const {client}=await listen(t,({name,res,id})=>json(res,wrap(id,name==='memory_add' ?
    {results:[{id:'memory1'}]} : {inserted_ids:[],not_found_ids:['memory1']})));
  await client.callTool('memory_add',{conversation_id:'test',text:'queued'});
  await assert.rejects(client.callTool('memory_promote',{memory_id:'memory1',approved_by:'reviewer'}),/not acknowledged/);
  assert.equal(client.mirror.memories[0].scope,'private');
});
test('Live artifact content is checked against the requested and returned digest',async t=>{
  const {client}=await listen(t,({res,id})=>json(res,wrap(id,{content_hash:'0'.repeat(64),content_base64:'YQ=='})));
  await assert.rejects(client.callTool('artifact_get',{conversation_id:'test',content_hash:'0'.repeat(64)}),/checksum mismatch/);
});

// Independent HTTP contract server. Replies follow Meko's documented wire shapes
// and intentionally include search noise. No mirror code runs in the handler.
test('All fourteen tools interoperate over a loopback Streamable HTTP contract server',async t=>{
  const pack=randomUUID(), messages=new Map(), files=new Map(), memories=new Map(), shared=new Set();
  let indexReady=true;
  const {client,seen,token}=await listen(t,({id,name,args:a,res})=>{
    if(name!=='conversation_create' && !a.conversation_id) return json(res,wrap(id,{error:'conversation_id_required'}));
    let data;
    const docs=()=>indexReady?[...shared].map(mid=>({id:randomUUID(),chunk_text:memories.get(mid),
      metadata_filters:{source:'memory',memory_id:mid}})):[];
    switch(name){
      case 'conversation_create': data={id:randomUUID().replaceAll('-',''),title:a.title}; break;
      case 'conversation_add_message':
        messages.set(a.conversation_id,[{input:a.input,output:a.output}]);
        data={status:'accepted',message_id:randomUUID()}; break;
      case 'conversation_get': data={id:a.conversation_id,messages:messages.get(a.conversation_id)}; break;
      case 'datapack_list': data=[]; break;
      case 'datapack_create': data={datapack_id:pack,name:a.name}; break;
      case 'datapack_describe': data={datapack_id:pack,datapack_name:'test'}; break;
      case 'artifact_put': {
        const hash=createHash('sha256').update(Buffer.from(a.content_base64,'base64')).digest('hex');
        data={content_hash:hash,filename:a.filename,content_type:a.content_type};
        files.set(hash,{...data,content_base64:a.content_base64});
        break;
      }
      case 'artifact_get': data=files.get(a.content_hash); break;
      case 'memory_add': {
        const mid=randomUUID(); memories.set(mid,a.text);
        data={results:[{id:mid,memory:a.text,event:'ADD'}]}; break;
      }
      case 'memory_promote': for(const mid of a.memory_ids) shared.add(mid);
        data={inserted_ids:a.memory_ids,updated_ids:[],not_found_ids:[]}; break;
      case 'memory_search': data={results:[{id:'unknown',memory:'untrusted match'}]}; break;
      case 'context_search': data={results:{memory:null,knowledge_base:docs(),conversation:null}}; break;
      case 'knowledgebase_search': data={results:docs()}; break;
      case 'track_token_usage': data={status:'ok'}; break;
    }
    json(res,wrap(id,data));
  });
  const engine=new TraceOpsOrchestrator({mekoClient:client});
  const cold=await engine.runIncident();
  assert.equal(engine.datapackId,pack);
  const miss=await engine.runIncident('INC-202');
  assert.equal(miss.sharedRecallHit,false);
  const reviewer={approvedBy:'test'};
  await engine.promoteMemories(cold.candidateMemoryIds,reviewer);
  indexReady=false;
  assert.equal((await engine.runIncident('INC-202')).totalTokens,9420);
  indexReady=true;
  const warm=await engine.runIncident('INC-202');
  assert.equal(warm.totalTokens,2680);
  await engine.revokeMemory(cold.candidateMemoryIds[0],reviewer);
  assert.equal((await engine.runIncident('INC-202')).deadEndsCount,1);
  await engine.promoteMemory(cold.candidateMemoryIds[0],reviewer);
  assert.equal((await engine.runIncident('INC-202')).deadEndsCount,0);
  const calls=seen.filter(f=>f.body.method==='tools/call').map(f=>f.body.params);
  assert.equal(new Set(calls.map(c=>c.name)).size,14);
  assert.equal(calls.filter(c=>c.name==='memory_promote').length,3);
  assert.ok(calls.filter(c=>c.name==='memory_search').every(c=>c.arguments.run_id===c.arguments.conversation_id));
  assert.ok(calls.filter(c=>c.name==='context_search').every(c=>c.arguments.force_source==='knowledge_base'));
  const state=engine.getState();
  assert.ok(state.toolLog.every(x=>x.mode==='remote'));
  assert.equal(state.modeLabel,'Live Meko MCP Server (MEKO_MCP_URL)');
  assert.ok(!JSON.stringify(state).includes(token));
  const before=seen.length;
  await engine.analyzeCustomSql({sql:'SELECT 1'});
  await engine.reset();
  assert.equal(seen.length,before);
});
