import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TraceOpsOrchestrator } from './src/orchestrator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.join(__dirname, 'docs');
const PORT = Number(process.env.PORT || 4173);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

const orchestrator = new TraceOpsOrchestrator();

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

async function serveStatic(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath.split('?')[0];
  const resolved = path.normalize(path.join(DOCS_DIR, cleanPath));
  if (!resolved.startsWith(DOCS_DIR)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  try {
    const data = await fs.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
  }
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    try {
      if (req.method === 'GET' && urlPath === '/api/health') {
        await orchestrator.ensureInitialized();
        return sendJson(res, 200, {
          ok: true,
          service: 'traceops-meko',
          mode: orchestrator.meko.getMode(),
          datapackId: orchestrator.datapackId
        });
      }

      if (req.method === 'GET' && urlPath === '/api/state') {
        await orchestrator.ensureInitialized();
        return sendJson(res, 200, orchestrator.getState());
      }

      if (req.method === 'POST' && urlPath === '/api/run-incident') {
        const body = await readJsonBody(req);
        const run = await orchestrator.runIncident(body.incidentId || 'INC-201', {
          autoPromote: Boolean(body.autoPromote)
        });
        return sendJson(res, 200, { run, state: orchestrator.getState() });
      }

      if (req.method === 'POST' && urlPath === '/api/promote') {
        const body = await readJsonBody(req);
        if (!body.memoryId) return sendJson(res, 400, { error: 'memoryId is required' });
        const promotion = await orchestrator.promoteMemory(body.memoryId, {
          approvedBy: body.approvedBy || 'human-sre@traceops',
          note: body.note
        });
        return sendJson(res, 200, { promotion, state: orchestrator.getState() });
      }

      if (req.method === 'POST' && urlPath === '/api/analyze-sql') {
        const body = await readJsonBody(req);
        const result = await orchestrator.analyzeCustomSql({
          sql: body.sql || '',
          explain: body.explain || '',
          title: body.title || 'custom-migration'
        });
        return sendJson(res, 200, { ...result, state: orchestrator.getState() });
      }

      if (req.method === 'POST' && urlPath === '/api/reset') {
        const state = await orchestrator.reset();
        return sendJson(res, 200, { state });
      }

      return await serveStatic(urlPath, res);
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createServer();
  server.listen(PORT, () => {
    console.log(`TraceOps War-Room running at http://127.0.0.1:${PORT} (mode: ${orchestrator.meko.getMode()})`);
  });
}
