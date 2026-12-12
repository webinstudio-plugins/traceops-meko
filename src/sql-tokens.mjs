// A small PostgreSQL lexer for static checks. Preserve source spans for
// rewrites. Keywords inside literals, quoted names and comments stay opaque.
export function tokenizeStatements(sql) {
  const statements = [], issues = [], visible = [];
  let i = 0, depth = 0, tokens = [];
  let cursor = 0;
  // Preserve line breaks when screening the SQL box for pasted plan output
  // and driver messages. Text in comments and quoted values is just data.
  const hide = start => {
    visible.push(sql.slice(cursor, start), sql.slice(start, i).replace(/[^\r\n]+/g, ' '));
    cursor = i;
  };
  const tag = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
  const identifier = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
  const flush = () => {
    if (tokens.length) statements.push(tokens);
    tokens = [];
  };
  while (i < sql.length) {
    const start = i;
    let type = 'symbol';
    const c = sql[i], next = sql[i+1];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '-' && next === '-') {
      while (i < sql.length && !/[\n\r]/.test(sql[i])) i++;
      hide(start);
      continue;
    }
    if (c === '/' && next === '*') {
      let nesting = 1;
      i += 2;
      while (i < sql.length && nesting) {
        if (sql.startsWith('/*', i)) { nesting++; i += 2; }
        else if (sql.startsWith('*/', i)) { nesting--; i += 2; }
        else i++;
      }
      if (nesting) issues.push('Unclosed block comment');
      hide(start);
      continue;
    }
    if (c === ';' && !depth) { flush(); i++; continue; }
    tag.lastIndex = identifier.lastIndex = i;
    const delimiter = c === '$' && tag.exec(sql)?.[0];
    if (delimiter) {
      const end = sql.indexOf(delimiter, i + delimiter.length);
      if (end < 0) issues.push('Unclosed dollar quote');
      i = end < 0 ? sql.length : end + delimiter.length;
      type = 'string';
    } else if (c === "'" || c === '"') {
      type = c === '"' ? 'quoted' : 'string';
      const escapes = c === "'" && /[Ee]/.test(sql[i-1] || '') && !/[\w$]/.test(sql[i-2] || '');
      i++;
      let closed = false;
      while (i < sql.length) {
        if (escapes && sql[i] === '\\') { i += 2; continue; }
        if (sql[i++] !== c) continue;
        if (sql[i] === c) i++;
        else { closed = true; break; }
      }
      if (!closed) issues.push('Unclosed quoted value');
    } else if (identifier.test(sql)) {
      i = identifier.lastIndex;
      type = 'word';
    } else {
      if (c === ')') {
        if (!depth) issues.push('Unbalanced parentheses');
        else depth--;
      }
      i++;
    }
    const v = sql.slice(start, i);
    // Keep quoted relation names in text EXPLAIN lines pasted into the SQL box.
    const planRelation = type === 'quoted' && /Seq Scan on\s*$/i.test(sql.slice(Math.max(0,start-80),start));
    if (type === 'string' || (type === 'quoted' && !planRelation)) hide(start);
    if (type === 'quoted' && /[\r\n]/.test(v)) issues.push('Multiline identifier requires manual review');
    const k = type === 'word' ? v.toUpperCase() : type === 'symbol' ? v : '';
    tokens.push({ v, k, start, end: i, type, depth });
    if (k === '(') depth++;
  }
  flush();
  if (depth) issues.push('Unbalanced parentheses');
  visible.push(sql.slice(cursor));
  return { statements, issues: [...new Set(issues)], visible: visible.join('') };
}

export const isIdentifier = token => token?.type === 'word' || token?.type === 'quoted';
export const matches = (ts, index, ...keys) => keys.every((key, n) => ts[index + n]?.k === key);
export function readName(ts, i) {
  if (!isIdentifier(ts[i])) return { name: '', after: i };
  let name = ts[i++].v;
  while (ts[i]?.k === '.' && isIdentifier(ts[i+1])) {
    name += '.' + ts[i+1].v;
    i += 2;
  }
  return { name, after: i };
}

export function groups(ts, depth) {
  const parts = [[]];
  for (const t of ts) {
    if (t.depth === depth && t.k === ',') parts.push([]);
    else parts.at(-1).push(t);
  }
  return parts.filter(group => group.length);
}
