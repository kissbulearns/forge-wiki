/*
 * Forge Wiki web client. Vanilla TypeScript, no framework, bundled by esbuild into /app.js.
 *
 * Notes for coding agents:
 *  - The Content-Security-Policy forbids inline scripts and inline event handlers (no on-click attributes).
 *    Use data-go="#/route" for navigation, data-act="name" (+ data-* arguments) for actions, and
 *    <form data-form="name"> for forms. Handlers live in the ACT and FORM maps below.
 *  - Every string that comes from the server goes through esc() before it is put into HTML.
 *  - Every state-changing call goes through api(), which sends the CSRF header.
 *  - Views are async functions that return { html, after? }.
 */
import { drawGraph, type GraphData } from './graph';
import GUIDE from '../../docs/GUIDE.md';

type Any = any;
interface View {
  html: string;
  after?: () => void;
}

const S: { me: Any | null; csrf: string; provider: string; steps: Any[]; poll?: number } = { me: null, csrf: '', provider: '', steps: [] };

// ---------------------------------------------------------------- helpers
const $ = (sel: string) => document.querySelector(sel) as HTMLElement | null;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const when = (d: string | null | undefined) => {
  if (!d) return '—';
  const mins = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)} h ago`;
  return new Date(d).toISOString().slice(0, 16).replace('T', ' ');
};
const num = (n: unknown) => Number(n ?? 0).toLocaleString('en');
const can = (role: string) => ['viewer', 'editor', 'admin'].indexOf(S.me?.role) >= ['viewer', 'editor', 'admin'].indexOf(role);

class ApiError extends Error {
  constructor(
    readonly status: number,
    msg: string,
  ) {
    super(msg);
  }
}
async function api(method: string, path: string, body?: unknown): Promise<Any> {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json', 'x-csrf': S.csrf }, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  let j: Any = null;
  try {
    j = await r.json();
  } catch {
    /* empty */
  }
  if (r.status === 401 && path !== '/api/login') {
    S.me = null;
    renderLogin();
    throw new ApiError(401, 'Please sign in.');
  }
  if (!r.ok) throw new ApiError(r.status, j?.error ?? `HTTP ${r.status}`);
  return j;
}
const get = (p: string) => api('GET', p);
const post = (p: string, b: unknown = {}) => api('POST', p, b);

let toastTimer: number | undefined;
function toast(msg: string, kind: 'ok' | 'err' | 'info' = 'info', ms = 4200): void {
  const t = $('#toast')!;
  t.textContent = msg;
  t.style.background = kind === 'err' ? '#8f1d27' : kind === 'ok' ? '#0e5f43' : '#1b2433';
  t.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.style.display = 'none'), ms);
}
const fail = (e: unknown) => toast((e as Error).message, 'err', 7000);
function modal(html: string): void {
  $('#modalBox')!.innerHTML = html;
  $('#modal')!.classList.add('open');
  ($('#modalBox input, #modalBox textarea, #modalBox select') as HTMLInputElement | null)?.focus();
}
const closeModal = () => $('#modal')!.classList.remove('open');
function go(hash: string): void {
  if (location.hash === hash) void render();
  else location.hash = hash;
}

// ---------------------------------------------------------------- markdown (wiki pages)
function inline(s: string, fn?: (id: string) => string): string {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])_([^_]+)_(?=[\s).,]|$)/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\(page:([a-z0-9-]+)\)/g, (_, t, id) => `<a data-act="openPage" data-page="${id}">${t}</a>`)
    .replace(/\[\^([A-Za-z0-9_-]+)\]/g, (_, id) => (fn ? fn(id) : ''));
}
function markdown(md: string, fn?: (id: string) => string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(l);
    if (h) {
      const n = Math.min(4, h[1].length);
      out.push(`<h${n}>${inline(h[2], fn)}</h${n}>`);
      i++;
      continue;
    }
    if (/^\|/.test(l)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\|/.test(lines[i])) {
        const cells = lines[i].replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c) || c === '')) rows.push(cells);
        i++;
      }
      const [head, ...body] = rows;
      out.push(`<table>${head ? `<tr>${head.map((c) => `<th>${inline(c, fn)}</th>`).join('')}</tr>` : ''}${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c, fn)}</td>`).join('')}</tr>`).join('')}</table>`);
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l);
      const items: { d: number; t: string }[] = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
        items.push({ d: (/^\s*/.exec(lines[i])![0].length / 2) | 0, t: lines[i].replace(/^\s*([-*]|\d+\.)\s+/, '') });
        i++;
      }
      let html = '';
      let depth = -1;
      for (const it of items) {
        while (depth < it.d) (html += ordered ? '<ol>' : '<ul>'), depth++;
        while (depth > it.d) (html += ordered ? '</ol>' : '</ul>'), depth--;
        html += `<li>${inline(it.t, fn)}</li>`;
      }
      while (depth-- >= 0) html += ordered ? '</ol>' : '</ul>';
      out.push(html);
      continue;
    }
    if (/^>\s?/.test(l)) {
      const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      out.push(`<blockquote>${inline(buf.join(' '), fn)}</blockquote>`);
      continue;
    }
    if (!l.trim()) {
      i++;
      continue;
    }
    const buf: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#|\||```|>|\s*([-*]|\d+\.)\s)/.test(lines[i])) buf.push(lines[i++]);
    out.push(`<p>${inline(buf.join(' '), fn)}</p>`);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- badges
const VERDICT: Record<string, [string, string]> = { PASS: ['green', 'Pass'], PASS_WITH_GAPS: ['amber', 'Pass with gaps'], FAIL: ['red', 'Fail'], BLOCKED: ['red', 'Blocked'], SECURITY_BLOCK: ['red', 'Security block'] };
const verdict = (v: string | null | undefined) => (v ? `<span class="tag ${VERDICT[v]?.[0] ?? ''}">${esc(VERDICT[v]?.[1] ?? v)}</span>` : '<span class="tag">not run</span>');
const RUNST: Record<string, string> = { queued: 'blue', running: 'blue', paused: 'amber', blocked: 'red', failed: 'red', done: 'green' };
const runStatus = (s: string) => `<span class="tag ${RUNST[s] ?? ''}">${esc(s)}</span>`;
const PLATFORM: Record<string, string> = { salesforce: 'Salesforce', dotnet: '.NET', java: 'Java', web: 'Web app', other: 'Other' };
const STAGES = [
  { n: 1, name: 'Evidence', badge: 'Evidence ready' },
  { n: 2, name: 'Graph', badge: 'Graph active' },
  { n: 3, name: 'Map', badge: 'Mapped' },
  { n: 4, name: 'Deep', badge: 'Deep mapped' },
  { n: 5, name: 'Expert', badge: 'Expert ready' },
];
function grounding(kb: Any): string {
  const l = kb.live;
  if (l && l.adapter !== 'none') return `<span class="tag ${l.missing || l.mismatch ? 'amber' : 'green'}" title="${esc(l.system ?? '')}">Live check: ${num(l.evidenced)} confirmed · ${num(l.missing)} missing · ${num(l.mismatch)} different</span>`;
  const g = kb.grounding?.kind ?? 'none';
  if (g === 'salesforce') return '<span class="tag blue">Live check set: Salesforce org (read-only) — runs in stage 4</span>';
  if (g === 'schema') return `<span class="tag blue">Live check set: schema file ${esc(kb.grounding.fileName)} — runs in stage 4</span>`;
  if (kb.platform === 'other') return '<span class="tag amber">Documentation only — no live system to check against</span>';
  return '<span class="tag amber">No live check set — documentation only until one is</span>';
}
const BADGE: Record<string, [string, string]> = { EXPERT_READY_GROUNDED: ['green', 'Expert ready · checked against the live system'], EXPERT_READY_DOCS_ONLY: ['violet', 'Expert ready · documentation only'], GROUNDING_BLOCKED: ['red', 'Grounding blocked'] };
function expertBadge(kb: Any): string {
  const e = kb.expert;
  if (!e) return kb.stages?.[5] === 'BLOCKED' ? `<span class="tag red">${esc(BADGE.GROUNDING_BLOCKED[1])}</span>` : '';
  return `<span class="tag ${BADGE[e.badge]?.[0] ?? ''}" title="Trial score ${e.score.total} of ${e.score.questions}">${esc(BADGE[e.badge]?.[1] ?? e.badge)} · ${(e.score.ratio * 10).toFixed(1)}/10</span>`;
}
function stageRail(kb: Any): string {
  return `<div class="rail">${STAGES.map((s) => {
    const v = kb.stages?.[s.n];
    const cls = v === 'PASS' ? 'ok' : v === 'PASS_WITH_GAPS' ? 'gap' : v ? 'bad' : '';
    return `<div class="rs ${cls}"><div class="n">${s.n}</div><div><b>${esc(s.name)}</b><small>${v ? esc(VERDICT[v]?.[1] ?? v) : 'not run'}</small></div></div>`;
  }).join('<div class="rl"></div>')}</div>`;
}

// ---------------------------------------------------------------- shell
function renderLogin(): void {
  clearInterval(S.poll);
  document.title = 'Forge Wiki — sign in';
  $('#app')!.innerHTML = `<div class="login"><form class="box" data-form="login">
    <div class="logo"><div class="mark">W</div><div>Forge Wiki<small>evidence-bound product knowledge</small></div></div>
    <label class="f">User name</label><input class="i" name="username" autocomplete="username" required>
    <label class="f">Password</label><input class="i" name="password" type="password" autocomplete="current-password" required>
    <div class="err" id="loginErr"></div>
    <button class="btn pri" style="width:100%;margin-top:6px">Sign in</button></form></div>`;
  ($('input[name=username]') as HTMLInputElement).focus();
}

function shell(active: string, inner: string): string {
  const nav = (h: string, ic: string, label: string, key: string) => `<div class="navi ${active === key ? 'on' : ''}" data-go="${h}"><span class="ic">${ic}</span>${esc(label)}</div>`;
  return `<div class="top"><div class="logo" data-go="#/"><div class="mark">W</div><div>Forge Wiki<small>evidence-bound product knowledge</small></div></div>
    <div class="spacer"></div>
    ${S.provider === 'demo' ? '<span class="envbadge s" title="No model: a deterministic stand-in runs every step">DEMO MODEL</span>' : '<span class="envbadge" style="background:#2f6fde;color:#fff">AZURE OPENAI</span>'}
    <div class="usermenu"><button class="tbtn" data-act="userMenu"><span class="avatar">${esc((S.me.displayName || S.me.username).slice(0, 2).toUpperCase())}</span><span>${esc(S.me.displayName)}<span class="sub" style="display:block">${esc(S.me.role)}</span></span></button>
    <div class="menu" id="userMenu"><div class="it" data-act="changePw">Change password</div><div class="it" data-act="logout">Sign out</div></div></div></div>
    <div class="progress"><i id="prog"></i></div>
    <div class="shell"><div class="side">
      <div class="sec">Knowledge</div>
      ${nav('#/', '▦', 'Knowledge bases', 'home')}
      ${can('editor') ? `<div class="sec">Setup</div>${nav('#/connections', '⇄', 'Connections', 'connections')}` : ''}
      ${can('admin') ? nav('#/users', '☺', 'Users', 'users') : ''}
      <div class="sec">Help</div>${nav('#/guide', '?', 'Guide', 'guide')}
      <div class="orgcard"><b>How it works</b><br>The model drafts, code decides: every stage ends in a gate written in code, and only a passing gate publishes.</div>
    </div><div class="main" id="main">${inner}</div></div>`;
}

let renderSeq = 0;
async function render(): Promise<void> {
  if (!S.me) return renderLogin();
  clearInterval(S.poll);
  const seq = ++renderSeq;
  const h = location.hash || '#/';
  const parts = h.slice(2).split('?')[0].split('/').filter(Boolean);
  let view: View;
  let active = 'home';
  try {
    if (!parts.length) view = await homeView();
    else if (parts[0] === 'connections') (view = await connectionsView()), (active = 'connections');
    else if (parts[0] === 'users') (view = await usersView()), (active = 'users');
    else if (parts[0] === 'guide') (view = guideView()), (active = 'guide');
    else if (parts[0] === 'kb' && parts[2] === 'run') view = await runView(parts[1], parts[3]);
    else if (parts[0] === 'kb' && parts[2] === 'page') view = await pageView(parts[1], parts[3]);
    else if (parts[0] === 'kb') view = await kbView(parts[1], parts[2] ?? 'overview');
    else view = { html: '<div class="empty">Not found.</div>' };
  } catch (e) {
    if ((e as ApiError).status === 401) return;
    view = { html: `<div class="card"><h2>Something went wrong</h2><p class="sub">${esc((e as Error).message)}</p></div>` };
  }
  if (seq !== renderSeq) return;
  $('#app')!.innerHTML = shell(active, view.html);
  view.after?.();
}

