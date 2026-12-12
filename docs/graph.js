import { esc, paths } from './ui.js';

const colors = { red: '#ef4444', green: '#10b981', cyan: '#06b6d4', orange: '#f97316', gray: '#60758c' };
function defs() {
  return `<defs>
    <radialGradient id="halo"><stop stop-color="#00d8ff" stop-opacity=".22"/><stop offset="1" stop-color="#00d8ff" stop-opacity="0"/></radialGradient>
    <linearGradient id="slab" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#0897ad"/><stop offset=".5" stop-color="#075669"/><stop offset="1" stop-color="#052939"/></linearGradient>
    <linearGradient id="top" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#3de9fc"/><stop offset=".55" stop-color="#089ab1"/><stop offset="1" stop-color="#11728b"/></linearGradient>
    ${Object.entries(colors).map(([k,v]) => `<marker id="end-${k}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0 8 4 0 8Z" fill="${v}"/></marker>`).join('')}
  </defs>`;
}
function edge(path, color, dash = false, arrow = true) {
  return `<path class="edge ${color}" d="${path}" stroke="${colors[color]}" fill="none" stroke-width="${color === 'gray' ? 1.4 : 1.9}"
    ${dash ? 'stroke-dasharray="6 5"' : ''} ${arrow ? `marker-end="url(#end-${color})"` : ''}/>`;
}
function node(key, x, y, width, height, color, glyph, label, title, subtitle, selected, small = false) {
  const pad = small ? 10 : 15;
  const textWidth = title.length * (small ? 6.6 : 8.0);
  const fit = textWidth > width - pad*2 ? `textLength="${width-pad*2}" lengthAdjust="spacingAndGlyphs"` : '';
  return `<g role="button" tabindex="0" data-node="${key}" aria-label="${esc(label + ' ' + title)}" aria-pressed="${key === selected}"
      class="node ${color} ${small ? 'small' : ''}" transform="translate(${x} ${y})">
    <rect class="focus-ring" x="-3" y="-3" width="${width+6}" height="${height+6}" rx="12" fill="none"/>
    <rect class="plate" width="${width}" height="${height}" rx="9"/>
    <g transform="translate(${pad} ${small ? 10 : 13}) scale(${small ? .59 : .72})"><path d="${paths[glyph]}" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></g>
    <text class="node-label" x="${pad + (small ? 20 : 24)}" y="${small ? 21.3 : 26}">${esc(label)}</text>
    <text class="node-title" x="${pad}" y="${small ? 43 : 50}" ${fit}>${esc(title)}</text>
    ${subtitle ? `<text class="node-sub" x="${pad}" y="${small ? 61 : 70}">${esc(subtitle)}</text>` : ''}
  </g>`;
}
function hub(x, y, shared, total, selected, mobile) {
  const line = shared ? `${shared} / ${total} promoted` : 'Review required';
  return `<g class="hub" role="button" tabindex="0" data-node="hub" aria-label="Meko memory, ${line}" aria-pressed="${selected === 'hub'}" transform="translate(${x} ${y}) scale(${mobile ? .8 : 1})">
    <circle r="115" fill="url(#halo)" pointer-events="none"/>
    <circle r="73" fill="none" stroke="#16889d" stroke-dasharray="2 5" opacity=".75"/>
    <circle r="64" fill="none" stroke="#155163"/>
    <circle cy="-73" r="3" fill="#43deed"/>
    <circle cx="67" cy="-29" r="2.5" fill="#0cbdd5"/>
    <circle cx="-51" cy="52" r="2" fill="#0cbdd5"/>
    <g class="hub-stack">
      ${[18,0,-18].map(offset => `<g transform="translate(0 ${offset})">
        <path d="M-46 -2V6Q-46 9-42 11L-5 29Q0 32 5 29L42 11Q46 9 46 6V-2Z" fill="#055069" stroke="#19cced" stroke-width="1.4"/>
        <path d="M0 30V23L46-1V6Q46 9 42 11L5 29Z" fill="#063543"/>
        <path d="M-43 -4 -5 -23Q0 -26 5 -23L43 -4Q50 0 43 4L5 23Q0 26 -5 23L-43 4Q-50 0 -43 -4Z" fill="url(#${offset < 0 ? 'top' : 'slab'})" stroke="#60edff" stroke-width="1.4"/>
        <path d="m-32 14 7 3.5" stroke="#94f9ff" stroke-width="1.8" stroke-linecap="round"/>
      </g>`).join('')}
      <g transform="translate(0 -18) scale(1 .56) rotate(-45)">
        <path d="M-15 12V-12L0-2 15-12V12M-5 12V5L0 8 5 5V12" stroke="#d3fcff" stroke-width="4" fill="none" stroke-linejoin="round"/>
      </g>
    </g>
    <text class="hub-title" text-anchor="middle" y="96">${shared ? 'Shared Meko' : 'Meko memory'}</text>
    <text class="hub-sub" text-anchor="middle" y="115">${line}</text>
  </g>`;
}

