import { createServer as httpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TraceOpsOrchestrator } from './src/orchestrator.mjs';
import { verifyPacket } from './src/integrity.mjs';

const root = fileURLToPath(new URL('./docs/', import.meta.url));
const mime = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
  json: 'application/json', svg: 'image/svg+xml', png: 'image/png', woff2: 'font/woff2' };
const routes = new Map(['health','state','export','benchmark','run-incident','promote','revoke','reset','analyze-sql','verify']
  .map((name,i) => ['/api/' + name, i < 4 ? 'GET' : 'POST']));
const fail = (status, message) => { throw Object.assign(Error(message), { status }); };

function json(res, code, value) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function body(req) {
  const pieces = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 262144) fail(413, 'Maximum request size is 256 KiB');
    pieces.push(chunk);
  }
  if (!size) return {};
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(415, 'Use application/json');
  let value;
  try { value = JSON.parse(Buffer.concat(pieces).toString()); } catch { fail(400, 'Malformed JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Expected a JSON object');
  if (Object.hasOwn(value,'explain') && typeof value.explain !== 'string' &&
      (!value.explain || typeof value.explain !== 'object')) fail(400, 'explain must be text or a JSON plan');
  for (const name of ['sql','title','incidentId','approvedBy','note','memoryId']) {
    if (Object.hasOwn(value, name) && typeof value[name] !== 'string') fail(400, `${name} must be text`);
  }
  for (const name of ['autoPromote','pruneRejected','share']) {
    if (Object.hasOwn(value, name) && typeof value[name] !== 'boolean') fail(400, `${name} must be boolean`);
  }
  if (value.approvedBy?.length > 128 || value.note?.length > 1024 || value.title?.length > 160) fail(400, 'Field too long');
  return value;
}

async function serveStatic(urlPath, req, res, staticOnly) {
  if (!['GET','HEAD'].includes(req.method)) fail(405, 'Method not allowed');
  const file = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  if (!/^(?:[\w-]+\/)*[\w-]+\.[\w]+$/.test(file)) fail(404, 'Not found');
  const ext = path.extname(file).slice(1);
  if (!Object.hasOwn(mime, ext)) fail(404, 'Not found');
  let bytes;
  try { bytes = await readFile(path.join(root, file)); } catch { fail(404, 'Not found'); }
  if (file === 'index.html' && !staticOnly) {
    bytes = Buffer.from(bytes.toString().replace('data-runtime="standalone"', 'data-runtime="server"'));
  }
  res.writeHead(200, { 'Content-Type': mime[ext] + (['woff2','png'].includes(ext) ? '' : '; charset=utf-8'),
    'Content-Length': bytes.length, 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

export function createServer({ orchestrator = new TraceOpsOrchestrator(), staticOnly = false } = {}) {
  const engine = orchestrator;
  return httpServer(async (req, res) => {
    let streaming = false;
    const send = value => { if (!res.destroyed) res.write(JSON.stringify(value) + '\n'); };
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      const urlPath = req.url.split('?')[0];
      if (staticOnly || !urlPath.startsWith('/api/')) return await serveStatic(urlPath, req, res, staticOnly);
      if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host || '')) fail(403, 'Loopback API only');
      if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) fail(403, 'Origin not allowed');
      if (!routes.has(urlPath)) fail(404, 'Unknown endpoint');
      if (routes.get(urlPath) !== req.method) fail(405, 'Method not allowed');
      const input = req.method === 'POST' ? await body(req) : {};
      // A health or state read never provisions a live datapack.
      if (req.method === 'GET' && !engine.meko.mcpUrl) await engine.ensureInitialized();
      const state = () => engine.getState();
      let output;
      switch (urlPath) {
        case '/api/health':
          output = { ok: true, service: 'traceops-meko', version: '2.0.0', mode: engine.meko.getMode(),
            modeLabel: engine.meko.modeLabel, datapackId: engine.datapackId, initialized: engine.initialized };
          break;
        case '/api/state': output = state(); break;
        case '/api/export': output = engine.exportPacket(); break;
        case '/api/benchmark': {
          const { benchmarks, aggregate } = state();
          output = { benchmarks, aggregate };
          break;
        }
        case '/api/run-incident': {
          streaming = req.headers.accept === 'application/x-ndjson';
          if (streaming) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
          const run = await engine.runIncident(input.incidentId, {
            autoPromote: input.autoPromote, pruneRejected: input.pruneRejected,
            ...(streaming && { onProgress: send, onFrame: frame => send({ type: 'frame', frame }) })
          });
          output = { run, state: state() };
          break;
        }
        case '/api/promote': {
          const ids = input.memoryIds ?? (input.memoryId ? [input.memoryId] : []);
          const promotions = await engine.promoteMemories(ids, { approvedBy: input.approvedBy, note: input.note });
          output = { promotion: promotions[0], promotions, state: state() };
          break;
        }
        case '/api/revoke': {
          if (!input.memoryId) fail(400, 'memoryId is required');
          const revocation = await engine.revokeMemory(input.memoryId, { approvedBy: input.approvedBy, note: input.note });
          output = { revocation, state: state() };
          break;
        }
        case '/api/analyze-sql': {
          const { sql, explain, title, share } = input;
          output = { ...await engine.analyzeCustomSql({ sql, explain, title, share }), state: state() };
          break;
        }
        case '/api/reset': output = { state: await engine.reset() }; break;
        case '/api/verify': output = { valid: verifyPacket(input.packet ?? input) }; break;
      }
      if (streaming) { send({ type: 'complete', ...output }); res.end(); }
      else json(res, 200, output);
    } catch (error) {
      const out = { error: error.status ? error.message : 'Unable to complete the request' };
      if (streaming) { send({ type: 'error', ...out }); res.end(); }
      else json(res, error.status || 500, out);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createServer();
  server.listen(Number(process.env.PORT || 4173), '127.0.0.1', () => {
    console.log(`TraceOps v2.0 · http://127.0.0.1:${server.address().port}`);
  });
}