// ---------------------------------------------------------------- guide
/** The user guide (docs/GUIDE.md, bundled at build time), with a contents list built from its sections. */
function guideView(): View {
  document.title = 'Guide — Forge Wiki';
  const body = GUIDE.replace(/^# .*\n/, '');
  const secs = [...body.matchAll(/^## (.*)$/gm)].map((m) => m[1]);
  return {
    html: `<h1>Forge Wiki guide</h1><div class="sub">Every feature in simple words, and how to use it.</div>
      <div class="guide"><div class="card toc">${secs.map((t, i) => `<a data-act="guideJump" data-i="${i}">${esc(t)}</a>`).join('')}</div>
      <div class="card md" id="guideBody">${markdown(body)}</div></div>`,
  };
}

// ---------------------------------------------------------------- home
async function homeView(): Promise<View> {
  document.title = 'Forge Wiki';
  const kbs: Any[] = await get('/api/kbs');
  const card = (k: Any) => {
    const colour = k.platform === 'salesforce' ? '#2f6fde' : k.platform === 'dotnet' ? '#7a4fd6' : '#138a8a';
    return `<div class="card portcard" data-go="#/kb/${esc(k.id)}">
      <div class="hd"><div style="display:flex;gap:10px;align-items:center"><div class="ini" style="background:${colour}">${esc(k.name.slice(0, 2).toUpperCase())}</div><div><b>${esc(k.name)}</b><div class="sub small">${esc(k.product)} · ${k.scope === 'module' ? `module: ${esc(k.modules[0] ?? '')}` : `${k.modules.length} module(s)`}</div></div></div><span class="tag">${esc(PLATFORM[k.platform] ?? k.platform)}</span></div>
      <div class="mini"><div><b>${num(k.sources)}</b>sources</div><div><b>${num(k.pages)}</b>pages</div><div><b>${k.lastRun ? runStatus(k.lastRun.status) : '—'}</b>last wave</div></div>
      ${k.expert ? `<div style="margin:6px 0">${expertBadge(k)}</div>` : ''}
      <div class="dots">${STAGES.map((s) => `<span class="dot ${k.stages?.[s.n] === 'PASS' ? 'ok' : k.stages?.[s.n] === 'PASS_WITH_GAPS' ? 'gap' : k.stages?.[s.n] ? 'bad' : ''}" title="Stage ${s.n} ${s.name}: ${esc(k.stages?.[s.n] ?? 'not run')}">${s.n}</span>`).join('')}</div>
    </div>`;
  };
  return {
    html: `<div class="split"><div><h1>Knowledge bases</h1><div class="sub">One per product, or one per module of a product. Add documents, web guides, Confluence spaces and Jira issues; Forge Wiki builds and checks the wiki.</div></div>
      ${can('editor') ? '<button class="btn pri" data-act="newKb">New knowledge base</button>' : ''}</div>
      <div class="grid g3" style="margin-top:14px">${kbs.map(card).join('') || '<div class="empty">No knowledge bases yet.</div>'}</div>`,
  };
}

// ---------------------------------------------------------------- knowledge base
const TABS: [string, string][] = [
  ['overview', 'Overview'],
  ['sources', 'Sources'],
  ['pages', 'Pages'],
  ['graph', 'Knowledge graph'],
  ['deep', 'Deep'],
  ['expert', 'Expert'],
  ['ask', 'Ask'],
  ['review', 'Review'],
  ['waves', 'Waves'],
  ['versions', 'Versions'],
];
async function kbView(id: string, tab: string): Promise<View> {
  const kb = await get(`/api/kbs/${id}`);
  document.title = `${kb.name} — Forge Wiki`;
  const head = `<div class="split"><div><div class="sub small"><a data-go="#/">Knowledge bases</a> ›</div><h1>${esc(kb.name)}</h1>
    <div class="sub">${esc(kb.product)} · ${esc(PLATFORM[kb.platform])} · ${kb.scope === 'module' ? `module ${esc(kb.modules[0])}` : `${kb.modules.length} module(s): ${esc(kb.modules.join(', '))}`}${kb.clients?.length ? ` · client customisations: ${esc(kb.clients.join(', '))}` : ''}</div></div>
    <div class="toolbar">${expertBadge(kb)}${grounding(kb)}${can('editor') ? `<button class="btn pri" data-act="startRun" data-kb="${esc(id)}">Run all stages</button>` : ''}</div></div>
    <div class="tabs">${TABS.map(([k, l]) => `<button class="${k === tab ? 'on' : ''}" data-go="#/kb/${esc(id)}/${k}">${esc(l)}</button>`).join('')}</div>`;
  let body: View;
  if (tab === 'sources') body = sourcesTab(kb);
  else if (tab === 'pages') body = await pagesTab(kb);
  else if (tab === 'graph') body = await graphTab(kb);
  else if (tab === 'review') body = await reviewTab(kb);
  else if (tab === 'ask') body = await askTab(kb);
  else if (tab === 'deep') body = await deepTab(kb);
  else if (tab === 'expert') body = await expertTab(kb);
  else if (tab === 'waves') body = wavesTab(kb);
  else if (tab === 'versions') body = await versionsTab(kb);
  else body = await overviewTab(kb);
  return { html: head + body.html, after: body.after };
}

async function overviewTab(kb: Any): Promise<View> {
  const conns: Any[] = can('editor') ? await get('/api/connections') : [];
  const running = kb.runs.find((r: Any) => r.status === 'running' || r.status === 'queued');
  const last = kb.runs[0];
  const usage = kb.usage;
  return {
    html: `${stageRail(kb)}
    ${kb.pendingNotes ? `<div class="note" style="margin-top:14px"><b>${num(kb.pendingNotes)} release note${kb.pendingNotes === 1 ? '' : 's'}</b> arrived since the last wave (sent after deployments). They are not in the wiki yet: run all stages, then promote a new version. <a data-go="#/kb/${esc(kb.id)}/sources">See them</a></div>` : ''}
    <div class="grid g4" style="margin-top:14px">
      <div class="card kpi"><div class="n">${num(kb.sourceList.filter((s: Any) => !s.retired).length)}</div><div class="l">sources</div></div>
      <div class="card kpi"><div class="n">${num(kb.pages)}</div><div class="l">pages</div></div>
      <div class="card kpi"><div class="n">${num(kb.runs.length)}</div><div class="l">waves</div></div>
      <div class="card kpi"><div class="n">${num(usage.used)}</div><div class="l">model tokens this month of ${num(usage.limit)}</div><div class="budget"><i style="width:${Math.min(100, (usage.used / Math.max(1, usage.limit)) * 100)}%"></i></div></div>
    </div>
    <div class="grid g2" style="margin-top:14px">
      <div class="card"><h2>Latest wave</h2>${last ? `<div class="kv"><div>Wave</div><div><a data-go="#/kb/${esc(kb.id)}/run/${esc(last.id)}">${esc(last.id)}</a></div><div>Status</div><div>${runStatus(last.status)}</div><div>Started</div><div>${when(last.createdAt)} by ${esc(last.createdBy)}</div><div>Stage 1 gate</div><div>${verdict(last.gates['1'])}</div><div>Stage 2 gate</div><div>${verdict(last.gates['2'])}</div><div>Stage 3 gate</div><div>${verdict(last.gates['3'])}</div><div>Stage 4 gate</div><div>${verdict(last.gates['4'])}</div><div>Stage 5 gate</div><div>${verdict(last.gates['5'])}</div></div>${running ? `<p><button class="btn pri" data-go="#/kb/${esc(kb.id)}/run/${esc(running.id)}">Watch it run</button></p>` : ''}` : '<div class="empty">No wave yet. Add sources, then run all stages.</div>'}</div>
      <div class="card"><h2>What the stages mean</h2><div class="steps">
        ${STAGES.map((s) => `<div class="step ${kb.stages?.[s.n] ? 'done' : ''}"><div class="n">${s.n}</div><div><b>${esc(s.name)}</b> <span class="sub small">${esc(['Sources → verified claims → cited pages', 'Typed links between pages; one hub per module', 'Glossary, enriched thin pages, playbook per module, named gaps', 'Structure maps, live check, coverage matrix, dependencies, negative cases', 'Object families, issue router, trial questions with a blind review, prompt pack, expert badge'][s.n - 1])}</span></div></div>`).join('')}
      </div></div>
    </div>
    ${liveCard(kb, conns)}`,
  };
}

function liveCard(kb: Any, conns: Any[]): string {
  const g = kb.grounding ?? { kind: 'none' };
  const sfc = conns.filter((c) => c.kind === 'salesforce');
  const cur = g.kind === 'salesforce' ? `Salesforce org: <b>${esc(conns.find((c) => c.id === g.connectionId)?.name ?? 'a saved connection')}</b> (read-only)` : g.kind === 'schema' ? `Schema file <b>${esc(g.fileName)}</b>, uploaded ${when(g.uploadedAt)}` : kb.platform === 'other' ? 'None: this product has no live system Forge Wiki can read.' : 'None set.';
  return `<div class="card" style="margin-top:14px"><div class="split"><h2>Live check</h2>${grounding(kb)}</div>
    <p>${cur}</p><p class="sub small">Stage 4 compares the structure the documents describe (objects, fields, links, record types, value lists, named jobs) with the real system. It reads structure only, never records, and never writes. Without a live check, every page and answer says it is documentation only.</p>
    ${can('editor') ? `<form data-form="grounding" data-kb="${esc(kb.id)}" class="liveform">
      <label class="opt"><input type="radio" name="kind" value="none" ${g.kind === 'none' ? 'checked' : ''}> No live check</label>
      <label class="opt"><input type="radio" name="kind" value="salesforce" ${g.kind === 'salesforce' ? 'checked' : ''}> Salesforce org <select class="i" name="connectionId">${sfc.map((c) => `<option value="${esc(c.id)}" ${g.connectionId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('') || '<option value="">no Salesforce connection yet</option>'}</select></label>
      <label class="opt"><input type="radio" name="kind" value="schema" ${g.kind === 'schema' ? 'checked' : ''}> Schema file (.sql DDL from SQL Server, PostgreSQL or Oracle, or a .json object export) <input type="file" name="schema" accept=".sql,.ddl,.json,.txt"></label>
      <div class="err" id="formErr"></div><div class="toolbar"><button class="btn pri">Save live check</button>${sfc.length ? '' : '<span class="sub small">An administrator adds Salesforce orgs under Connections.</span>'}</div></form>` : ''}</div>`;
}

const AUTH: Record<string, string> = { official: 'Official documentation', internal: 'Internal notes (Confluence)', tickets: 'Implementation work (Jira)', notes: 'Personal notes' };
function sourcesTab(kb: Any): View {
  const rows = kb.sourceList
    .map(
      (s: Any) => `<tr class="${s.retired ? 'sub' : ''}"><td><span class="tag ${s.kind === 'file' ? 'blue' : s.kind === 'url' ? 'violet' : s.kind === 'confluence' ? 'green' : 'amber'}">${esc({ file: 'File', url: 'Web', confluence: 'Confluence', jira: 'Jira' }[s.kind as string])}</span>${s.origin ? ` <span class="tag amber" title="${esc(`Sent by ${s.origin.tool} as ${s.origin.ref}`)}">release note</span>` : ''}${s.client ? ` <span class="tag violet" title="A client's customisation, not the standard product">${esc(s.client)}</span>` : ''}</td>
      <td><b>${esc(s.label)}</b><div class="sub small">${esc(s.kind === 'file' ? `${s.fileName} · ${Math.round(s.size / 1024)} KB` : s.kind === 'url' ? `${s.url} · depth ${s.maxDepth}` : s.kind === 'confluence' ? `pages ${s.rootIds.join(', ')} · spaces ${s.spaces.join(', ') || 'any'} · depth ${s.maxDepth}` : s.jql)}</div></td>
      <td>${esc(s.module)}</td><td>${esc(AUTH[s.authority] ?? s.authority)}</td><td class="small">${when(s.addedAt)}</td>
      <td>${can('editor') ? `<button class="btn" data-act="retire" data-kb="${esc(kb.id)}" data-id="${esc(s.id)}" data-v="${s.retired ? 'false' : 'true'}">${s.retired ? 'Use again' : 'Retire'}</button>` : ''}</td></tr>`,
    )
    .join('');
  return {
    html: `<div class="split"><div class="sub">Sources are kept forever. A new wave uses every source that is not retired; unchanged documents are reused, not processed again.</div>
      ${can('editor') ? `<div class="toolbar"><button class="btn pri" data-act="addSource" data-kb="${esc(kb.id)}" data-kind="file">Add files</button><button class="btn" data-act="addSource" data-kb="${esc(kb.id)}" data-kind="url">Add web guide</button><button class="btn" data-act="addSource" data-kb="${esc(kb.id)}" data-kind="confluence">Add Confluence</button><button class="btn" data-act="addSource" data-kb="${esc(kb.id)}" data-kind="jira">Add Jira</button></div>` : ''}</div>
      <div class="card" style="padding:0"><table><tr><th>Kind</th><th>Source</th><th>Module</th><th>Authority</th><th>Added</th><th></th></tr>${rows || '<tr><td colspan="6" class="empty">No sources yet.</td></tr>'}</table></div>`,
  };
}

function wavesTab(kb: Any): View {
  return {
    html: `<div class="card" style="padding:0"><table><tr><th>Wave</th><th>Status</th><th>Stage 1</th><th>Stage 2</th><th>Stage 3</th><th>Stage 4</th><th>Stage 5</th><th>Model</th><th>Started</th></tr>
    ${kb.runs.map((r: Any) => `<tr class="click" data-go="#/kb/${esc(kb.id)}/run/${esc(r.id)}"><td class="mono">${esc(r.id)}</td><td>${runStatus(r.status)}</td><td>${verdict(r.gates['1'])}</td><td>${verdict(r.gates['2'])}</td><td>${verdict(r.gates['3'])}</td><td>${verdict(r.gates['4'])}</td><td>${verdict(r.gates['5'])}</td><td>${esc(r.provider)}</td><td>${when(r.createdAt)} · ${esc(r.createdBy)}</td></tr>`).join('') || '<tr><td colspan="9" class="empty">No waves yet.</td></tr>'}</table></div>`,
  };
}

// ---------------------------------------------------------------- run view
async function runView(kbId: string, runId: string): Promise<View> {
  if (!S.steps.length) S.steps = await get('/api/steps');
  const d = await get(`/api/kbs/${kbId}/runs/${runId}`);
  document.title = `Wave ${runId} — Forge Wiki`;
  const html = `<div class="sub small"><a data-go="#/">Knowledge bases</a> › <a data-go="#/kb/${esc(kbId)}">${esc(kbId)}</a> › wave</div>
    <div id="runBody">${runBody(kbId, d)}</div>`;
  return {
    html,
    after: () => {
      const live = () => ['running', 'queued'].includes(d.run.status);
      if (!live()) return;
      S.poll = window.setInterval(async () => {
        try {
          const n = await get(`/api/kbs/${kbId}/runs/${runId}`);
          const el = $('#runBody');
          if (!el) return clearInterval(S.poll);
          el.innerHTML = runBody(kbId, n);
          if (!['running', 'queued'].includes(n.run.status)) {
            clearInterval(S.poll);
            toast(n.run.status === 'done' ? 'Wave finished.' : `Wave ${n.run.status}.`, n.run.status === 'done' ? 'ok' : 'err');
          }
        } catch {
          clearInterval(S.poll);
        }
      }, 1200);
    },
  };
}

const ICON: Record<string, string> = { pending: '○', running: '◐', done: '●', failed: '✕', skipped: '–' };
function runBody(kbId: string, d: Any): string {
  const r = d.run;
  const cur = S.steps.find((s) => r.steps[s.id]?.status === 'running');
  const stageBlock = (n: number) => {
    const steps = S.steps.filter((s) => s.stage === n && r.steps[s.id]);
    if (!steps.length) return '';
    const g = d.gateDetails[n];
    return `<div class="card stagecard"><div class="split"><h2>Stage ${n} · ${esc(STAGES[n - 1].name)}</h2>${verdict(r.gates[String(n)])}</div>
      <div class="steplist">${steps
        .map((s) => {
          const st = r.steps[s.id];
          return `<div class="stp ${st.status}"><div class="ic">${ICON[st.status]}</div><div class="bd"><div><b>${esc(s.id)} · ${esc(s.title)}</b>${st.status === 'running' ? ' <span class="tag blue">working</span>' : ''}</div><div class="sub small">${esc(st.summary ?? st.error ?? s.about)}</div></div></div>`;
        })
        .join('')}</div>
      ${g ? `<details class="gate" ${g.verdict !== 'PASS' ? 'open' : ''}><summary>Gate checks (${g.checks.filter((c: Any) => c.ok).length}/${g.checks.length} passed)${g.snapshotHash ? ` · <span class="mono">${esc(g.snapshotHash.slice(0, 12))}</span>` : ''}</summary>${g.checks.map((c: Any) => `<div class="check"><span class="${c.ok ? 'ok' : c.severity === 'gap' ? 'gp' : 'no'}">${c.ok ? '✓' : c.severity === 'gap' ? '!' : '✕'}</span><div><b>${esc(c.label)}</b> <span class="sub small">${esc(c.detail)}</span>${!c.ok && c.items?.length ? `<ul class="small">${c.items.slice(0, 8).map((x: string) => `<li>${esc(x)}</li>`).join('')}${c.items.length > 8 ? `<li class="sub">… ${c.items.length - 8} more</li>` : ''}</ul>` : ''}</div></div>`).join('')}</details>` : ''}
    </div>`;
  };
  const lanes = cur ? r.steps[cur.id].lanes : null;
  return `<div class="split"><div><h1>Wave <span class="mono" style="font-size:16px">${esc(r.id)}</span></h1><div class="sub">${runStatus(r.status)} · started ${when(r.createdAt)} by ${esc(r.createdBy)} · model: ${esc(r.provider)}${r.manifestHash ? ` · manifest <span class="mono">${esc(r.manifestHash.slice(0, 12))}</span>` : ''}</div>${r.error ? `<div class="note" style="margin-top:8px;color:var(--red)">${esc(r.error)}</div>` : ''}</div>
    <div class="toolbar">${can('editor') && ['running', 'queued'].includes(r.status) ? `<button class="btn" data-act="pauseRun" data-kb="${esc(kbId)}" data-run="${esc(r.id)}">Pause</button>` : ''}${can('editor') && ['paused', 'failed', 'blocked'].includes(r.status) ? `<button class="btn pri" data-act="resumeRun" data-kb="${esc(kbId)}" data-run="${esc(r.id)}">Resume</button>` : ''}${r.status === 'done' ? `<button class="btn pri" data-go="#/kb/${esc(kbId)}/graph">Open the knowledge graph</button><button class="btn" data-go="#/kb/${esc(kbId)}/pages">Read the pages</button><button class="btn" data-go="#/kb/${esc(kbId)}/expert">Open the expert view</button><button class="btn" data-go="#/kb/${esc(kbId)}/deep">Open the deep view</button><button class="btn" data-go="#/kb/${esc(kbId)}/ask">Ask the wiki</button>` : ''}</div></div>
    ${cur && lanes?.length ? `<div class="card" style="margin-top:12px"><h2>Now: ${esc(cur.id)} · ${esc(cur.title)} <span class="sub small">— ${lanes.length} sub-agent lane(s)</span></h2><div class="lanes2">${lanes.map((l: Any) => `<div class="ln ${l.status}"><div class="t">${esc(l.name)}</div><div class="sub small">${esc(l.detail ?? l.status)}</div></div>`).join('')}</div></div>` : ''}
    <div class="grid g2" style="margin-top:12px"><div class="stack">${stageBlock(1)}${stageBlock(5)}</div><div class="stack">${stageBlock(2)}${stageBlock(3)}${stageBlock(4)}</div></div>
    <div class="card" style="margin-top:12px"><h2>Log</h2><div class="log">${d.events
      .slice()
      .reverse()
      .map((e: Any) => `<div><span class="sub">${esc(e.at.slice(11, 19))}</span> ${esc(e.kind.replace(/_/g, ' '))}${e.step ? ` <b>${esc(e.step)}</b>` : ''}${e.summary ? ` — ${esc(e.summary)}` : ''}${e.error ? ` — <span style="color:var(--red)">${esc(e.error)}</span>` : ''}</div>`)
      .join('')}</div></div>`;
}

// ---------------------------------------------------------------- pages
/** Renders a map document (playbook, glossary) whose citations are footnote definitions in the file itself. */
function mapDoc(md: string): string {
  const defs = new Map([...md.matchAll(/^\[\^([A-Za-z0-9_-]+)\]:\s*(.*)$/gm)].map((m) => [m[1], m[2]]));
  const order: string[] = [];
  const fn = (id: string) => {
    if (!order.includes(id)) order.push(id);
    return `<sup class="fn" title="${esc(defs.get(id) ?? id)}">${order.indexOf(id) + 1}</sup>`;
  };
  const html = markdown(md.replace(/\n\[\^[^\]]+\]:.*$/gm, ''), fn);
  return `${html}${order.length ? `<details class="gate"><summary>Sources (${order.length})</summary><ol class="srcs">${order.map((id) => `<li>${esc(defs.get(id) ?? '')}</li>`).join('')}</ol></details>` : ''}`;
}

async function pagesTab(kb: Any): Promise<View> {
  const [pages, hubs, map] = await Promise.all([get(`/api/kbs/${kb.id}/pages`), get(`/api/kbs/${kb.id}/hubs`), get(`/api/kbs/${kb.id}/map`)]);
  if (!pages.length) return { html: '<div class="empty">No pages yet. Run stages 1–3.</div>' };
  if (!hubs.length) return { html: `<div class="card"><table><tr><th>Page</th><th>Module</th><th>Claims</th></tr>${pages.map((p: Any) => `<tr class="click" data-act="openPage" data-page="${esc(p.id)}"><td>${esc(p.title)}</td><td>${esc(p.module)}</td><td>${p.claims}</td></tr>`).join('')}</table></div>` };
  const mods: string[] = hubs.map((h: Any) => h.module);
  const want = new URLSearchParams(location.hash.split('?')[1] ?? '').get('m');
  const cur = mods.includes(want ?? '') ? want! : mods[0];
  const hub = hubs.find((h: Any) => h.module === cur);
  const pb = map.playbooks.find((x: Any) => x.module === cur);
  const gl = map.glossaries.find((x: Any) => x.module === cur);
  return {
    html: `<div class="split"><div class="sub">Start at the module hub and open only the pages you need. The playbook and glossary are built from the same verified claims.</div>
      <div class="toolbar">${hubs.map((h: Any) => `<button class="chip2 ${h.module === cur ? 'on' : ''}" data-go="#/kb/${esc(kb.id)}/pages?m=${esc(h.module)}">${esc(h.markdown.split('\n')[0].replace(/^# | — hub$/g, ''))}</button>`).join('')}</div></div>
      <div class="grid g2" style="margin-top:10px"><div class="card md hub">${markdown(hub.markdown)}</div>
      <div class="card md">${pb ? mapDoc(pb.markdown) : '<div class="empty">No playbook yet: stage 3 writes it.</div>'}</div></div>
      ${gl ? `<div class="card md" style="margin-top:12px">${mapDoc(gl.markdown)}</div>` : ''}
      ${(map.clients ?? []).map((c: Any) => `<details class="card md" style="margin-top:12px"><summary><b>${esc(c.markdown.split('\n')[0].replace(/^# /, ''))}</b> <span class="sub small">· applies to that client only</span></summary>${mapDoc(c.markdown.replace(/^# .*\n/, ''))}</details>`).join('')}`,
  };
}

// ---------------------------------------------------------------- ask
const CONF: Record<string, string> = { high: 'green', medium: 'amber', low: 'red' };
function answerCard(kbId: string, a: Any, open = true): string {
  const order: string[] = [];
  const cit = new Map<string, Any>(a.citations.map((c: Any) => [c.id, c]));
  const fn = (id: string) => {
    if (!order.includes(id)) order.push(id);
    const c = cit.get(id);
    return `<sup class="fn ${c?.disputed ? 'cond' : ''}" title="${esc(c ? `"${c.quote}" — ${c.source}` : id)}">${order.indexOf(id) + 1}</sup>`;
  };
  const list = (items: string[], ordered = false) => (items.length ? `<${ordered ? 'ol' : 'ul'}>${items.map((x) => `<li>${inline(x, fn)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>` : '');
  const fb = a.feedback;
  const body = `<p class="short">${inline(a.answer.short, fn)}</p>
    ${a.answer.steps.length ? `<h3>Steps</h3>${list(a.answer.steps, true)}` : ''}
    ${a.answer.verify.length ? `<h3>How to check it</h3>${list(a.answer.verify)}` : ''}
    ${a.answer.caveats.length ? `<h3>Caveats</h3>${list(a.answer.caveats)}` : ''}
    ${a.answer.unknown.length ? `<h3>What the wiki does not know</h3>${list(a.answer.unknown)}` : ''}
    ${order.length ? `<h3>Sources</h3><ol class="srcs">${order.map((id) => { const c = cit.get(id); return `<li><span class="sub">"${esc(c?.quote ?? '')}"</span> — ${esc(c?.source ?? '')} · <a data-act="openPage" data-page="${esc(c?.page ?? '')}">${esc(c?.pageTitle ?? '')}</a></li>`; }).join('')}</ol>` : ''}
    <details class="gate"><summary>How it was answered</summary><div class="small">Routed to the <b>${esc(a.route.module)}</b> hub, then read ${a.route.pages.length} page(s):</div><ul class="small">${a.route.pages.map((p: Any) => `<li><a data-act="openPage" data-page="${esc(p.id)}">${esc(p.title)}</a> <span class="sub">— ${esc(p.why)}${p.score ? `, score ${p.score}` : ''}</span></li>`).join('')}</ul>
      <div class="small">${a.checks.evidence} verified claim(s) given to the ${a.provider === 'demo' ? 'demo stand-in' : 'model'}; ${a.checks.grounded} cited in the answer; ${a.checks.removed.length} line(s) removed by the citation check.</div>${a.checks.removed.length ? `<ul class="small sub">${a.checks.removed.map((r: string) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}</details>
    <div class="toolbar fbrow">${fb ? `<span class="tag ${fb.verdict === 'right' ? 'green' : fb.verdict === 'partly' ? 'amber' : 'red'}">marked ${esc(fb.verdict)} by ${esc(fb.by)}</span>${fb.note ? ` <span class="sub small">${esc(fb.note)}</span>` : ''}` : `<span class="sub small">Is this answer right?</span><input class="i" id="fbn-${esc(a.id)}" placeholder="Note (optional)" style="flex:1;min-width:140px">${['right', 'partly', 'wrong'].map((v) => `<button class="btn ${v === 'right' ? 'ok' : v === 'wrong' ? 'danger' : ''}" data-act="feedback" data-kb="${esc(kbId)}" data-id="${esc(a.id)}" data-v="${v}">${v === 'right' ? 'Right' : v === 'partly' ? 'Partly' : 'Wrong'}</button>`).join('')}`}</div>`;
  return `<details class="card answer" ${open ? 'open' : ''}><summary><b>${esc(a.question)}</b> <span class="tag ${CONF[a.confidence]}">${esc(a.confidence)} confidence</span>${a.client ? ` <span class="tag violet">for ${esc(a.client)}</span>` : ''} <span class="sub small">${when(a.at)} · ${esc(a.user)}</span></summary>${body}</details>`;
}

async function askTab(kb: Any): Promise<View> {
  const [asks, pages]: [Any[], Any[]] = await Promise.all([get(`/api/kbs/${kb.id}/asks`), get(`/api/kbs/${kb.id}/pages`)]);
  const marked = asks.filter((a) => a.feedback);
  const n = (v: string) => marked.filter((a) => a.feedback.verdict === v).length;
  // Starter questions from the richest live pages.
  const ideas = pages
    .filter((p) => p.activeRevision && p.kind === 'concept')
    .sort((a, b) => b.claims - a.claims)
    .slice(0, 3)
    .map((p) => `What should I know about ${p.title.toLowerCase()}?`);
  return {
    html: `<div class="grid askgrid"><div>
      <form class="card" data-form="ask" data-kb="${esc(kb.id)}"><h2>Ask the wiki</h2><div class="sub small">Answers use only verified claims from the live pages, with a source for every statement. Mark each answer right, partly or wrong: that is how you test the wiki.</div>
        <textarea class="i" name="question" required placeholder="e.g. How do I add attendees to an event?" style="min-height:70px;margin-top:8px"></textarea>
        ${kb.clients?.length ? `<label class="small" style="display:block;margin-top:6px">Answer for <select class="i" name="client" style="width:auto;display:inline-block"><option value="">the standard product</option>${kb.clients.map((c: string) => `<option value="${esc(c)}">${esc(c)} (standard product + its customisations)</option>`).join('')}</select></label>` : ''}
        <div class="toolbar" style="justify-content:space-between"><div class="toolbar">${ideas.map((q) => `<button type="button" class="chip2" data-act="askIdea" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div><button class="btn pri">Ask</button></div></form>
      <div id="answer"></div>
      <h2 style="margin-top:16px">Earlier questions</h2>${asks.map((a) => answerCard(kb.id, a, false)).join('') || '<div class="empty">No questions yet.</div>'}</div>
      <div><div class="card"><h2>Test score</h2><div class="kv"><div>Questions</div><div>${asks.length}</div><div>Marked</div><div>${marked.length}</div><div>Right</div><div>${n('right')}</div><div>Partly</div><div>${n('partly')}</div><div>Wrong</div><div>${n('wrong')}</div></div>
        ${marked.length ? `<div class="budget" style="margin-top:8px"><i style="width:${Math.round(((n('right') + n('partly') / 2) / marked.length) * 100)}%"></i></div><div class="sub small">${Math.round(((n('right') + n('partly') / 2) / marked.length) * 100)}% accuracy (partly counts half)</div>` : '<div class="sub small" style="margin-top:6px">Mark answers to see the accuracy.</div>'}</div>
        <div class="card" style="margin-top:12px"><h2>How it answers</h2><div class="steps"><div class="step"><div class="n">1</div><div>Finds the module hub that matches the question best.</div></div><div class="step"><div class="n">2</div><div>Reads only that hub's best pages, plus strong matches and linked pages.</div></div><div class="step"><div class="n">3</div><div>Drafts from the verified claims on those pages.</div></div><div class="step"><div class="n">4</div><div>Code removes every line without a valid source, and says what the wiki does not know.</div></div></div></div></div></div>`,
  };
}

// ---------------------------------------------------------------- deep (stage 4)
const LIVE: Record<string, [string, string]> = { evidenced: ['green', 'confirmed'], missing: ['red', 'missing'], mismatch: ['amber', 'different'], not_checked: ['', 'not checked'], not_applicable: ['', 'n/a'] };
const liveTag = (s: string) => `<span class="tag ${LIVE[s]?.[0] ?? ''}">${esc(LIVE[s]?.[1] ?? s)}</span>`;
const PLANE: Record<string, [string, string]> = { docs: ['Documents', 'Pages with enough verified claims'], structure: ['Structure', 'Objects with fields, links or record types mapped'], ui: ['Screens', 'Pages with steps or screenshots'], live: ['Live system', 'Structural facts confirmed in the real system'] };
const PSTAT: Record<string, string> = { proven: 'green', partial: 'amber', unproven: 'red', not_applicable: '' };

async function deepTab(kb: Any): Promise<View> {
  const d = await get(`/api/kbs/${kb.id}/deep`);
  if (!d.active) return { html: '<div class="empty">No deep pass yet. Run stages 1–4: stage 4 maps the structure, checks it against the live system if one is set, and scores every view.</div>' };
  const label = new Map<string, string>((d.deps?.nodes ?? []).map((n: Any) => [n.id, n.label]));
  const kindOf = new Map<string, string>((d.deps?.nodes ?? []).map((n: Any) => [n.id, n.kind]));
  const planes = Object.entries(d.summary.planes as Record<string, Any>)
    .map(([k, v]) => `<div class="card plane"><div class="split"><b>${esc(PLANE[k][0])}</b><span class="tag ${PSTAT[v.status]}">${esc(v.status.replace('_', ' '))}</span></div><div class="n">${v.score === null ? '—' : `${v.score}%`}</div><div class="budget"><i style="width:${v.score ?? 0}%"></i></div><div class="sub small">${esc(v.detail)}</div><div class="sub small" style="margin-top:4px">${esc(PLANE[k][1])}</div></div>`)
    .join('');
  const order = ['mismatch', 'missing', 'evidenced', 'not_checked', 'not_applicable'];
  const facts = [...d.facts].sort((a: Any, b: Any) => order.indexOf(a.status) - order.indexOf(b.status));
  const live = d.live;
  const liveHtml = `<div class="card"><div class="split"><h2>Live check</h2>${live.adapter === 'none' ? '<span class="tag amber">not checked</span>' : `<span class="tag blue">${esc(live.system)}</span>`}</div>
    ${live.adapter === 'none' ? `<p>${esc(live.reason)}</p>` : `<div class="sub small">Snapshot ${when(live.takenAt)} · structure only, read-only · <span class="mono">${esc(String(live.snapshotHash ?? '').slice(0, 12))}</span></div>
    <div class="toolbar" style="margin:8px 0">${['evidenced', 'missing', 'mismatch', 'not_checked'].map((k) => `${liveTag(k)} <b>${num(live[k])}</b>`).join(' &nbsp; ')}</div>`}
    <div class="scrollbox"><table><tr><th>Status</th><th>What</th><th>Detail</th></tr>${facts.map((f: Any) => `<tr><td>${liveTag(f.status)}</td><td><b class="mono small">${esc(f.subject)}</b><div class="sub small">${esc(f.kind.replace('_', ' '))} · ${esc(f.module)}</div></td><td class="small">${esc(f.detail)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">Nothing structural is named in the claims.</td></tr>'}</table></div></div>`;
  const done = `<div class="card"><h2>Definition of done</h2><ul class="done">${d.scope.done.map((x: string) => `<li>${esc(x)}</li>`).join('')}</ul>
    <h3>Views in scope</h3><div class="kv">${Object.entries(d.scope.planes as Record<string, Any>).map(([k, v]) => `<div>${esc(PLANE[k][0])}</div><div>${v.applies ? '<span class="tag green">in scope</span>' : '<span class="tag">not in scope</span>'} <span class="sub small">${esc(v.reason)}</span></div>`).join('')}</div></div>`;
  const uiTag = (u: string) => (u === 'none' ? '<span class="sub">—</span>' : `<span class="tag violet">${esc(u)}</span>`);
  const cov = `<div class="card" style="margin-top:14px"><div class="split"><h2>Coverage matrix</h2><span class="sub small">${d.coverage.length} topic(s) · every row has a page or a named gap</span></div>
    <div class="scrollbox tall"><table><tr><th>Topic</th><th>Kind</th><th>Module</th><th>Documents</th><th>Structure</th><th>Screens</th><th>Live</th><th>Gaps</th></tr>
    ${d.coverage.map((r: Any) => `<tr${r.page ? ` class="click" data-act="openPage" data-page="${esc(r.page)}"` : ''}><td><b>${esc(r.topic)}</b></td><td class="small">${esc(r.kind)}</td><td class="small">${esc(r.module || '—')}</td><td>${r.docs ? `${r.docs} claim(s)` : '<span class="sub">—</span>'}</td><td>${r.structure || '<span class="sub">—</span>'}</td><td>${uiTag(r.ui)}</td><td>${liveTag(r.live)}</td><td>${r.gaps.length ? `<span class="tag amber">${r.gaps.length}</span>` : ''}</td></tr>`).join('')}</table></div></div>`;
  const want = new URLSearchParams(location.hash.split('?')[1] ?? '').get('m');
  const mods = d.structure.map((x: Any) => x.module);
  const cur = mods.includes(want ?? '') ? want : mods[0];
  const sm = d.structure.find((x: Any) => x.module === cur);
  const struct = `<div class="card"><div class="split"><h2>Structure map</h2><div class="toolbar">${d.structure.map((x: Any) => `<button class="chip2 ${x.module === cur ? 'on' : ''}" data-go="#/kb/${esc(kb.id)}/deep?m=${esc(x.module)}">${esc(x.markdown.split('\n')[0].replace(/^# | — structure map$/g, ''))}</button>`).join('')}</div></div><div class="md">${sm ? mapDoc(sm.markdown.replace(/^# .*\n/, '')) : ''}</div></div>`;
  const negMods = [...new Set<string>(d.negatives.map((n: Any) => n.module))];
  const neg = `<div class="card"><h2>Negative cases</h2><div class="sub small">What should happen when someone breaks a documented rule or limit, or hits a known issue. Each case leads to its page.</div>
    ${negMods.map((m) => `<h3>${esc(m)}</h3><ol class="negs">${d.negatives.filter((n: Any) => n.module === m).map((n: Any) => `<li><div>${esc(n.scenario)}</div><div class="sub small">Expected: ${esc(n.expected)} · <a data-act="openPage" data-page="${esc(n.page)}">source page</a> · <span class="tag">${esc(n.kind)}</span></div></li>`).join('')}</ol>`).join('') || '<div class="empty">No negative cases: the sources state no rules, limits or known issues.</div>'}
    ${d.gaps.filter((g: Any) => g.kind === 'few_negatives').map((g: Any) => `<div class="note">${esc(g.title)} — ${esc(g.detail)}</div>`).join('')}</div>`;
  const impact = Object.entries((d.deps?.impact ?? {}) as Record<string, string[]>)
    .filter(([id]) => ['object', 'field', 'automation'].includes(kindOf.get(id) ?? ''))
    .sort((a, b) => b[1].length - a[1].length);
  const uses = (id: string) => (d.deps?.edges ?? []).filter((e: Any) => e.from === id).map((e: Any) => `${e.type.replace('_', ' ')} ${label.get(e.to) ?? e.to}`);
  const dep = `<div class="card" style="margin-top:14px"><div class="split"><h2>Dependencies</h2><span class="sub small">${num(d.deps?.nodes?.length)} part(s), ${num(d.deps?.edges?.length)} link(s) · up to 3 steps back</span></div>
    <table><tr><th>Part</th><th>Links to</th><th>Affected if it changes</th></tr>${impact.map(([id, list]) => `<tr><td><b class="mono small">${esc(label.get(id) ?? id)}</b> <span class="tag">${esc(kindOf.get(id) ?? '')}</span></td><td class="small">${esc(uses(id).join(' · ') || '—')}</td><td class="small">${list.map((x) => (kindOf.get(x) === 'page' ? `<a data-act="openPage" data-page="${esc(x)}">${esc(label.get(x) ?? x)}</a>` : `<span class="mono">${esc(label.get(x) ?? x)}</span>`)).join(' · ')}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">No dependencies between objects, fields and pages were found.</td></tr>'}</table></div>`;
  return {
    html: `<div class="split"><div class="sub">Stage 4 ${verdict(d.active.verdict)} <span class="tag">${esc(d.active.badge.replace('_', ' ').toLowerCase())}</span> · wave <a data-go="#/kb/${esc(kb.id)}/run/${esc(d.active.wave)}" class="mono">${esc(d.active.wave)}</a> · built only from verified claims; the live check reads structure, never records.</div></div>
    <h2 style="margin-top:12px">All-sides summary</h2><div class="grid g4">${planes}</div>
    <div class="grid g2" style="margin-top:14px">${liveHtml}${done}</div>
    ${cov}
    <div class="grid g2" style="margin-top:14px">${struct}${neg}</div>
    ${dep}`,
  };
}

// ---------------------------------------------------------------- expert (stage 5)
const SCORE: Record<string, [string, string]> = { '1': ['green', 'right'], '0.5': ['amber', 'partly'], '0': ['red', 'wrong'] };
const SLOT_NAMES: [string, string][] = [['definition', 'Definition'], ['fields', 'Fields'], ['links', 'Links'], ['values', 'Values'], ['ui', 'Screens'], ['rules', 'Rules'], ['issues', 'Issues'], ['negatives', 'Negative cases'], ['live', 'Live']];

async function expertTab(kb: Any): Promise<View> {
  const d = await get(`/api/kbs/${kb.id}/expert`);
  if (!d.wave) return { html: '<div class="empty">No expert pass yet. Run all stages: stage 5 builds the issue router and prompt pack, and tests the wiki with trial questions scored by a blind reviewer.</div>' };
  const sc = d.score;
  const head = `<div class="grid g4">
    <div class="card kpi"><div class="n">${(sc.ratio * 10).toFixed(1)}<span class="sub" style="font-size:14px"> / 10</span></div><div class="l">trial score (blind review) · needs 9</div><div class="budget"><i style="width:${sc.ratio * 100}%;background:${sc.ratio >= 0.9 ? 'var(--sbx)' : 'var(--red)'}"></i></div></div>
    <div class="card kpi"><div class="n">${num(sc.right)} · ${num(sc.partly)} · ${num(sc.wrong)}</div><div class="l">right · partly · wrong of ${num(sc.questions)}</div></div>
    <div class="card kpi"><div class="n">${num(d.router.length)}</div><div class="l">known issues routed</div></div>
    <div class="card kpi"><div style="margin:6px 0">${d.active ? expertBadge({ expert: { badge: d.active.badge, score: d.active.score } }) : verdict(d.gate?.verdict)}</div><div class="l small">${esc(sc.live)}</div></div></div>`;
  const hist = d.history.length > 1 ? `<div class="card"><h2>Score by wave</h2><table><tr><th>Wave</th><th>Score</th><th>Gate</th></tr>${d.history.map((h: Any) => `<tr><td class="mono small">${esc(h.wave)}</td><td>${(h.score.ratio * 10).toFixed(1)} / 10 <span class="sub small">(${h.score.questions} q)</span></td><td>${verdict(h.gate)}</td></tr>`).join('')}</table></div>` : '';
  const trials = `<div class="card" style="margin-top:14px"><div class="split"><h2>Trial questions</h2><span class="sub small">Answered by the Ask agent; scored by a reviewer that sees only the question, the expected facts and the answer.</span></div>
    ${d.trials.map((t: Any) => `<details class="trial"><summary><span class="tag ${SCORE[String(t.score)][0]}">${SCORE[String(t.score)][1]}</span> ${esc(t.question)} <span class="sub small">· ${esc(t.module)}${t.origin === 'golden' ? ' · <b>golden</b> (marked right by a person)' : ''}</span></summary>
      <div class="trialbody"><div class="md">${markdown(t.answer.short)}</div>
      <div class="sub small">Reviewer: ${esc(t.note ?? t.review.reason)} · sources ${t.hit ? 'include the expected facts' : '<b>miss the expected facts</b>'} · routed to ${esc(t.routed)} · ${esc(t.confidence)} confidence</div></div></details>`).join('')}</div>`;
  const route = `<div class="card"><h2>Issue router</h2><form data-form="route" data-kb="${esc(kb.id)}"><textarea class="i" name="text" placeholder="Describe the problem, e.g. check-in does not work on the tablet" style="min-height:60px"></textarea><div class="toolbar"><button class="btn pri">Find the route</button></div></form><div id="routeOut"></div>
    <h3>Known issues</h3><ul class="small">${d.router.map((r: Any) => `<li><a data-act="openPage" data-page="${esc(r.page)}">${esc(r.title)}</a> <span class="sub">· ${esc(r.module)}${r.objects.length ? ` · ${r.objects.map((o: string) => esc(o)).join(', ')}` : ''}</span></li>`).join('') || '<li class="sub">No known issues: add resolved tickets as a source.</li>'}</ul></div>`;
  const fam = `<div class="card"><h2>Object families</h2><div class="sub small">Each slot is filled when a verified claim (or the live check) covers it.</div><div class="scrollbox"><table><tr><th>Family</th>${SLOT_NAMES.map(([, l]) => `<th class="small">${esc(l)}</th>`).join('')}<th>Filled</th></tr>
    ${d.families.map((f: Any) => `<tr><td><b class="mono small">${esc(f.name)}</b><div class="sub small">${esc(f.kind)} · ${esc(f.module)}</div></td>${SLOT_NAMES.map(([k]) => `<td title="${esc(f.slots[k].detail)}">${f.slots[k].filled ? '<span class="slot on">●</span>' : '<span class="slot">○</span>'}</td>`).join('')}<td><span class="tag ${f.completeness >= 75 ? 'green' : f.completeness >= 50 ? 'amber' : 'red'}">${f.completeness}%</span></td></tr>`).join('')}</table></div></div>`;
  const want = new URLSearchParams(location.hash.split('?')[1] ?? '').get('m');
  const mods = d.debug.map((x: Any) => x.module);
  const cur = mods.includes(want ?? '') ? want : mods[0];
  const chips = `<div class="toolbar">${d.debug.map((x: Any) => `<button class="chip2 ${x.module === cur ? 'on' : ''}" data-go="#/kb/${esc(kb.id)}/expert?m=${esc(x.module)}">${esc(x.markdown.split('\n')[0].replace(/^# | — debug playbook$/g, ''))}</button>`).join('')}</div>`;
  const dbg = d.debug.find((x: Any) => x.module === cur);
  const pr = d.prompts.find((x: Any) => x.module === cur);
  const docs = `<div class="split" style="margin-top:14px"><h2>Debug playbook and prompt pack</h2>${chips}</div><div class="grid g2"><div class="card md">${dbg ? mapDoc(dbg.markdown) : ''}</div><div class="card md">${pr ? mapDoc(pr.markdown) : ''}<div class="toolbar"><button class="btn" data-act="copyPrompt" data-m="${esc(cur ?? '')}">Copy as text</button></div></div></div>`;
  (window as Any).__prompts = d.prompts;
  return {
    html: `<div class="sub">Stage 5 ${verdict(d.gate?.verdict)} · wave <a class="mono" data-go="#/kb/${esc(kb.id)}/run/${esc(d.wave)}">${esc(d.wave)}</a>${d.active ? '' : ' · <b>not active</b>: the gate did not pass, open the wave to see why'}</div>
    <div style="margin-top:10px">${head}</div>${trials}
    <div class="grid g2" style="margin-top:14px">${route}${fam}</div>${hist ? `<div style="margin-top:14px">${hist}</div>` : ''}
    ${docs}`,
  };
}

// ---------------------------------------------------------------- versions and the knowledge pack
async function versionsTab(kb: Any): Promise<View> {
  const d = await get(`/api/kbs/${kb.id}/versions`);
  const want = new URLSearchParams(location.hash.split('?')[1] ?? '').get('v') ?? d.versions[0]?.version;
  const cur = want ? await get(`/api/kbs/${kb.id}/versions/${encodeURIComponent(want)}`).catch(() => null) : null;
  const promoteCard = can('admin')
    ? `<div class="card"><h2>Promote what is active now</h2><div class="sub small">Copies the active result of every stage into a new, unchangeable version: the knowledge pack that Forge Orgsmith and Forge Agent read. Only a version that passed its gates can be promoted.</div>
      <form data-form="promote" data-kb="${esc(kb.id)}" style="margin-top:8px"><input class="i" name="note" placeholder="Note for this version (optional), e.g. added the Q4 release notes"><label class="small" style="display:block;margin:6px 0"><input type="checkbox" name="major" value="1"> Major version (for example a new product release)</label><button class="btn pri">Promote</button></form></div>`
    : '';
  const list = `<div class="card" style="padding:0"><table><tr><th>Version</th><th>Promoted</th><th>Badge</th><th>Score</th><th>What changed</th><th></th></tr>
    ${d.versions.map((v: Any) => `<tr class="click ${v.version === want ? 'sel' : ''}" data-go="#/kb/${esc(kb.id)}/versions?v=${esc(v.version)}"><td><b class="mono">${esc(v.version)}</b>${v === d.versions[0] ? ' <span class="tag green">current</span>' : ''}</td><td>${when(v.promotedAt)} · ${esc(v.promotedBy)}${v.note ? `<div class="sub small">${esc(v.note)}</div>` : ''}</td><td>${v.badge ? `<span class="tag ${BADGE[v.badge]?.[0] ?? ''}">${esc(BADGE[v.badge]?.[1] ?? v.badge)}</span>` : '<span class="sub small">no expert pass</span>'}</td><td>${v.score === null ? '—' : `${(v.score * 10).toFixed(1)}/10`}</td><td class="small">${esc(v.summary)}</td><td><a class="btn small" href="/api/kbs/${esc(kb.id)}/versions/${esc(v.version)}/pack.zip" download>Download pack</a></td></tr>`).join('') || '<tr><td colspan="6" class="empty">No version yet. Run all stages, then promote.</td></tr>'}</table></div>`;
  const m = cur?.manifest;
  const detail = m
    ? `<div class="grid g2" style="margin-top:14px"><div class="card md">${markdown(cur.changesMarkdown)}</div>
      <div class="card"><h2>Version ${esc(m.version)}</h2><div class="kv"><div>Live state</div><div class="small">${esc(m.live.label)}</div><div>Pages</div><div>${num(m.counts.pages)} · ${num(m.counts.claims)} cited facts</div><div>Objects</div><div>${num(m.counts.objects)} object card(s)</div><div>Known issues</div><div>${num(m.counts.routes)} route(s) · ${num(m.counts.negatives)} negative case(s)</div><div>Differences</div><div>${num(m.counts.differences)} between documents and live system</div><div>Pack hash</div><div class="mono small">${esc(m.hash.slice(0, 16))}…</div></div></div></div>`
    : '';
  const base = `${location.origin}/api/pack/v1/${kb.id}`;
  const tokens = can('admin')
    ? `<div class="card" style="margin-top:14px"><h2>Agent access</h2><div class="sub small">Forge Orgsmith and Forge Agent read the current version through this read-only API while they investigate an incident or a change request. Each tool gets its own token; remove one to cut its access.</div>
      <table style="margin-top:8px">${d.tokens.map((t: Any) => `<tr><td><b>${esc(t.name)}</b> <span class="tag ${t.scope === 'notes' ? 'amber' : 'blue'}">${t.scope === 'notes' ? 'sends release notes' : 'reads the pack'}</span><div class="sub small">created ${when(t.createdAt)} by ${esc(t.createdBy)} · ${t.lastUsedAt ? `last used ${when(t.lastUsedAt)}` : 'never used'}</div></td><td><button class="btn small danger" data-act="revokeToken" data-kb="${esc(kb.id)}" data-id="${esc(t.id)}">Remove</button></td></tr>`).join('') || '<tr><td class="sub">No tokens yet.</td></tr>'}</table>
      <form data-form="token" data-kb="${esc(kb.id)}" class="toolbar" style="margin-top:8px"><input class="i" name="name" placeholder="Who uses it, e.g. Orgsmith production" required style="max-width:320px"><select class="i" name="scope" style="max-width:220px"><option value="read">Read the pack</option><option value="notes">Send release notes</option></select><button class="btn">Create token</button></form>
      <h3>Endpoints</h3><div class="small mono" style="line-height:1.7">${['manifest', 'search?q=…&amp;k=6', 'brief?text=…', 'object/{name}', 'route?text=…', 'differences', 'impact?names=Obj__c.Field__c,…', 'page/{id}'].map((e) => `GET ${esc(base)}/${e}`).join('<br>')}</div>
      <div class="small mono" style="line-height:1.7">POST ${esc(base)}/notes <span class="sub">{ ref, title, markdown, module?, tool?, system? } — with a release-notes token</span></div>
      <div class="sub small" style="margin-top:6px">Send <span class="mono">Authorization: Bearer &lt;token&gt;</span>. Add <span class="mono">?version=1.0</span> to read an older version. In Orgsmith: Admin › Settings › Wiki sources, kind "Forge Wiki pack", URL <span class="mono">${esc(base)}</span>.</div></div>`
    : '';
  return { html: `<div class="grid g2">${promoteCard || '<div></div>'}<div></div></div><div style="margin-top:14px">${list}</div>${detail}${tokens}` };
}

async function pageView(kbId: string, pageId: string): Promise<View> {
  const rev = new URLSearchParams(location.hash.split('?')[1] ?? '').get('rev');
  const d = await get(`/api/kbs/${kbId}/pages/${pageId}${rev ? `?rev=${encodeURIComponent(rev)}` : ''}`);
  document.title = `${d.page.title} — Forge Wiki`;
  const claims = new Map<string, Any>(d.claims.map((c: Any) => [c.id, c]));
  const order: string[] = [];
  const fn = (id: string) => {
    if (!order.includes(id)) order.push(id);
    const c = claims.get(id);
    const n = order.indexOf(id) + 1;
    const cls = c?.support?.status === 'conditional' ? 'cond' : '';
    return `<sup class="fn ${cls}" data-act="claim" data-id="${esc(id)}" title="${esc(c ? `"${c.quote}" — ${c.section?.docTitle ?? ''}` : id)}">${n}</sup>`;
  };
  const body = d.markdown.replace(/^---[\s\S]*?---\n/, '').replace(/\n\[\^[^\]]+\]:.*$/gm, '');
  const html = markdown(body, fn);
  const front = /^---\n([\s\S]*?)\n---/.exec(d.markdown)?.[1] ?? '';
  const evidence = /evidence: (.*)/.exec(front)?.[1] ?? '';
  const rel = d.related.filter((e: Any) => e.type !== 'parent' || e.dir === 'in');
  return {
    html: `<div class="sub small"><a data-go="#/">Knowledge bases</a> › <a data-go="#/kb/${esc(kbId)}/pages">${esc(kbId)}</a> › ${esc(d.page.module)}</div>
    <div class="compgrid" style="margin-top:8px"><div class="card md page">${html}
      <h3>Sources</h3><ol class="srcs">${order.map((id) => { const c = claims.get(id); return `<li id="fn-${esc(id)}"><span class="sub">"${esc(c?.quote ?? '')}"</span> — <b>${esc(c?.section?.sourceLabel ?? '')}</b> · ${esc([c?.section?.docTitle, ...(c?.section?.trail ?? [])].filter(Boolean).join(' › '))}${c?.support?.status === 'conditional' ? ` <span class="tag amber">${esc(c.support.condition ?? 'conditional')}</span>` : ''}</li>`; }).join('')}</ol></div>
    <div><div class="card"><h2>About this page</h2><div class="kv"><div>Module</div><div>${esc(d.page.module)}</div><div>Kind</div><div>${esc(d.page.kind)}</div><div>Evidence</div><div>${evidence === 'documentation-only' ? '<span class="tag amber">documentation only</span>' : '<span class="tag blue">documentation</span> <span class="sub small">live check: not run</span>'}</div><div>Claims cited</div><div>${order.length}</div><div>Revision</div><div><select class="i" data-act="rev" data-kb="${esc(kbId)}" data-page="${esc(pageId)}">${d.page.revisions.map((r: Any) => `<option value="${esc(r.id)}" ${r.id === d.revision ? 'selected' : ''}>${esc(r.id.slice(0, 8))} · ${esc(r.status)} · ${esc(r.wave.slice(2, 14))}</option>`).join('')}</select></div></div></div>
      <div class="card" style="margin-top:12px"><h2>Related</h2>${rel.length ? `<ul class="impact">${rel.map((e: Any) => `<li>${e.other.startsWith('module:') ? `<span class="sub">hub:</span> ${esc(e.label)}` : `<a data-act="openPage" data-page="${esc(e.other)}">${esc(e.label ?? e.other)}</a>`} <span class="tag ${e.type === 'contradicts' ? 'red' : ''}">${esc(e.type === 'parent' ? 'part of' : e.type.replace('_', ' '))}</span>${e.reason ? ` <span class="sub small">${esc(e.reason)}</span>` : ''}</li>`).join('')}</ul>` : '<div class="sub">No links yet (stage 2 builds them).</div>'}</div>
      <div class="card" style="margin-top:12px" id="claimBox"><h2>Claim</h2><div class="sub">Click a source number in the text to see the claim, its quote and where it came from.</div></div></div></div>`,
    after: () => {
      (window as Any).__claims = claims;
    },
  };
}

// ---------------------------------------------------------------- graph
async function graphTab(kb: Any): Promise<View> {
  const wave = new URLSearchParams(location.hash.split('?')[1] ?? '').get('wave');
  const d = await get(`/api/kbs/${kb.id}/graph${wave ? `?wave=${encodeURIComponent(wave)}` : ''}`);
  if (!d.graph) return { html: '<div class="empty">No active graph yet. Run stages 1–2: stage 2 builds it.</div>' };
  const g: GraphData = d.graph;
  const prevIdx = d.history.findIndex((h: Any) => h.wave === g.wave) - 1;
  const prev = prevIdx >= 0 ? d.history[prevIdx].wave : null;
  const counts = { module: 0, page: 0, entity: 0, gap: 0 } as Record<string, number>;
  for (const n of g.nodes) counts[n.kind]++;
  return {
    html: `<div class="kgwrap"><div class="kgsq" id="kgsq"><canvas id="kg"></canvas>
      <div class="gtools"><input class="kgsearch" id="kgq" placeholder="Find a page or object…">${['page', 'entity', 'gap'].map((k) => `<button class="chip on" data-act="kgFilter" data-k="${k}"><span class="sw kg-${k}"></span>${esc({ page: 'Pages', entity: 'Objects & terms', gap: 'Gaps' }[k]!)} ${counts[k]}</button>`).join('')}</div>
      <div class="gzoom"><button class="chip" data-act="kgZoom" data-z="1.25">＋</button><button class="chip" data-act="kgZoom" data-z="0.8">－</button><button class="chip" data-act="kgZoom" data-z="0">⟲</button><button class="chip" data-act="kgPng">PNG</button></div>
      <div class="glegend"><span class="sw kg-module"></span>module hub <span class="sw kg-page"></span>page <span class="sw kg-contradiction"></span>sources disagree <span class="sw kg-entity"></span>object / term <span class="sw kg-grounded"></span>confirmed in live system <span class="sw kg-gap"></span>gap · drag to pan, wheel to zoom, click to open</div>
      <div class="kgtip" id="kgtip"></div></div>
      <div><div class="card"><h2>Versions</h2><div class="sub small">Each wave that passed stage 2 kept its graph.</div>
        <div class="vers">${d.history.map((h: Any) => `<div class="ver ${h.wave === g.wave ? 'on' : ''}" data-go="#/kb/${esc(kb.id)}/graph?wave=${esc(h.wave)}"><b class="mono">${esc(h.wave.slice(2, 14))}</b> ${h.active ? '<span class="tag green">active</span>' : ''}<div class="sub small">${when(h.at)}</div></div>`).join('')}</div>
        ${prev ? '<div class="note" style="margin-top:8px">Nodes new since the previous wave glow.</div>' : ''}</div>
        <div class="card" style="margin-top:12px" id="kgside"><h2>Selection</h2><div class="sub">Hover a node to see it; click a page to open it.</div></div></div></div>`,
    after: () => {
      let prevIds: Set<string> | undefined;
      const start = (pi?: Set<string>) => (kgApi = drawGraph($('#kg') as HTMLCanvasElement, $('#kgsq')!, g, { newIds: pi, onOpen: (id) => go(`#/kb/${kb.id}/page/${id}`), tip: $('#kgtip')!, side: $('#kgside')!, search: $('#kgq') as HTMLInputElement }));
      if (prev)
        get(`/api/kbs/${kb.id}/graph?wave=${encodeURIComponent(prev)}`)
          .then((p) => {
            prevIds = new Set(p.graph.nodes.map((n: Any) => n.id));
            start(new Set(g.nodes.filter((n) => !prevIds!.has(n.id)).map((n) => n.id)));
          })
          .catch(() => start());
      else start();
    },
  };
}

// ---------------------------------------------------------------- review
async function reviewTab(kb: Any): Promise<View> {
  const d = await get(`/api/kbs/${kb.id}/review`);
  if (!d.wave) return { html: '<div class="empty">Nothing to review yet.</div>' };
  const side = (s: Any, k: string, x: Any) => `<div class="side2"><div class="sub small">${esc(s.source)}</div><div>${esc(s.statement)}</div>${can('editor') && x.status === 'open' ? `<button class="btn" data-act="decide" data-kb="${esc(kb.id)}" data-a="${esc(x.a.id)}" data-b="${esc(x.b.id)}" data-keep="${k}">Keep this one</button>` : ''}</div>`;
  return {
    html: `<div class="grid g2"><div>
      <div class="card"><h2>Sources that disagree <span class="sub small">${d.contradictions.length}</span></h2>
      <div class="sub small" style="margin-bottom:8px">Pages show both statements marked "sources disagree" until someone decides. Decisions apply from the next wave.</div>
      ${d.contradictions.map((x: Any) => `<div class="finding ${x.status === 'open' ? '' : 'low'}"><div class="t">${esc(x.explanation)}</div><div class="m">topic ${esc(x.topic)} · ${x.status === 'open' ? '<span class="tag amber">open</span>' : `<span class="tag green">decided: ${esc(x.decision.keep)}</span> ${esc(x.decision.note)}`}</div>
        <div class="grid g2">${side(x.a, 'a', x)}${side(x.b, 'b', x)}</div>
        ${can('editor') && x.status === 'open' ? `<div class="toolbar"><input class="i" style="flex:1" placeholder="Note (e.g. 'virtual events only')" id="note-${esc(x.id)}"><button class="btn ok" data-act="decide" data-kb="${esc(kb.id)}" data-a="${esc(x.a.id)}" data-b="${esc(x.b.id)}" data-keep="both" data-x="${esc(x.id)}">Both are right (different contexts)</button></div>` : ''}</div>`).join('') || '<div class="sub">None.</div>'}</div>
      <div class="card" style="margin-top:12px"><h2>Quarantined lines <span class="sub small">${d.quarantine.length}</span></h2><div class="sub small" style="margin-bottom:8px">Lines that tried to instruct an AI. They were cut out before any model saw them; only a fingerprint is kept.</div>
      ${d.quarantine.map((q: Any) => `<div class="check"><span class="no">⚑</span><div><b>${esc(q.title)}</b> line ${q.line} — ${esc(q.reason)} <span class="mono sub">${esc(q.hash.slice(0, 12))}</span></div></div>`).join('') || '<div class="sub">None.</div>'}</div></div>
      <div class="card"><h2>Named gaps <span class="sub small">${d.gaps.length}</span></h2><div class="sub small" style="margin-bottom:8px">Nothing is dropped silently: what could not become knowledge is listed here with the reason.</div>
      <table><tr><th>Kind</th><th>Where</th><th>Why</th></tr>${d.gaps.map((g: Any) => `<tr><td><span class="tag ${g.kind === 'unreachable' ? 'red' : 'amber'}">${esc(g.kind.replace(/_/g, ' '))}</span></td><td class="small">${esc(g.title)}</td><td class="small sub">${esc(g.detail)}</td></tr>`).join('') || '<tr><td colspan="3" class="sub">None.</td></tr>'}</table></div></div>`,
  };
}

// ---------------------------------------------------------------- connections + users
async function connectionsView(): Promise<View> {
  const list = await get('/api/connections');
  return {
    html: `<div class="split"><div><h1>Connections</h1><div class="sub">On-premises Confluence and Jira (Server / Data Center) for sources; Salesforce orgs for the read-only live check. Tokens and secrets are sealed when saved and never shown again.</div></div>${can('admin') ? '<div class="toolbar"><button class="btn pri" data-act="newConn">New Confluence / Jira</button><button class="btn" data-act="newSfConn">New Salesforce org</button></div>' : ''}</div>
    <div class="card" style="padding:0;margin-top:12px"><table><tr><th>Name</th><th>Kind</th><th>Address</th><th>Sign-in</th><th></th></tr>
    ${list.map((c: Any) => `<tr><td><b>${esc(c.name)}</b><div class="sub small">added ${when(c.createdAt)} by ${esc(c.createdBy)}</div></td><td>${c.kind === 'salesforce' ? '<span class="tag blue">Salesforce (read-only)</span>' : '<span class="tag green">Confluence / Jira</span>'}</td><td class="small">${c.kind === 'salesforce' ? esc(c.instanceUrl) : `${c.confluenceUrl ? `Confluence ${esc(c.confluenceUrl)}<br>` : ''}${c.jiraUrl ? `Jira ${esc(c.jiraUrl)}` : ''}`}</td><td>${c.auth === 'bearer' ? (c.kind === 'salesforce' ? 'Access token' : 'Personal Access Token') : c.auth === 'client_credentials' ? `Connected app ${esc(c.clientId)}` : `user ${esc(c.username)} + token`} ${c.hasToken ? '<span class="tag green">token set</span>' : '<span class="tag red">no token</span>'}</td>
      <td><div class="toolbar"><span id="t-${esc(c.id)}"></span><button class="btn" data-act="testConn" data-id="${esc(c.id)}">Test</button>${can('admin') ? `<button class="btn" data-act="editConn" data-id="${esc(c.id)}">Edit</button><button class="btn danger" data-act="delConn" data-id="${esc(c.id)}">Delete</button>` : ''}</div></td></tr>`).join('') || '<tr><td colspan="5" class="empty">No connections yet.</td></tr>'}</table></div>`,
    after: () => ((window as Any).__conns = list),
  };
}
async function usersView(): Promise<View> {
  const list = await get('/api/users');
  return {
    html: `<div class="split"><div><h1>Users</h1><div class="sub">Viewers read and ask; editors add sources, run waves and decide reviews; administrators also manage connections and users.</div></div><button class="btn pri" data-act="newUser">New user</button></div>
    <div class="card" style="padding:0;margin-top:12px"><table><tr><th>User</th><th>Role</th><th>Last sign-in</th><th></th></tr>
    ${list.map((u: Any) => `<tr><td><b>${esc(u.displayName)}</b> <span class="sub">${esc(u.username)}</span>${u.disabled ? ' <span class="tag red">disabled</span>' : ''}</td><td><select class="i" data-act="setRole" data-u="${esc(u.username)}">${['viewer', 'editor', 'admin'].map((r) => `<option ${r === u.role ? 'selected' : ''}>${r}</option>`).join('')}</select></td><td>${when(u.lastLoginAt)}</td><td><button class="btn ${u.disabled ? '' : 'danger'}" data-act="toggleUser" data-u="${esc(u.username)}" data-v="${u.disabled ? 'false' : 'true'}">${u.disabled ? 'Enable' : 'Disable'}</button></td></tr>`).join('')}</table></div>`,
  };
}

// ---------------------------------------------------------------- forms and actions
const fileToB64 = (f: File) =>
  new Promise<string>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] ?? '');
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });

let kgApi: { zoom(z: number): void; filter(k: string, on: boolean): void; png(): string } | undefined;

const FORM: Record<string, (f: HTMLFormElement, data: Record<string, string>) => Promise<void>> = {
  async login(_f, d) {
    try {
      const r = await post('/api/login', d);
      S.me = r.user;
      S.csrf = r.csrf;
      const me = await get('/api/me');
      S.provider = me.provider;
      if (S.me.mustChangePassword) return ACT.changePw(document.body);
      void render();
    } catch (e) {
      $('#loginErr')!.textContent = (e as Error).message;
    }
  },
  async newKb(_f, d) {
    const kb = await post('/api/kbs', { ...d, modules: d.module ? [d.module] : [] });
    closeModal();
    go(`#/kb/${kb.id}/sources`);
  },
  async addSource(f, d) {
    const kb = f.dataset.kb!;
    if (d.kind === 'file') {
      const files = [...((f.querySelector('input[type=file]') as HTMLInputElement).files ?? [])];
      if (!files.length) throw new Error('Choose at least one file.');
      for (const [i, file] of files.entries()) {
        toast(`Uploading ${i + 1} of ${files.length}: ${file.name}`, 'info', 60000);
        await post(`/api/kbs/${kb}/sources`, { ...d, label: files.length > 1 ? '' : d.label, fileName: file.name, mime: file.type, contentBase64: await fileToB64(file) });
      }
    } else await post(`/api/kbs/${kb}/sources`, d);
    closeModal();
    toast('Source added. Run a new wave to use it.', 'ok');
    void render();
  },
  async ask(f, d) {
    const box = $('#answer')!;
    box.innerHTML = '<div class="card"><span class="sub">Reading the wiki…</span></div>';
    try {
      const a = await post(`/api/kbs/${f.dataset.kb}/ask`, { question: d.question, client: d.client || undefined });
      box.innerHTML = answerCard(f.dataset.kb!, a, true);
      (f.querySelector('textarea') as HTMLTextAreaElement).value = '';
    } catch (e) {
      box.innerHTML = '';
      throw e;
    }
  },
  async grounding(f, d) {
    const kb = f.dataset.kb!;
    if (d.kind === 'schema') {
      const file = (f.querySelector('input[type=file]') as HTMLInputElement).files?.[0];
      if (!file) throw new Error('Choose the schema file.');
      const r = await post(`/api/kbs/${kb}/grounding`, { kind: 'schema', fileName: file.name, contentBase64: await fileToB64(file) });
      toast(`Schema saved: ${r.objects} table(s) or object(s), ${r.automation} procedure(s) or trigger(s). Run stage 4 to check.`, 'ok', 7000);
    } else {
      if (d.kind === 'salesforce' && !d.connectionId) throw new Error('Choose a Salesforce connection (an administrator adds them under Connections).');
      await post(`/api/kbs/${kb}/grounding`, d);
      toast(d.kind === 'none' ? 'Live check turned off: the wiki is documentation only.' : 'Live check saved. Run stage 4 to check.', 'ok');
    }
    void render();
  },
  async promote(f, d) {
    const r = await post(`/api/kbs/${f.dataset.kb}/versions`, { note: d.note, major: !!d.major });
    toast(`Version ${r.version} promoted.`, 'ok');
    go(`#/kb/${f.dataset.kb}/versions?v=${r.version}`);
  },
  async token(f, d) {
    const r = await post(`/api/kbs/${f.dataset.kb}/tokens`, { name: d.name, scope: d.scope });
    modal(`<h2>Token created</h2><p>Copy it now: it is not shown again.</p><div class="mono" style="word-break:break-all;padding:10px;border:1px solid var(--line);border-radius:8px">${esc(r.token)}</div><div class="toolbar" style="margin-top:12px"><button class="btn pri" data-act="closeModalGo" data-go-to="#/kb/${esc(f.dataset.kb ?? '')}/versions">Done</button></div>`);
  },
  async route(f, d) {
    const out = $('#routeOut')!;
    const r = await post(`/api/kbs/${f.dataset.kb}/route`, { text: d.text });
    out.innerHTML = r.length
      ? r.map((x: Any) => `<div class="card route"><div class="split"><b><a data-act="openPage" data-page="${esc(x.entry.page)}">${esc(x.entry.title)}</a></b><span class="sub small">match ${x.score}</span></div><div class="small">${esc(x.entry.symptom)}</div>${x.entry.live.length ? `<div class="small" style="margin-top:4px">${x.entry.live.map((l: Any) => `${liveTag(l.status)} <span class="mono">${esc(l.subject)}</span>`).join(' ')}</div>` : ''}</div>`).join('')
      : '<div class="note">No known issue matches. Ask the wiki instead, or add the ticket as a source.</div>';
    const b = f.querySelector('button') as HTMLButtonElement;
    b.disabled = false;
  },
  async conn(_f, d) {
    await post('/api/connections', d);
    closeModal();
    toast('Connection saved. The token is sealed.', 'ok');
    void render();
  },
  async newUser(_f, d) {
    const r = await post('/api/users', d);
    modal(`<h2>User created</h2><p>One-time password for <b>${esc(r.user.username)}</b> (shown once; they must change it at first sign-in):</p><p class="mono" style="font-size:16px">${esc(r.oneTimePassword)}</p><div class="toolbar" style="justify-content:flex-end"><button class="btn pri" data-act="closeModal">Done</button></div>`);
    void render();
  },
  async pw(_f, d) {
    if (d.password !== d.password2) throw new Error('The new passwords differ.');
    await post('/api/me/password', { current: d.current, password: d.password });
    S.me.mustChangePassword = false;
    closeModal();
    toast('Password changed.', 'ok');
    void render();
  },
};

const sourceForm = (kb: string, kind: string, conns: Any[], modules: string[], clients: string[] = []) => {
  const common = `<div class="form2"><div><label class="f">Module</label><input class="i" name="module" list="mods" placeholder="e.g. Events"><datalist id="mods">${modules.map((m) => `<option value="${esc(m)}">`).join('')}</datalist></div>
    <div><label class="f">Applies to</label><input class="i" name="client" list="clients" placeholder="Base product (leave empty) or a client name"><datalist id="clients">${clients.map((c) => `<option value="${esc(c)}">`).join('')}</datalist><div class="sub small">Name a client only for that client's customisation. Its facts get their own pages and never count as standard behaviour.</div></div>
    <div><label class="f">Authority</label><select class="i" name="authority">${Object.entries(AUTH).map(([k, v]) => `<option value="${k}" ${kind === 'confluence' && k === 'internal' ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
    <div class="full"><label class="f">Label (optional)</label><input class="i" name="label"></div></div>`;
  const connSel = `<label class="f">Connection</label><select class="i" name="connectionId" required>${conns.filter((c) => (kind === 'jira' ? c.jiraUrl : c.confluenceUrl)).map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select>${conns.some((c) => (kind === 'jira' ? c.jiraUrl : c.confluenceUrl)) ? '' : '<div class="err">No connection with a ' + (kind === 'jira' ? 'Jira' : 'Confluence') + ' URL yet — an administrator adds one under Connections.</div>'}`;
  const body: Record<string, string> = {
    file: `<h2>Add files</h2><div class="sub small">Word (.docx), PDF, Excel (.xlsx / .csv), Markdown, text, HTML, and screenshots (.png / .jpg). Up to 25 MB each. Headings in the documents become the table of contents Forge Wiki must cover.</div>
      <label class="drop"><input type="file" name="files" multiple accept=".docx,.pdf,.xlsx,.csv,.md,.txt,.html,.htm,.png,.jpg,.jpeg">Drop files here or click to choose</label>
      <label class="f">Notes (for screenshots: what the screen is, where it is in the app)</label><textarea class="i" name="notes" style="min-height:60px"></textarea>`,
    url: `<h2>Add a web guide</h2><label class="f">Start URL</label><input class="i" name="url" required placeholder="https://docs.example.com/guide/index.html">
      <div class="form2"><div><label class="f">Follow links how deep</label><select class="i" name="maxDepth"><option value="0">This page only</option><option value="1" selected>1 level</option><option value="2">2 levels</option><option value="3">3 levels</option></select></div>
      <div><label class="f">Only paths starting with</label><input class="i" name="pathPrefix" placeholder="/guide/"></div></div><div class="sub small">Only the start URL's host is fetched, never anything else, including on redirects.</div>`,
    confluence: `<h2>Add Confluence pages</h2>${connSel}<div class="form2"><div><label class="f">Root page id(s)</label><input class="i" name="rootIds" required placeholder="712352749, 712352750"></div><div><label class="f">Spaces allowed</label><input class="i" name="spaces" placeholder="EVT"></div>
      <div><label class="f">Child pages how deep</label><select class="i" name="maxDepth">${[0, 1, 2, 3, 4, 5].map((n) => `<option ${n === 3 ? 'selected' : ''}>${n}</option>`).join('')}</select></div></div><div class="sub small">The page id is the number in the page URL (pageId=…). Pages outside the allowed spaces are skipped and listed.</div>`,
    jira: `<h2>Add Jira implementation work</h2>${connSel}<label class="f">JQL</label><textarea class="i" name="jql" required style="min-height:70px" placeholder='project = ABC AND issuetype in (Epic, Story, Task) AND component = "Events" ORDER BY updated DESC'></textarea><div class="form2"><div><label class="f">At most</label><input class="i" name="max" type="number" value="100" min="1" max="500"></div><div><label class="f">Epic link field (optional)</label><input class="i" name="epicField" placeholder="customfield_10008"></div></div>
      <div class="sub small">Epics, stories and tasks say what was built or configured. Each epic becomes one feature page; work that is not done yet is marked planned. Summary, description and comments are read (commenters' names are left out). Incidents do not belong here.</div>`,
  };
  return `<form data-form="addSource" data-kb="${esc(kb)}"><input type="hidden" name="kind" value="${esc(kind)}">${body[kind]}${common}<div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Add</button></div></form>`;
};

const ACT: Record<string, (el: HTMLElement) => Promise<void> | void> = {
  closeModal,
  guideJump: (el) => void document.querySelectorAll('#guideBody h2')[Number(el.dataset.i)]?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
  userMenu: () => void $('#userMenu')?.classList.toggle('open'),
  async logout() {
    await post('/api/logout');
    S.me = null;
    renderLogin();
  },
  changePw() {
    modal(`<form data-form="pw"><h2>Change your password</h2><label class="f">Current password</label><input class="i" type="password" name="current" required><label class="f">New password (10+ characters, letters and a digit)</label><input class="i" type="password" name="password" required><label class="f">Again</label><input class="i" type="password" name="password2" required><div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button class="btn pri">Change</button></div></form>`);
  },
  newKb() {
    modal(`<form data-form="newKb"><h2>New knowledge base</h2><div class="form2">
      <div><label class="f">Name</label><input class="i" name="name" required placeholder="Product X — Scheduling"></div><div><label class="f">Product</label><input class="i" name="product" required></div>
      <div><label class="f">Covers</label><select class="i" name="scope"><option value="product">The whole product (several modules)</option><option value="module">One module</option></select></div><div><label class="f">Module (for one module)</label><input class="i" name="module"></div>
      <div><label class="f">Built on</label><select class="i" name="platform">${Object.entries(PLATFORM).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></div>
      <div class="full"><label class="f">Description</label><textarea class="i" name="description" style="min-height:60px"></textarea></div></div>
      <div class="note">Built on Salesforce: stages 4–5 can check the wiki against an org (read-only). .NET / Java: against a database schema. Anything else is documentation only, and the wiki says so on every page.</div>
      <div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Create</button></div></form>`);
  },
  async addSource(el) {
    const [conns, kb] = await Promise.all([el.dataset.kind === 'confluence' || el.dataset.kind === 'jira' ? get('/api/connections') : Promise.resolve([]), get(`/api/kbs/${el.dataset.kb}`)]);
    modal(sourceForm(el.dataset.kb!, el.dataset.kind!, conns, kb.modules, kb.clients ?? []));
  },
  async retire(el) {
    await post(`/api/kbs/${el.dataset.kb}/sources/${el.dataset.id}/retire`, { retired: el.dataset.v === 'true' });
    void render();
  },
  async startRun(el) {
    const r = await post(`/api/kbs/${el.dataset.kb}/runs`, { stages: [1, 2, 3, 4, 5] });
    go(`#/kb/${el.dataset.kb}/run/${r.id}`);
  },
  async pauseRun(el) {
    await post(`/api/kbs/${el.dataset.kb}/runs/${el.dataset.run}/pause`);
    toast('Pausing after the current piece of work…');
  },
  async resumeRun(el) {
    await post(`/api/kbs/${el.dataset.kb}/runs/${el.dataset.run}/resume`);
    void render();
  },
  openPage(el) {
    const kb = location.hash.split('/')[2];
    go(`#/kb/${kb}/page/${el.dataset.page}`);
  },
  claim(el) {
    const c = ((window as Any).__claims as Map<string, Any>)?.get(el.dataset.id!);
    const box = $('#claimBox');
    if (!c || !box) return;
    box.innerHTML = `<h2>Claim <span class="mono sub small">${esc(c.id)}</span></h2><p><b>${esc(c.statement)}</b></p><blockquote>"${esc(c.quote)}"</blockquote>
      <div class="kv"><div>Source</div><div>${esc(c.section?.sourceLabel ?? '')}</div><div>Document</div><div>${esc(c.section?.docTitle ?? '')}</div><div>Section</div><div>${esc((c.section?.trail ?? []).join(' › ') || '(top of the document)')}</div><div>Kind</div><div>${esc(c.kind)}</div><div>Check</div><div>${c.support?.status === 'supported' ? '<span class="tag green">quote found word for word</span>' : `<span class="tag amber">${esc(c.support?.reason ?? '')}</span>`}</div>
      ${c.entities?.length ? `<div>Mentions</div><div>${c.entities.map((e: Any) => `<span class="tag">${esc(e.name)}</span>`).join(' ')}</div>` : ''}</div>`;
  },
  async decide(el) {
    const note = (document.getElementById(`note-${el.dataset.x}`) as HTMLInputElement | null)?.value ?? '';
    const r = await post(`/api/kbs/${el.dataset.kb}/review/decide`, { a: el.dataset.a, b: el.dataset.b, keep: el.dataset.keep, note });
    toast(r.note, 'ok', 6000);
  },
  askIdea(el) {
    const t = document.querySelector('form[data-form=ask] textarea') as HTMLTextAreaElement | null;
    if (t) t.value = el.dataset.q!;
    t?.form?.requestSubmit();
  },
  async feedback(el) {
    const note = (document.getElementById(`fbn-${el.dataset.id}`) as HTMLInputElement | null)?.value ?? '';
    await post(`/api/kbs/${el.dataset.kb}/asks/${el.dataset.id}/feedback`, { verdict: el.dataset.v, note });
    toast('Thanks — recorded.', 'ok');
    void render();
  },
  newConn() {
    ACT.editConn(document.body);
  },
  newSfConn() {
    ACT.editConn(Object.assign(document.createElement('span'), { dataset: { kind: 'salesforce' } }));
  },
  editConn(el) {
    const c = ((window as Any).__conns ?? []).find((x: Any) => x.id === el.dataset.id) ?? { auth: 'bearer', kind: el.dataset.kind };
    if (c.kind === 'salesforce')
      return modal(`<form data-form="conn"><h2>${c.id ? 'Edit' : 'New'} Salesforce org</h2>${c.id ? `<input type="hidden" name="id" value="${esc(c.id)}">` : ''}<input type="hidden" name="kind" value="salesforce">
      <label class="f">Name</label><input class="i" name="name" required value="${esc(c.name ?? '')}" placeholder="Product sandbox">
      <label class="f">Org URL (My Domain)</label><input class="i" name="instanceUrl" required value="${esc(c.instanceUrl ?? '')}" placeholder="https://example--uat.sandbox.my.salesforce.com">
      <div class="form2"><div><label class="f">Sign-in</label><select class="i" name="auth"><option value="client_credentials" ${c.auth === 'client_credentials' ? 'selected' : ''}>Connected app (client credentials)</option><option value="bearer" ${c.auth === 'bearer' ? 'selected' : ''}>Access token</option></select></div>
      <div><label class="f">Client id (connected app only)</label><input class="i" name="clientId" value="${esc(c.clientId ?? '')}"></div>
      <div class="full"><label class="f">Client secret or access token ${c.hasToken ? '(leave empty to keep the saved one)' : ''}</label><input class="i" type="password" name="token" autocomplete="off"></div></div>
      <div class="note">Use a run-as user with read-only access to metadata (View Setup and Configuration). Forge Wiki reads describes, record types, value lists and trigger and flow names. It never reads records and never writes. The secret is sealed on the server and never sent to the model.</div>
      <div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Save</button></div></form>`);
    modal(`<form data-form="conn"><h2>${c.id ? 'Edit' : 'New'} connection</h2>${c.id ? `<input type="hidden" name="id" value="${esc(c.id)}">` : ''}
      <label class="f">Name</label><input class="i" name="name" required value="${esc(c.name ?? '')}" placeholder="Company Atlassian">
      <label class="f">Confluence base URL</label><input class="i" name="confluenceUrl" value="${esc(c.confluenceUrl ?? '')}" placeholder="https://jira.example.local/wiki  or  https://wiki.example.local">
      <label class="f">Jira base URL</label><input class="i" name="jiraUrl" value="${esc(c.jiraUrl ?? '')}" placeholder="https://jira.example.local">
      <div class="form2"><div><label class="f">Sign-in</label><select class="i" name="auth"><option value="bearer" ${c.auth === 'bearer' ? 'selected' : ''}>Personal Access Token (Bearer)</option><option value="basic" ${c.auth === 'basic' ? 'selected' : ''}>User name + token (Basic)</option></select></div>
      <div><label class="f">User name (Basic only)</label><input class="i" name="username" value="${esc(c.username ?? '')}"></div>
      <div class="full"><label class="f">Token ${c.hasToken ? '(leave empty to keep the saved one)' : ''}</label><input class="i" type="password" name="token" autocomplete="off"></div></div>
      <div class="note">The token is sealed on the server the moment it arrives. It is never shown again, never sent to the model and never written to the wiki.</div>
      <div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Save</button></div></form>`);
  },
  async testConn(el) {
    const t = document.getElementById(`t-${el.dataset.id}`)!;
    t.innerHTML = '<span class="sub small">testing…</span>';
    const r = await post(`/api/connections/${el.dataset.id}/test`);
    t.innerHTML = Object.entries(r)
      .map(([k, v]) => `<span class="tag ${v === 'reachable' ? 'green' : 'red'}">${esc(k)}: ${esc(String(v).replace(/_/g, ' '))}</span>`)
      .join(' ');
  },
  async delConn(el) {
    await api('DELETE', `/api/connections/${el.dataset.id}`);
    void render();
  },
  newUser() {
    modal(`<form data-form="newUser"><h2>New user</h2><label class="f">User name</label><input class="i" name="username" required><label class="f">Display name</label><input class="i" name="displayName"><label class="f">Role</label><select class="i" name="role"><option>viewer</option><option selected>editor</option><option>admin</option></select><div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Create</button></div></form>`);
  },
  async toggleUser(el) {
    await post(`/api/users/${el.dataset.u}`, { disabled: el.dataset.v === 'true' });
    void render();
  },
  async revokeToken(el) {
    if (!confirm('Remove this token? The tool that uses it loses access at once.')) return;
    await api('DELETE', `/api/kbs/${el.dataset.kb}/tokens/${el.dataset.id}`);
    toast('Token removed.', 'ok');
    void render();
  },
  closeModalGo(el) {
    closeModal();
    go(el.dataset.goTo!);
  },
  async copyPrompt(el) {
    const p = ((window as Any).__prompts ?? []).find((x: Any) => x.module === el.dataset.m);
    if (!p) return;
    await navigator.clipboard.writeText(p.markdown);
    toast('Prompt pack copied.', 'ok');
  },
  kgZoom: (el) => kgApi?.zoom(Number(el.dataset.z)),
  kgFilter(el) {
    el.classList.toggle('on');
    kgApi?.filter(el.dataset.k!, el.classList.contains('on'));
  },
  kgPng() {
    const url = kgApi?.png();
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = 'knowledge-graph.png';
    a.click();
  },
};

const CHANGE: Record<string, (el: HTMLInputElement | HTMLSelectElement) => Promise<void> | void> = {
  rev: (el) => go(`#/kb/${el.dataset.kb}/page/${el.dataset.page}?rev=${encodeURIComponent(el.value)}`),
  async setRole(el) {
    await post(`/api/users/${el.dataset.u}`, { role: el.value });
    toast('Role changed.', 'ok');
  },
};

// ---------------------------------------------------------------- wiring
document.addEventListener('click', (e) => {
  const t = e.target as HTMLElement;
  if (!t.closest('.usermenu')) $('#userMenu')?.classList.remove('open');
  if (t.id === 'modal') return closeModal();
  const a = t.closest('[data-act]') as HTMLElement | null;
  if (a && !(a instanceof HTMLSelectElement)) {
    e.preventDefault();
    const fn = ACT[a.dataset.act!];
    if (fn) Promise.resolve(fn(a)).catch(fail);
    return;
  }
  const g = t.closest('[data-go]') as HTMLElement | null;
  if (g) go(g.dataset.go!);
});
document.addEventListener('change', (e) => {
  const t = e.target as HTMLInputElement | HTMLSelectElement;
  const fn = CHANGE[t.dataset.act ?? ''];
  if (fn) Promise.resolve(fn(t)).catch(fail);
  if (t instanceof HTMLInputElement && t.type === 'file') {
    const lbl = t.closest('.drop');
    if (lbl) lbl.lastChild!.textContent = ` ${t.files?.length ?? 0} file(s): ${[...(t.files ?? [])].map((f) => f.name).join(', ').slice(0, 200)}`;
  }
});
document.addEventListener('submit', (e) => {
  const f = e.target as HTMLFormElement;
  const name = f.dataset.form;
  if (!name || !FORM[name]) return;
  e.preventDefault();
  const data: Record<string, string> = {};
  new FormData(f).forEach((v, k) => {
    if (typeof v === 'string') data[k] = v;
  });
  const btn = f.querySelector('button:not([type=button])') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  FORM[name](f, data)
    .catch((err) => {
      const box = f.querySelector('#formErr') as HTMLElement | null;
      if (box) box.textContent = (err as Error).message;
      else fail(err);
    })
    .finally(() => {
      if (btn) btn.disabled = false;
    });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
});
window.addEventListener('hashchange', () => void render());

(async () => {
  try {
    const me = await get('/api/me');
    S.me = me.user;
    S.csrf = me.csrf;
    S.provider = me.provider;
    void render();
  } catch {
    renderLogin();
  }
})();