export function graph({ pair, cold, warm, memories, selected, mobile }, prefix = '') {
  const total = pair.dead.length + 1;
  const shared = memories.filter(m => m.scope === 'shared').map(m => m.key);
  const sharedEdge = key => shared.includes(key) ? 'cyan' : 'gray';
  const rows = [...pair.dead.map((d,i) => ({
    key: d.key, label: `DEAD END 0${i+1}`, title: d.title, color: 'red', icon: 'bad',
    sub: warm?.skipped.includes(d.key) ? 'Skipped on recall' : warm ? 'Repeated on recall' : 'Rejected hypothesis'
  })), { key: 'fix', label: 'VERIFIED', title: pair.cause, color: 'green', icon: 'good', sub: 'Root cause' }];
  const alert = [pair.cold, { A: 'Tablet hot-shard', B: 'Read restarts', C: 'Geo latency' }[pair.id], pair.signal];
  const recall = [pair.warm, 'Warm recall', warm ? `${warm.stepsCount} steps · ${warm.deadEndsCount} dead ends` : 'Awaiting replay'];
  const active = shared.length > 0;
  const last = warm?.sharedRecallHit || (!warm && active) ? 'cyan' : 'gray';
  let body = '';
  if (mobile) {
    const split = rows.length === 3;
    const pos = split ? [[3,108,164],[181,108,164],[74,208,200]] : [[3,119,164],[181,119,164]];
    body += edge('M174 79 V89 Q174 94 168 94 H93 Q85 94 85 102 V' + (split ? 106 : 117), 'red', true);
    body += edge('M174 79 V89 Q174 94 180 94 H255 Q263 94 263 102 V' + (split ? 106 : 117), split ? 'red' : 'green', split);
    if (split) body += edge('M174 79V205', 'green');
    const y = split ? 368 : 284;
    body += edge(`M85 ${split ? 178 : 189} V${split ? 186 : 197} Q85 ${split ? 197 : 208} 72 ${split ? 197 : 208} H45 Q32 ${split ? 197 : 208} 32 ${split ? 210 : 221} V${y-8} Q32 ${y} 43 ${y}H53`, sharedEdge(rows[0].key), !shared.includes(rows[0].key));
    if (split) body += edge(`M263 178 V186 Q263 197 276 197 H302 Q315 197 315 210 V282 Q315 298 298 298 H144 Q118 298 118 322`, sharedEdge(rows[1].key), !shared.includes(rows[1].key));
    body += edge(split ? 'M174 278V285 Q174 289 165 289H93 Q84 289 84 299V330' : 'M263 189V201 Q263 212 252 212H98 Q84 212 84 226 V244', sharedEdge('fix'), !shared.includes('fix'));
    body += edge(`M145 ${y} H185`, last, !active);
    body += node('alert', 82, 6, 184, 73,'orange','pulse',...alert,selected,true);
    rows.forEach((r,i) => { body += node(r.key,...pos[i],70,r.color,r.icon,r.label,r.title,r.sub,selected,true); });
    body += hub(98,y,shared.length,total,selected,true);
    body += node('warm',188,y-36,156,72, last,'bolt',...recall,selected,true);
  } else {
    const ys = total === 3 ? [22,134,246] : [61,207];
    rows.forEach((r,i) => {
      const y = ys[i] + 43;
      body += edge(`M209 177 C250 177 234 ${y} 281 ${y}`, r.color, r.color === 'red');
      const end = y === 177 ? 177 : y < 177 ? 142 : 212;
      body += edge(`M510 ${y} C562 ${y} 553 ${end} 600 ${end}`, sharedEdge(r.key), !shared.includes(r.key));
    });
    body += edge('M707 177H770', last, !active);
    body += node('alert',24,134,185,86,'orange','pulse',...alert,selected);
    rows.forEach((r,i) => { body += node(r.key,284,ys[i],226,86,r.color,r.icon,r.label,r.title,r.sub,selected); });
    body += hub(653,177,shared.length,total,selected,false);
    body += node('warm',773,134,163,86,last,'bolt',...recall,selected);
  }
  // The modal and inline graph can be present together. Keep their SVG paint
  // servers, markers and DOM identifiers independent.
  const shapes = (defs() + body).replaceAll('id="', 'id="' + prefix).replaceAll('url(#', 'url(#' + prefix);
  return `<svg id="${prefix}trace-svg" class="trace-graph" viewBox="0 0 ${mobile ? '348 ' + (total === 3 ? 472 : 388) : '960 354'}" role="group" aria-label="${cold ? 'Decision graph' : 'Scenario preview'} for ${pair.cold}">${shapes}</svg>`;
}
