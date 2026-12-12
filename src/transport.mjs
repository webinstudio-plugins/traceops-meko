// Streamable HTTP client for the Meko tool surface. A configured endpoint
// never falls back to the mirror, including on ambiguous write failures.
const VERSION = '2025-11-25';
const MAX_RESPONSE = 24 * 1024 * 1024;
const safeUrl = raw => {
  const url = new URL(raw);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
      || url.username || url.password || url.search || url.hash) {
    throw new TypeError('Use HTTPS or loopback HTTP with credentials in MEKO_TOKEN only');
  }
  return url.href;
};

export function toolResponse(id, value) {
  const text = JSON.stringify(value);
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], structuredContent: { result: text } } };
}

function unwrap(result) {
  if (result?.isError) throw Error('MCP tool execution failed');
  const block = result?.content?.find(b => b.type === 'text');
  const structured = result?.structuredContent;
  let value = structured?.result ?? structured ?? block?.text ?? result;
  if (typeof value === 'string') {
    if (/^error\b/i.test(value.trim())) throw Error('Meko tool returned an error');
    try { value = JSON.parse(value); } catch { value = { text: value }; }
  }
  if (value == null || value.error || (value.detail && !value.results)) {
    const code = String(value?.error || 'invalid_result').replace(/[^a-z0-9_-]/gi, '').slice(0, 80);
    throw Error(`Meko error ${code}`);
  }
  return value;
}

