/*
 * The knowledge graph view: a force-directed layout that FILLS A SQUARE, so the whole knowledge base fits
 * on one screen instead of stretching into a long line.
 *
 *  - Modules are laid out on a grid of cells inside the square; each module's pages, objects and gaps
 *    settle inside its cell (springs along edges, repulsion between nodes, a pull to the cell centre,
 *    and the cell walls as hard bounds).
 *  - Colour shows evidence: documented page, sources disagree, object/term, gap.
 *  - Hover to see a node and its neighbours; click a page to open it; drag to pan; wheel to zoom.
 *  - Nodes new since the previous wave glow.
 * Plain canvas, no libraries.
 */

export interface GNode {
  id: string;
  kind: 'module' | 'page' | 'entity' | 'gap';
  label: string;
  module: string;
  weight: number;
  evidence: string;
  entityKind?: string;
  pageKind?: string;
}
export interface GraphData {
  wave: string;
  nodes: GNode[];
  edges: { from: string; to: string; type: string; reason?: string }[];
}
interface P extends GNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  cell: { x0: number; y0: number; x1: number; y1: number; cx: number; cy: number };
  nb: Set<string>;
}

const W = 1000;
const COLOR: Record<string, string> = { module: '#ffb35c', page: '#6ea8ff', contradiction: '#ff6b78', entity: '#3cc6b5', gap: '#f5b942', grounded: '#4fd18b' };
const EDGE: Record<string, string> = { parent: 'rgba(200,215,240,.22)', see_also: 'rgba(110,168,255,.30)', uses: 'rgba(160,130,255,.45)', configures: 'rgba(160,130,255,.45)', depends_on: 'rgba(255,179,92,.45)', contradicts: 'rgba(255,107,120,.85)', mentions: 'rgba(60,198,181,.16)' };
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function seeded(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10000) / 10000;
}

