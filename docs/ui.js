export const $ = selector => document.querySelector(selector);
export const $$ = selector => [...document.querySelectorAll(selector)];
export const esc = value => String(value ?? '').replace(/[&<>"']/g,
  ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
export const fmt = n => n == null ? '—' : n.toLocaleString('en-US');
export const pct = n => n == null ? '—' : n.toFixed(1) + '%';
export const shortId = id => String(id || 'pending').slice(0,8);
export const paths = {
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  database: 'M3 6a9 3.5 0 1 0 18 0a9 3.5 0 1 0-18 0Zm0 0v12a9 3.5 0 0 0 18 0V6M3 12a9 3.5 0 0 0 18 0',
  stack: 'M12 3 2 8l10 5 10-5-10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
  terminal: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2Zm3 5 3 3-3 3m6 0h4',
  chart: 'M4 20V10m8 10V4m8 16v-7',
  reset: 'M3 11a9 9 0 1 1 2 7M3 4v7h7',
  down: 'm6 9 6 6 6-6',
  play: 'M6 4v16l13-8Z',
  up: 'm5 12 7-7 7 7m-7-7v15',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  next: 'm9 6 6 6-6 6',
  bolt: 'M13 2 4 14h7l-1 8 10-13h-8Z',
  graph: 'M3 3h6v6H3zM15 15h6v6h-6zM3 15h6v6H3zM6 9v6m3-9h4q5 0 5 5v4',
  branch: 'M5 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0v8m0 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM19 2a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM5 16c0-5 14 0 14-8',
  expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  check: 'm5 12 4 4L19 6',
  good: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Zm-15 0 3 3 6-6',
  bad: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Zm-13-3 6 6m0-6-6 6',
  close: 'M6 6l12 12M6 18 18 6',
  alert: 'M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3Z M12 9v4m0 3v.5',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Zm-10-1v5m0-9v.3',
  inspect: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  shield: 'm12 2 9 4v6q0 6-9 10-9-4-9-10V6Zm-4 10 3 3 5-6',
  agents: 'M15 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0Zm-13 13v-1a6 5 0 0 1 6-5h5a6 5 0 0 1 6 5v1M18 4q5 3 0 6m1 4q4 1 4 5',
  wire: 'M3 7h15m-4-4 4 4-4 4m7 6H6m4-4-4 4 4 4',
  link: 'M6 18 18 6M7 6h11v11',
  tokens: 'M12 2 3 7v10l9 5 9-5V7Zm0 10 9-5M3 7l9 5v10',
  steps: 'M4 5h3M4 12h3M4 19h3M11 5h9M11 12h9M11 19h9',
  decrease: 'M12 4v16m-6-6 6 6 6-6',
  lock: 'M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2ZM7 10V7a5 5 0 0 1 10 0v3m-5 4v3',
  revoke: 'M3 10h10q7 0 7 7v2M9 4l-6 6 6 6',
  copy: 'M9 9h12v12H9zM15 5V3H3v12h2',
  file: 'M5 2h9l5 5v15H5zM14 2v6h5m-10 5h6m-6 4h6',
  print: 'M6 8V3h12v5M6 18H3V8h18v10h-3M6 14h12v7H6zm10-3h2',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  hash: 'M10 3 6 21M18 3l-4 18M4 9h17M3 15h17',
  brackets: 'M8 3Q5 3 5 7v2q0 3-3 3 3 0 3 3v2q0 4 3 4M16 3q3 0 3 4v2q0 3 3 3-3 0-3 3v2q0 4-3 4'
};
export function icon(name, size = 17) {
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${name === 'play' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}
export function btn(action, text, glyph, cls = '', extra = '') {
  return `<button type="button" data-action="${action}" class="btn ${cls}" ${extra}>${glyph ? icon(glyph,16) : ''}${text}</button>`;
}
export const heading = (name, label) => `<h2>${icon(name,18)}${label}</h2>`;
export const legend = () => `<div class="legend"><span><b class="key cold"></b>Cold start</span><span><b class="key warm"></b>Warm recall</span></div>`;
export const note = label => `<p class="footnote">${icon('info',14)}<span>${label}</span></p>`;
export const dialogHead = title => `<div class="panel-head"> <h2 id="dialog-title">${esc(title)}</h2><button data-action="close" class="icon-btn" aria-label="Close">${icon('close',20)}</button></div>`;
export function highlight(text, json = false) {
  const regex = json ? /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null|\d+)\b/g
    : /--[^\n]*|'(?:''|[^'])*'|"(?:[^"]|"")*"|\b(?:CREATE|UNIQUE|ALTER|TABLE|VACUUM|ADD|COLUMN|IF|EXISTS|NOT|NULL|INDEX|CONCURRENTLY|PRIMARY|KEY|TEXT|INT|TIMESTAMPTZ|DEFAULT|DESC|ASC|INCLUDE|HASH|ON|SET|RESET|SHOW|BEGIN|ROLLBACK|LOCAL|DELETE|UPDATE|INSERT|INTO|SELECT|FROM|WHERE|ORDER|BY|GROUP|AND|OR|AS|LIMIT|FOR|SKIP|LOCKED|JOIN|USING|IN|READ|ONLY|BUFFERS|EXPLAIN|ANALYZE|TRUE|FALSE|ERROR|WARNING|SQLSTATE)\b|\b\d+(?:\.\d+)?\b/gi;
  let start = 0, html = '';
  for (const m of text.matchAll(regex)) {
    const token = m[0];
    const cls = token.startsWith('--') ? 'comment' : /^\d/.test(token) ? 'number'
      : json && /^\s*:/.test(text.slice(m.index + token.length, m.index + token.length + 3)) ? 'json-key'
      : /^['"]/.test(token) ? 'literal' : 'keyword';
    html += esc(text.slice(start, m.index)) + `<span class="${cls}">${esc(token)}</span>`;
    start = m.index + token.length;
  }
  return html + esc(text.slice(start));
}