// Only finish on the response matching this request. A server can keep its
// stream open after it sends progress notifications or the final response.
async function readReply(response, id, incoming) {
  const type = response.headers.get('content-type') || '';
  const sse = type.includes('text/event-stream');
  if (!sse && !type.includes('application/json')) throw Error('Unexpected MCP response type');
  if (!response.body) throw Error('Empty MCP response');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0, buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > MAX_RESPONSE) throw Error('MCP response exceeds size limit');
      buffer += decoder.decode(value, { stream: !done });
      if (sse) {
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = done ? '' : events.pop();
        for (const event of events) {
          const data = event.split(/\r?\n/).filter(l => l.startsWith('data:'))
            .map(l => l.slice(5).trimStart()).join('\n').trim();
          if (!data || data === '[DONE]') continue;
          const frame = JSON.parse(data);
          if (frame.id === id && !frame.method) return frame;
          incoming(frame);
        }
      }
      if (done) break;
    }
    if (!sse) return JSON.parse(buffer);
    throw Error('SSE closed without a matching response');
  } catch (error) {
    if (error instanceof SyntaxError) throw Error('Malformed JSON from MCP server');
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export class McpTransport {
  #token;
  constructor({ mcpUrl, token, timeoutMs = 15000, onFrame, fetchImpl = globalThis.fetch } = {}) {
    this.url = mcpUrl ? safeUrl(mcpUrl) : '';
    this.#token = token || '';
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.onFrame = onFrame;
    this.reset();
  }

  reset() {
    this.sequence = 0;
    this.frames = [];
    this.session = '';
    this.version = VERSION;
    this.connected = null;
    this.tools = null;
  }

  payload(method, params, notification = false) {
    return { jsonrpc: '2.0', ...(!notification && { id: `meko-rpc-${++this.sequence}` }), method, params };
  }

  async connect() {
    if (!this.url) return;
    this.connected ??= this.handshake().catch(error => {
      this.connected = null;
      this.session = '';
      throw error;
    });
    return this.connected;
  }

  async handshake() {
    const init = await this.exchange(this.payload('initialize', {
      protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'traceops', version: '2.0.0' }
    }));
    const protocol = init.result.protocolVersion;
    if (![VERSION, '2025-06-18', '2025-03-26'].includes(protocol)) throw Error('Unsupported MCP protocol version');
    this.version = protocol;
    await this.exchange(this.payload('notifications/initialized', {}, true));
    const tools = new Set();
    const cursors = new Set();
    let cursor;
    do {
      const { result } = await this.exchange(this.payload('tools/list', cursor ? { cursor } : {}));
      if (!Array.isArray(result.tools)) throw Error('Invalid MCP tool inventory');
      for (const item of result.tools) tools.add(item.name);
      cursor = result.nextCursor;
      if (cursor && (cursors.has(cursor) || cursors.size > 100)) throw Error('Invalid tools/list cursor');
      cursors.add(cursor);
    } while (cursor);
    this.tools = tools;
  }

  #clean(value) {
    if (typeof value === 'string') {
      const text = this.#token ? value.replaceAll(this.#token, '[redacted]') : value;
      return text.replace(/Bearer\s+[a-zA-Z0-9._~+/=-]+/gi, 'Bearer [redacted]');
    }
    if (Array.isArray(value)) return value.map(v => this.#clean(v));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, v]) =>
        [key, /^(authorization|access_token|meko_token|api_key)$/i.test(key) ? '[redacted]' : this.#clean(v)]));
    }
    return value;
  }

  record(entry) {
    const frame = this.#clean({ seq: this.frames.length + 1, mode: this.url ? 'remote' : 'mirror', ...entry });
    this.frames.push(frame);
    this.onFrame?.(structuredClone(frame));
    return structuredClone(frame);
  }

  async post(request, incoming) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (this.#token) headers.Authorization = `Bearer ${this.#token}`;
    if (this.session) headers['Mcp-Session-Id'] = this.session;
    if (request.method !== 'initialize') headers['MCP-Protocol-Version'] = this.version;
    const response = await this.fetchImpl(this.url, {
      method: 'POST', headers, redirect: 'error', body: JSON.stringify(request),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 && this.session) {
        this.session = '';
        this.connected = null;
      }
      throw Error(`Meko MCP HTTP ${response.status}`);
    }
    if (request.method === 'initialize') this.session = response.headers.get('mcp-session-id') || '';
    if (!request.id) {
      await response.body?.cancel();
      if (response.status !== 202 && response.status !== 204) throw Error('MCP notification was not acknowledged');
      return null;
    }
    return readReply(response, request.id, incoming);
  }

  async exchange(payload, { scope = 'shared', tokens = 0, datapackId = null, execute, normalize } = {}) {
    const request = JSON.parse(JSON.stringify(payload));
    const tool = request.method === 'tools/call' ? request.params.name : null;
    const start = performance.now();
    const timestamp = new Date().toISOString();
    const info = { id: request.id ?? null, method: request.method, tool, scope, tokens, datapackId,
      timestamp, requestPayload: request };
    const latency = () => Number((performance.now() - start).toFixed(3));
    let response = null, result = null, failure = null;
    try {
      response = this.url
        ? await this.post(request, message => this.record({
          ...info, method: message.method || 'response', tool: null, id: message.id ?? null,
          requestPayload: null, responsePayload: message, tokens: 0, latency_ms: latency(), direction: 'incoming'
        }))
        : toolResponse(request.id, execute(request.params.arguments));
      if (request.id != null) {
        if (response?.jsonrpc !== '2.0' || response.id !== request.id ||
            ('result' in response) === ('error' in response)) throw Error('Invalid JSON-RPC response or mismatched id');
        if (response.error) throw Error(`Meko JSON-RPC error ${Number(response.error.code)}`);
        // A live server can reflect authorization data in nested fields or
        // tool text. Redact it before deriving any persistent UI state.
        const value = tool ? unwrap(response.result) : response.result;
        const raw = this.url ? this.#clean(value) : value;
        result = normalize ? normalize(raw) : raw;
      }
    } catch (err) {
      failure = this.#clean(err.name === 'TimeoutError' ? 'Meko MCP request timed out' : err.message);
      if (!this.url && !response) response = toolResponse(request.id, { error: 'bad_request', detail: failure });
    }
    const latencyMs = latency();
    const entry = this.record({ ...info, latency_ms: latencyMs, latencyMs, responsePayload: response, result, error: failure });
    if (failure) throw Object.assign(Error(failure), { status: this.url ? 502 : 400 });
    return entry;
  }
}