export function drawGraph(canvas: HTMLCanvasElement, box: HTMLElement, g: GraphData, o: { newIds?: Set<string>; onOpen(id: string): void; tip: HTMLElement; side: HTMLElement; search: HTMLInputElement }) {
  const ctx = canvas.getContext('2d')!;
  const modules = [...new Set(g.nodes.map((n) => n.module))].sort();
  const cols = Math.max(1, Math.ceil(Math.sqrt(modules.length)));
  const rows = Math.max(1, Math.ceil(modules.length / cols));
  // Cells sized by how many nodes each module has, within its row.
  const count = new Map(modules.map((m) => [m, g.nodes.filter((n) => n.module === m).length]));
  const cells = new Map<string, P['cell']>();
  for (let r = 0; r < rows; r++) {
    const row = modules.slice(r * cols, r * cols + cols);
    const total = row.reduce((s, m) => s + Math.sqrt(count.get(m)!), 0);
    let x = 0;
    const y0 = (r * W) / rows;
    const y1 = ((r + 1) * W) / rows;
    for (const m of row) {
      const w = (Math.sqrt(count.get(m)!) / total) * W;
      cells.set(m, { x0: x, y0, x1: x + w, y1, cx: x + w / 2, cy: (y0 + y1) / 2 });
      x += w;
    }
  }
  const byId = new Map<string, P>();
  for (const n of g.nodes) {
    const c = cells.get(n.module)!;
    const a = seeded(n.id) * Math.PI * 2;
    const d = n.kind === 'module' ? 0 : 30 + seeded(`${n.id}r`) * Math.min(c.x1 - c.x0, c.y1 - c.y0) * 0.35;
    const r = n.kind === 'module' ? 15 : n.kind === 'page' ? 4.5 + Math.sqrt(n.weight) * 1.3 : n.kind === 'gap' ? 4.5 : 3 + Math.sqrt(n.weight) * 1.2;
    byId.set(n.id, { ...n, x: c.cx + Math.cos(a) * d, y: c.cy + Math.sin(a) * d, vx: 0, vy: 0, r, cell: c, nb: new Set() });
  }
  const edges = g.edges.filter((e) => byId.has(e.from) && byId.has(e.to));
  for (const e of edges) {
    byId.get(e.from)!.nb.add(e.to);
    byId.get(e.to)!.nb.add(e.from);
  }
  const nodes = [...byId.values()];
  const hidden = new Set<string>();
  let k = 1;
  let tx = 0;
  let ty = 0;
  let hover: P | undefined;
  let matches = new Set<string>();
  let alpha = 1;
  let frame = 0;
  /** Until the user pans or zooms, the view keeps fitting the content to the square. */
  let userMoved = false;
  function fit(ease: number) {
    const vis = nodes.filter((n) => !hidden.has(n.kind));
    if (!vis.length) return;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const n of vis) (x0 = Math.min(x0, n.x)), (y0 = Math.min(y0, n.y)), (x1 = Math.max(x1, n.x)), (y1 = Math.max(y1, n.y));
    const m = 70;
    const nk = Math.max(0.6, Math.min(3.2, W / Math.max(x1 - x0 + 2 * m, y1 - y0 + 2 * m)));
    const ntx = W / 2 - ((x0 + x1) / 2) * nk;
    const nty = W / 2 - ((y0 + y1) / 2) * nk;
    k += (nk - k) * ease;
    tx += (ntx - tx) * ease;
    ty += (nty - ty) * ease;
  }

  function size() {
    const s = box.clientWidth;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = s * dpr;
    canvas.height = s * dpr;
    canvas.style.width = `${s}px`;
    canvas.style.height = `${s}px`;
  }
  size();

  function tick() {
    const pad = 16;
    // Repulsion with a spatial hash (cell 110 world units).
    const grid = new Map<string, P[]>();
    for (const n of nodes) {
      const key = `${Math.floor(n.x / 110)},${Math.floor(n.y / 110)}`;
      (grid.get(key) ?? grid.set(key, []).get(key)!).push(n);
    }
    for (const n of nodes) {
      const gx = Math.floor(n.x / 110);
      const gy = Math.floor(n.y / 110);
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          for (const m of grid.get(`${gx + dx},${gy + dy}`) ?? []) {
            if (m === n) continue;
            let x = n.x - m.x;
            let y = n.y - m.y;
            let d2 = x * x + y * y;
            if (d2 < 0.01) (x = seeded(n.id) - 0.5), (y = seeded(m.id) - 0.5), (d2 = 0.25);
            const min = n.r + m.r + 10;
            const f = (d2 < min * min ? 2.2 : 1) * (1100 / d2) * alpha;
            n.vx += x * f;
            n.vy += y * f;
          }
    }
    for (const e of edges) {
      const a = byId.get(e.from)!;
      const b = byId.get(e.to)!;
      const x = b.x - a.x;
      const y = b.y - a.y;
      const d = Math.sqrt(x * x + y * y) || 1;
      const rest = e.type === 'mentions' ? 70 : e.type === 'parent' ? 46 : 60;
      const s = (e.type === 'mentions' ? 0.012 : 0.03) * (d - rest) * alpha;
      const fx = (x / d) * s;
      const fy = (y / d) * s;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }
    for (const n of nodes) {
      if (n.kind === 'module') {
        n.x = n.cell.cx;
        n.y = n.cell.cy;
        n.vx = n.vy = 0;
        continue;
      }
      n.vx += (n.cell.cx - n.x) * 0.004 * alpha;
      n.vy += (n.cell.cy - n.y) * 0.004 * alpha;
      n.vx *= 0.6;
      n.vy *= 0.6;
      n.x = Math.max(n.cell.x0 + pad, Math.min(n.cell.x1 - pad, n.x + n.vx));
      n.y = Math.max(n.cell.y0 + pad, Math.min(n.cell.y1 - pad, n.y + n.vy));
    }
    alpha = Math.max(0.02, alpha * 0.985);
  }

  const toScreen = (x: number, y: number) => {
    const s = canvas.width / W;
    return [(x * k + tx) * s, (y * k + ty) * s];
  };
  const toWorld = (sx: number, sy: number) => {
    const s = (canvas.width / W) * (window.devicePixelRatio ? 1 / window.devicePixelRatio : 1);
    return [(sx / s - tx) / k, (sy / s - ty) / k];
  };

  function draw() {
    const s = canvas.width / W;
    const t = performance.now() / 600;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(s * k, 0, 0, s * k, s * tx, s * ty);
    // Module cells.
    for (const m of modules) {
      const c = cells.get(m)!;
      ctx.strokeStyle = 'rgba(255,255,255,.06)';
      ctx.lineWidth = 1 / k;
      ctx.strokeRect(c.x0 + 4, c.y0 + 4, c.x1 - c.x0 - 8, c.y1 - c.y0 - 8);
    }
    const focus = hover ? new Set([hover.id, ...hover.nb]) : matches.size ? matches : undefined;
    const vis = (n: P) => !hidden.has(n.kind);
    for (const e of edges) {
      const a = byId.get(e.from)!;
      const b = byId.get(e.to)!;
      if (!vis(a) || !vis(b)) continue;
      const on = !focus || (focus.has(a.id) && focus.has(b.id));
      ctx.globalAlpha = on ? 1 : 0.12;
      ctx.strokeStyle = EDGE[e.type] ?? 'rgba(255,255,255,.2)';
      ctx.lineWidth = (e.type === 'contradicts' ? 1.8 : 1) / Math.sqrt(k);
      ctx.setLineDash(e.type === 'contradicts' ? [5, 4] : []);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const n of nodes) {
      if (!vis(n)) continue;
      const on = !focus || focus.has(n.id);
      ctx.globalAlpha = on ? 1 : 0.18;
      const col = n.kind === 'module' ? COLOR.module : n.kind === 'gap' ? COLOR.gap : n.kind === 'entity' ? (n.evidence === 'grounded' ? COLOR.grounded : COLOR.entity) : n.evidence === 'contradiction' ? COLOR.contradiction : n.evidence === 'grounded' ? COLOR.grounded : COLOR.page;
      if (o.newIds?.has(n.id)) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r + 5 + Math.sin(t) * 2, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,240,170,.22)';
        ctx.fill();
      }
      ctx.beginPath();
      if (n.kind === 'entity') ctx.rect(n.x - n.r, n.y - n.r, n.r * 2, n.r * 2);
      else ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      if (n.kind === 'gap') {
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.6;
        ctx.stroke();
      } else {
        ctx.fillStyle = col;
        ctx.fill();
        ctx.strokeStyle = n === hover || matches.has(n.id) ? '#fff' : '#0e1422';
        ctx.lineWidth = n === hover || matches.has(n.id) ? 2 : 1;
        ctx.stroke();
      }
      const showLabel = n.kind === 'module' || n === hover || matches.has(n.id) || (focus?.has(n.id) && n.kind !== 'entity') || (k > 1.6 && n.kind !== 'entity') || (nodes.length < 70 && n.kind === 'page') || (k > 2.6 && nodes.length < 400) || (n.kind === 'page' && n.weight >= 6);
      if (showLabel && on) {
        const fs = n.kind === 'module' ? 15 : 10.5;
        ctx.font = `${n.kind === 'module' ? 700 : 600} ${fs / Math.sqrt(k)}px "Segoe UI",system-ui,sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillStyle = n.kind === 'module' ? '#ffd6a6' : '#dfe6f5';
        const label = n.label.length > 34 ? `${n.label.slice(0, 32)}…` : n.label;
        ctx.fillText(label, n.x, n.y - n.r - 5 / Math.sqrt(k));
      }
    }
    ctx.globalAlpha = 1;
  }

  function loop() {
    if (!canvas.isConnected) return;
    if (frame < 420) {
      for (let i = 0; i < (frame < 60 ? 3 : 1); i++) tick();
      frame++;
    }
    if (!userMoved) fit(frame < 30 ? 1 : 0.12);
    draw();
    requestAnimationFrame(loop);
  }
  loop();

  // ---------------------------------------------------------------- interaction
  const at = (ev: MouseEvent): P | undefined => {
    const rect = canvas.getBoundingClientRect();
    const [x, y] = toWorld(ev.clientX - rect.left, ev.clientY - rect.top);
    let best: P | undefined;
    let bd = Infinity;
    for (const n of nodes) {
      if (hidden.has(n.kind)) continue;
      const d = Math.hypot(n.x - x, n.y - y);
      if (d < n.r + 6 / k && d < bd) (best = n), (bd = d);
    }
    return best;
  };
  const describe = (n: P) => {
    const nb = [...n.nb].map((id) => byId.get(id)!).filter(Boolean);
    const pages = nb.filter((x) => x.kind === 'page');
    const kindLabel = n.kind === 'module' ? 'Module hub' : n.kind === 'page' ? `Page${n.pageKind && n.pageKind !== 'concept' ? ` (${n.pageKind})` : ''}` : n.kind === 'entity' ? `Object / term${n.entityKind ? ` · ${n.entityKind}` : ''}` : 'Gap';
    return `<h2>${esc(n.label)}</h2><div class="kv"><div>Kind</div><div>${esc(kindLabel)}</div><div>Module</div><div>${esc(n.module)}</div>${n.kind === 'page' ? `<div>Claims</div><div>${n.weight}</div><div>Evidence</div><div>${n.evidence === 'contradiction' ? '<span class="tag red">sources disagree</span>' : '<span class="tag blue">documented</span>'}</div>` : ''}${o.newIds?.has(n.id) ? '<div>Wave</div><div><span class="tag amber">new in this wave</span></div>' : ''}</div>
      ${pages.length ? `<h3>${n.kind === 'entity' ? 'Mentioned on' : 'Linked pages'} (${pages.length})</h3><ul class="impact">${pages.slice(0, 14).map((p) => `<li><a data-act="openPage" data-page="${esc(p.id)}">${esc(p.label)}</a></li>`).join('')}</ul>` : ''}
      ${n.kind === 'page' ? `<p><button class="btn pri" data-act="openPage" data-page="${esc(n.id)}">Open page</button></p>` : ''}`;
  };
  let drag: { x: number; y: number; tx: number; ty: number; moved: boolean } | undefined;
  canvas.addEventListener('mousedown', (ev) => (drag = { x: ev.clientX, y: ev.clientY, tx, ty, moved: false }));
  window.addEventListener('mouseup', () => setTimeout(() => (drag = undefined), 0));
  canvas.addEventListener('mousemove', (ev) => {
    if (drag && (ev.buttons & 1) === 1) {
      const s = box.clientWidth / W;
      const dx = (ev.clientX - drag.x) / s;
      const dy = (ev.clientY - drag.y) / s;
      if (Math.abs(dx) + Math.abs(dy) > 3) (drag.moved = true), (userMoved = true);
      tx = drag.tx + dx;
      ty = drag.ty + dy;
      return;
    }
    const n = at(ev);
    hover = n;
    canvas.style.cursor = n ? 'pointer' : 'grab';
    if (n) {
      const rect = box.getBoundingClientRect();
      o.tip.style.display = 'block';
      o.tip.style.left = `${Math.min(ev.clientX - rect.left + 14, box.clientWidth - 240)}px`;
      o.tip.style.top = `${ev.clientY - rect.top + 12}px`;
      o.tip.innerHTML = `<b>${esc(n.label)}</b><br><span>${esc(n.kind === 'entity' ? n.entityKind ?? 'term' : n.kind)} · ${esc(n.module)}</span>`;
      o.side.innerHTML = describe(n);
    } else o.tip.style.display = 'none';
  });
  canvas.addEventListener('mouseleave', () => {
    hover = undefined;
    o.tip.style.display = 'none';
  });
  canvas.addEventListener('click', (ev) => {
    if (drag?.moved) return;
    const n = at(ev);
    if (n?.kind === 'page') o.onOpen(n.id);
    else if (n) o.side.innerHTML = describe(n);
  });
  canvas.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault();
      userMoved = true;
      const rect = canvas.getBoundingClientRect();
      const s = box.clientWidth / W;
      const mx = (ev.clientX - rect.left) / s;
      const my = (ev.clientY - rect.top) / s;
      const nk = Math.max(0.6, Math.min(6, k * (ev.deltaY < 0 ? 1.15 : 1 / 1.15)));
      tx = mx - ((mx - tx) / k) * nk;
      ty = my - ((my - ty) / k) * nk;
      k = nk;
    },
    { passive: false },
  );
  o.search.addEventListener('input', () => {
    const q = o.search.value.trim().toLowerCase();
    matches = new Set(q.length > 1 ? nodes.filter((n) => n.label.toLowerCase().includes(q)).map((n) => n.id) : []);
  });
  o.search.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || !matches.size) return;
    const n = byId.get([...matches][0])!;
    userMoved = true;
    k = 2.4;
    tx = W / 2 - n.x * k;
    ty = W / 2 - n.y * k;
    o.side.innerHTML = describe(n);
  });
  window.addEventListener('resize', size);

  return {
    zoom(z: number) {
      if (!z) userMoved = false;
      else {
        userMoved = true;
        const nk = Math.max(0.6, Math.min(6, k * z));
        tx = W / 2 - ((W / 2 - tx) / k) * nk;
        ty = W / 2 - ((W / 2 - ty) / k) * nk;
        k = nk;
      }
    },
    filter(kind: string, on: boolean) {
      if (on) hidden.delete(kind);
      else hidden.add(kind);
    },
    png(): string {
      const out = document.createElement('canvas');
      out.width = canvas.width;
      out.height = canvas.height;
      const c2 = out.getContext('2d')!;
      c2.fillStyle = '#0e1422';
      c2.fillRect(0, 0, out.width, out.height);
      c2.drawImage(canvas, 0, 0);
      return out.toDataURL('image/png');
    },
  };
}
