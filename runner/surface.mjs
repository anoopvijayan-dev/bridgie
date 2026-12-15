// Decision surface: render pages from state files; serve them on localhost;
// write every decision through state.mjs. No dependencies.
import http from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as st from './state.mjs';
import * as fl from './flow.mjs';

const T = name => readFileSync(join(st.HOME, 'ui', 'templates', `${name}.html`), 'utf8');
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fill = (tpl, data) => tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => data[k] ?? '');
const page = (title, content, opts) => fill(T('base'), { title: esc(title), content, home: opts.readonly ? 'index.html' : '/',
  mode: opts.public ? `progress page · updated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC` : opts.readonly ? 'read-only snapshot' : 'live' });
// cli: command hints for a local read-only page; none on a public page.
const cli = (opts, html) => (opts.public ? '' : html);

function age(iso) {
  const h = Math.floor((Date.now() - Date.parse(iso)) / 36e5);
  return h < 1 ? 'just now' : h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

// Minimal markdown: "## " headings become sections; "- " lines become lists; other lines paragraphs.
export function mdSections(body) {
  const out = []; let cur = null;
  for (const l of body.replace(/\r\n/g, '\n').split('\n')) {
    const h = l.match(/^## (.+)/);
    if (h) { cur = { title: h[1].trim(), lines: [] }; out.push(cur); continue; }
    if (/^# /.test(l) || !cur) continue;
    cur.lines.push(l);
  }
  return out.map(s => ({ title: s.title, html: mdLines(s.lines) }));
}
function mdLines(lines) {
  const html = []; let list = [], table = [], code = null;
  const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  const flush = () => {
    if (list.length) { html.push(`<ul>${list.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`); list = []; }
    if (table.length) {
      const rows = table.filter(r => !/^\s*\|?\s*:?-{2,}/.test(r));
      const [head, ...rest] = rows;
      html.push(`<table><thead><tr>${cells(head).map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rest.map(r => `<tr>${cells(r).map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      table = [];
    }
  };
  for (const l of lines) {
    if (code !== null) { if (/^```/.test(l)) { html.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`); code = null; } else code.push(l); continue; }
    if (/^```/.test(l)) { flush(); code = []; continue; }
    if (/^\s*\|/.test(l)) { if (list.length) { const t = table; table = []; flush(); table = t; } table.push(l); continue; }
    const m = l.match(/^\s*[-*]\s+(.*)/);
    if (m) { if (table.length) flush(); list.push(m[1]); continue; }
    flush();
    const h = l.match(/^#{3,6}\s+(.*)/);
    if (h) { html.push(`<h4>${esc(h[1])}</h4>`); continue; }
    if (/^#{1,2}\s/.test(l)) continue;
    if (l.trim()) html.push(`<p>${esc(l)}</p>`);
  }
  if (code !== null) html.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
  flush();
  return html.join('\n') || '<p class="empty">—</p>';
}

// mdDoc: a whole markdown file as collapsible sections (first one open).
function mdDoc(md, open = []) {
  const secs = mdSections(md);
  if (!secs.length) return mdLines(md.split('\n'));
  return secs.map((x, i) => `<details${open.includes(x.title) || (!open.length && i === 0) ? ' open' : ''}><summary>${esc(x.title)}</summary>${x.html}</details>`).join('\n');
}

// requirementsTable: "## R1 · event · risk: x" headings and their text as an ID / requirement table.
function requirementsTable(md) {
  const rows = [];
  for (const sec of md.replace(/\r\n/g, '\n').split(/^## /m).slice(1)) {
    const [head, ...rest] = sec.split('\n');
    const [id, ...tags] = head.split('·').map(x => x.trim());
    rows.push(`<tr><td><b>${esc(id)}</b></td><td>${esc(tags.join(' · '))}</td><td>${esc(rest.join(' ').replace(/\s+/g, ' ').trim())}</td></tr>`);
  }
  return rows.length ? `<table><thead><tr><th>ID</th><th>Kind</th><th>Requirement</th></tr></thead><tbody>${rows.join('')}</tbody></table>` : mdLines(md.split('\n'));
}

const readIf = f => (existsSync(f) ? readFileSync(f, 'utf8') : null);

export function renderInbox(root, opts = {}) {
  const only = d => !opts.bets || opts.bets.includes(d);
  const pending = st.listDecisions(root, null, { pending: true }).filter(d => only(d.bet));
  const href = d => opts.readonly ? `bet-${esc(d.bet)}.html#${esc(d.id)}` : `/bet/${esc(d.bet)}#${esc(d.id)}`;
  const rows = pending.length
    ? pending.map(d => `<li class="${d.status}"><a href="${href(d)}"><span class="pill">${esc(d.type)}</span> <b>${esc(d.bet)}</b> · ${esc(d.id)} <span class="age">${age(d.created_at)}</span><br><span class="ctx">${esc(d.context)}</span></a></li>`).join('\n')
    : `<li class="empty">Nothing pending.${cli(opts, ' Raise questions with <code>bridgie grill &lt;slug&gt;</code>.')}</li>`;
  const bets = st.listBets(root).filter(only).map(s => {
    const { data } = st.readFm(st.betPath(root, s));
    const link = opts.readonly ? `bet-${esc(s)}.html` : `/bet/${esc(s)}`;
    const line = usageLine(safeBetCost(root, s));
    const costMeta = line ? ` <small class="empty">· ${esc(line)}</small>` : '';
    return `<li><a href="${link}">${esc(data.title)}</a> <span class="pill">${esc(data.status)}</span>${costMeta}</li>`;
  }).join('\n') || '<li class="empty">No bets yet.</li>';
  return page(opts.public ? 'Progress' : 'Inbox', fill(T('inbox'), { heading: opts.public ? 'Progress' : 'Inbox', rows, bets, count: String(pending.length) }), opts);
}

const LABEL = { approve_design: 'Approve design', ack_risk: 'Acknowledge risk', unblock: 'Unblock', accept: 'Accept', confidence: 'Confidence proposal', spec_drift: 'Living spec: does this still hold?', budget: 'Budget reached' };
const TEXT_HINT = {
  'request changes': 'what should change', 'approve with conditions': 'the conditions', reject: 'the reason',
  'retry with guidance': 'guidance for the next attempt', decline: 'why (optional)', 'still holds': 'why it still holds', 'amend the design': 'what the design should say (optional)',
  'raise the budget': 'the new budget in US dollars, e.g. 300',
};
const CLI = {
  approve_design: (slug, d) => [`bridgie shape ${slug} --approve`, `bridgie shape ${slug} --changes "<what to change>"`],
  ack_risk: slug => [`bridgie ack ${slug}`, `bridgie ack ${slug} --decline`],
  accept: slug => [`bridgie accept ${slug} --approve`, `bridgie accept ${slug} --conditions "<conditions>"`, `bridgie accept ${slug} --reject "<reason>"`],
  unblock: (slug, d) => d.options.map(o => `bridgie decide ${slug} ${d.id} "${o}" --text "<guidance>"`),
  spec_drift: (slug, d) => [`bridgie decide ${slug} ${d.id} "amend the design"`, `bridgie decide ${slug} ${d.id} "still holds" --text "<why>"`],
  budget: (slug, d) => [`bridgie decide ${slug} ${d.id} "raise the budget" --text <new budget in USD>`, `bridgie decide ${slug} ${d.id} "no cap for this bet"`],
};

function decisionCard(root, slug, d, opts) {
  const title = d.type === 'unblock' ? `Unblock ${d.task || ''}` : LABEL[d.type] || d.type;
  let detail = '';
  if (d.type === 'approve_design') {
    const design = readIf(join(root, '.bridgie', 'specs', slug, 'design.md'));
    const reqs = readIf(join(root, '.bridgie', 'specs', slug, 'requirements.md'));
    detail = `${reqs ? `<h4>Requirements</h4>${requirementsTable(reqs)}` : ''}${design ? `<h4>Design</h4>${mdDoc(design, ['Decision', 'Failure modes'])}` : ''}`;
  } else if (d.type === 'accept') {
    const acc = readIf(fl.acceptancePath(root, slug));
    if (acc) {
      const { data, body } = st.readFm(fl.acceptancePath(root, slug));
      const ru = (data.residual_uncertainty || []).map(x => `<li>${esc(x)}</li>`).join('');
      detail = `${ru ? `<p class="warn"><b>Residual uncertainty</b></p><ul>${ru}</ul>` : ''}<p>${esc(data.approvals?.length || 0)} of ${esc(data.approvers_required || 1)} approval(s) recorded.</p>${mdDoc(body, ['Evidence matrix', 'What changed and blast radius'])}`;
    }
  } else if (d.type === 'confidence') {
    const syn = readIf(join(root, '.bridgie', 'bets', slug, 'evidence-synthesis.md'));
    if (syn) detail = mdDoc(syn, ['What the material shows', 'What it does not show']);
  } else if (d.type === 'unblock' && d.task) {
    try {
      const t = fl.loadTasks(root, slug).tasks.find(x => x.id === d.task);
      if (t) detail = `<p class="warn">${esc(t.escalation || '')}</p>`;
    } catch { /* no tasks file */ }
  }
  const head = `<h3>${esc(title)} <small class="empty">${esc(d.id)}</small></h3><p>${esc(d.context)}</p>`;
  if (opts.readonly) return `<section class="question" id="${esc(d.id)}">${head}${cli(opts, `<p class="cli">CLI: ${(CLI[d.type] ? CLI[d.type](slug, d) : [`bridgie decide ${slug} ${d.id} "<answer>"`]).map(c => `<code>${esc(c)}</code>`).join(' · ')}</p>`)}${detail}</section>`;
  const hint = d.options.map(o => TEXT_HINT[o]).filter(Boolean);
  const buttons = d.options.map((o, i) => `<button type="submit" name="answer" value="${esc(o)}" class="${i === 0 ? 'primary' : /reject|kill|decline/.test(o) ? 'danger' : ''}">${esc(o)}</button>`).join(' ');
  return `<section class="question" id="${esc(d.id)}">${head}<form method="post" action="/decide"><input type="hidden" name="slug" value="${esc(slug)}"><input type="hidden" name="id" value="${esc(d.id)}">${hint.length ? `<input type="text" name="text" placeholder="${esc(hint.join(' / '))}">` : ''}${buttons}</form>${detail}</section>`;
}

// decideSections: what the decide loop found — research, board, panel, numbers, evidence — as
// collapsible sections with the computed headline of each shown on the summary line.
function decideSections(root, slug) {
  const dir = join(root, '.bridgie', 'bets', slug);
  const parts = [];
  const add = (title, file, headline, open = []) => {
    const md = readIf(join(dir, file));
    if (!md) return;
    parts.push(`<details><summary><b>${esc(title)}</b>${headline ? ` <span class="pill">${esc(headline)}</span>` : ''} <small class="empty">${esc(file)}</small></summary>${mdDoc(md, open)}</details>`);
  };
  const json = f => { try { return st.readJson(join(dir, f)); } catch { return null; } };
  const board = json('board.json'), panel = json('panel.json'), nums = json('numbers.json');
  add('Research', 'research.md', '', ['Direct competitors', 'What their customers complain about']);
  add('Board', 'board.md', board ? `${board.vote} · ${board.average_score}/10` : '', ['Chair']);
  add('Panel (simulated buyers)', 'panel.md', panel && panel.buy_rate !== undefined ? `buy rate ${Math.round(panel.buy_rate * 100)}% of ${panel.answered} · upper bound, not evidence` : '', ['Headline', 'Why they pass', 'Limits']);
  add('Numbers', 'numbers.md', nums ? (nums.verdict === 'profitable' ? `profitable on these inputs · margin ${Math.round((nums.margin_at_plan || 0) * 100)}%` : `not yet: ${(nums.failing || []).join(', ')}`) : '', []);
  add('Evidence plan', 'evidence-plan.md', '', []);
  add('Evidence synthesis', 'evidence-synthesis.md', '', ['What the material shows']);
  return parts.length ? `<h2>What the decide loop found</h2>${parts.join('\n')}` : '';
}

function tasksTable(root, slug) {
  let doc;
  try { doc = fl.loadTasks(root, slug); } catch { return ''; }
  const rows = doc.tasks.map(t => {
    let verdict = '';
    try { if (t.evidence && existsSync(t.evidence)) verdict = st.readJson(t.evidence).verdict; } catch { /* unreadable evidence */ }
    return `<tr><td>${esc(t.id)}</td><td>${esc(t.title)}</td><td>${esc(t.status)}</td><td>${t.attempts} / ${t.max_attempts}</td><td>${esc(verdict)}</td><td>${esc(t.requirements.join(', '))}</td></tr>`;
  }).join('');
  return `<h2>Tasks</h2><table><thead><tr><th>Task</th><th>Title</th><th>Status</th><th>Attempts</th><th>Last verdict</th><th>Requirements</th></tr></thead><tbody>${rows}</tbody></table>`;
}

// safeBetCost: a bet's cost rows and totals, or null when its run records cannot be read (the page
// still renders without them).
function safeBetCost(root, slug) {
  try { return fl.betCost(root, slug); } catch { return null; }
}
// usageLine: "3 runs · 12m · 40k tokens · $1.20", or null before the bet's first run.
function usageLine(c) {
  if (!c || !c.runs) return null;
  const parts = [`${c.runs} run${c.runs === 1 ? '' : 's'}`, fl.durText(c.seconds)];
  if (c.tokens !== null) parts.push(`${fl.tokensText(c.tokens)} tokens`);
  if (c.usd !== null) parts.push(`$${c.usd.toFixed(2)}`);
  return parts.join(' · ');
}

function costSection(root, slug, c) {
  if (!c || !c.runs) return '';
  const showTok = c.tokens !== null;
  const showUsd = c.usd !== null;
  const rowsHtml = [...c.rows].sort((a, b) => b.seconds - a.seconds).map(r => [
    `<td><b>${esc(r.task)}</b></td>`,
    `<td>${esc(r.size || '-')}</td>`,
    `<td>${esc(r.status || '-')}</td>`,
    `<td>${esc(String(r.runs))}</td>`,
    `<td>${esc(fl.durText(r.build))}</td>`,
    `<td>${esc(fl.durText(r.review))}</td>`,
    `<td>${esc(fl.durText(r.checks))}</td>`,
    `<td>${esc(fl.durText(r.other))}</td>`,
    `<td><b>${esc(fl.durText(r.seconds))}</b></td>`,
    ...(showTok ? [`<td>${esc(r.tokens === null ? '-' : fl.tokensText(r.tokens))}</td>`] : []),
    ...(showUsd ? [`<td>${esc(r.usd === null ? '-' : `$${r.usd.toFixed(2)}`)}</td>`] : []),
  ].join('')).map(tr => `<tr>${tr}</tr>`).join('');
  const headHtml = ['Task', 'Size', 'Status', 'Runs', 'Build', 'Review', 'Checks', 'Other', 'Total', ...(showTok ? ['Tokens'] : []), ...(showUsd ? ['Cost'] : [])]
    .map(h => `<th>${esc(h)}</th>`).join('');
  const footParts = [`${c.runs} run${c.runs === 1 ? '' : 's'}, ${fl.durText(c.seconds)} of agent and check time`];
  if (showTok) footParts.push(`${fl.tokensText(c.tokens)} tokens`);
  if (showUsd) footParts.push(`$${c.usd.toFixed(2)} at list price${c.usd_per_passed !== null ? ` ($${c.usd_per_passed.toFixed(2)} per passed task)` : ''}`);
  if (!showTok && !showUsd) footParts.push('model CLIs did not report token usage');
  else if (c.unreported) footParts.push(`${c.unreported} model run(s) reported no usage`);

  let seatRuns = [];
  try { seatRuns = fl.seatRunsCost(root, slug); } catch { /* the table above still renders */ }
  let seatDetail = '';
  if (seatRuns.length) {
    const sRows = seatRuns.map(s => `<tr><td>${esc(s.seat)}</td><td>${esc(s.task)}</td><td><code>${esc(s.model)}</code></td><td>${esc(fl.durText(s.seconds))}</td><td>${esc(s.tokens_in === null ? '-' : fl.tokensText(s.tokens_in))}</td><td>${esc(s.tokens_out === null ? '-' : fl.tokensText(s.tokens_out))}</td><td>${esc(s.tokens_cache === null ? '-' : fl.tokensText(s.tokens_cache))}</td><td><b>${esc(s.tokens_total === null ? '-' : fl.tokensText(s.tokens_total))}</b></td></tr>`).join('');
    seatDetail = `\n<details><summary>Per-seat run breakdown (${seatRuns.length} run${seatRuns.length === 1 ? '' : 's'})</summary><table><thead><tr><th>Seat</th><th>Task</th><th>Model</th><th>Time</th><th>In</th><th>Out</th><th>Cache</th><th>Total</th></tr></thead><tbody>${sRows}</tbody></table></details>`;
  }
  return `<h2>Cost and token usage</h2><table><thead><tr>${headHtml}</tr></thead><tbody>${rowsHtml}</tbody></table><p class="empty" style="font-size:13px">${esc(footParts.join(' · '))}</p>${seatDetail}`;
}

export function renderBet(root, slug, opts = {}) {
  const { data, body } = st.readFm(st.betPath(root, slug));
  const decisions = st.loadDecisions(root, slug).decisions;
  const pendingQ = decisions.filter(d => d.type === 'question' && d.status === 'pending');
  const openQ = decisions.filter(d => d.type === 'question' && d.status !== 'answered');
  const sign = decisions.find(d => d.type === 'sign' && d.status !== 'answered');
  const card = (k, v) => `<div class="card"><div class="k">${esc(k)}</div><div class="v">${v}</div></div>`;
  const betCost = safeBetCost(root, slug);
  const usage = usageLine(betCost);
  const usageCard = usage ? esc(usage) : '<span class="empty">no runs yet</span>';
  const cards = [
    card('status', `<span class="pill">${esc(data.status)}</span>`),
    card('lane / risk', esc(`${data.lane} / ${data.risk}`)),
    card('confidence', esc(data.confidence)),
    card('appetite', esc(`${data.appetite?.time ?? '?'} · $${data.appetite?.tokens_usd ?? '?'} tokens`)),
    card('usage / cost', usageCard),
    card('owner', esc(data.owner)),
    card('kill criteria', (data.kill_criteria || []).length ? `<ul>${data.kill_criteria.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '<span class="empty">none set</span>'),
  ].join('\n');

  const hidden = id => `<input type="hidden" name="slug" value="${esc(slug)}"><input type="hidden" name="id" value="${esc(id)}">`;
  const qform = d => opts.readonly
    ? cli(opts, `<p class="cli">CLI: <code>bridgie decide ${esc(slug)} ${esc(d.id)} "&lt;answer&gt;"</code></p>`)
    : `<form method="post" action="/decide">${hidden(d.id)}
${d.options.map(o => `<label><input type="radio" name="answer" value="${esc(o)}"> ${esc(o)}</label>`).join('\n')}
${d.allow_free_text ? `<label><input type="radio" name="answer" value="__text__"> other:</label><input type="text" name="text" placeholder="free-text answer">` : ''}
<button type="submit" class="primary">Answer</button> <button type="submit" name="answer" value="defer" class="ghost">Defer</button></form>`;
  const questions = openQ.length
    ? openQ.map(d => `<section class="question ${d.status}" id="${esc(d.id)}"><h3>${esc(d.id)} <span class="pill">${esc(d.status)}</span></h3><p>${esc(d.context)}</p>${qform(d)}</section>`).join('\n')
    : '<p class="empty">No open questions.</p>';

  let signHtml;
  if (!sign) signHtml = `<p class="empty">No sign decision yet (status: ${esc(data.status)}).${cli(opts, ` Run <code>bridgie grill ${esc(slug)}</code>.`)}</p>`;
  else if (opts.readonly) signHtml = `<p>${esc(sign.context)}</p>${cli(opts, `<p class="cli">CLI: <code>bridgie sign ${esc(slug)}</code> · <code>bridgie sign ${esc(slug)} --more-evidence</code> · <code>bridgie sign ${esc(slug)} --kill</code></p>`)}`;
  else {
    const pol = st.lanePolicy(st.loadPolicy(root), data.lane, data.risk);
    const reasons = [];
    const nums = st.numbersGate(root, slug, pol); if (nums) reasons.push(nums);
    if (pendingQ.length) reasons.push(`${pendingQ.length} question(s) pending: ${pendingQ.map(x => x.id).join(', ')}`);
    const gate = st.confidenceGate(pol, data, slug);
    if (!gate.ok) reasons.push(gate.reason);
    const blocked = reasons.join('; ');
    const btn = (v, cls) => `<button type="submit" name="answer" value="${esc(v)}" class="${cls}"${blocked && v === 'sign' ? ' disabled' : ''}>${esc(v)}</button>`;
    signHtml = `<form method="post" action="/decide" id="${esc(sign.id)}">${hidden(sign.id)}<p>${esc(sign.context)}</p>${blocked ? `<p class="warn">Sign is blocked: ${esc(blocked)}</p>` : ''}${btn('sign', 'primary')} ${btn('need more evidence', '')} ${btn('kill', 'danger')}</form>`;
  }

  const openByDefault = new Set(['Who', 'Problem in their words', 'Why now', ...(opts.public ? ['Decision log'] : [])]);
  const sections = mdSections(body).filter(s => s.title !== 'Open questions')
    .map(s => `<details${openByDefault.has(s.title) ? ' open' : ''}><summary>${esc(s.title)}</summary>${s.html}</details>`).join('\n');
  const raw = opts.public ? '' : `<p class="raw">Raw files: <code>${esc(st.betPath(root, slug))}</code> · <code>${esc(st.decisionsPath(root, slug))}</code></p>`;
  const waitingList = decisions.filter(d => !['question', 'sign'].includes(d.type) && d.status !== 'answered');
  const waiting = waitingList.length ? `<h2>${opts.public ? 'Waiting for a decision' : 'Waiting for you'}</h2>${waitingList.map(d => decisionCard(root, slug, d, opts)).join('\n')}` : '';
  const showSign = !['signed', 'delivered', 'evaluated'].includes(data.status) || sign;
  const specs = ['requirements.md', 'design.md'].map(f => [f, readIf(join(root, '.bridgie', 'specs', slug, f))]).filter(([, t]) => t && !waitingList.some(d => d.type === 'approve_design'));
  const specHtml = specs.length ? `<h2>Design and requirements</h2>${specs.map(([f, t]) => `<details><summary>${esc(f)}</summary>${f === 'requirements.md' ? requirementsTable(t) : mdDoc(t, ['Decision'])}</details>`).join('\n')}` : '';
  const decide = decideSections(root, slug);
  return page(data.title, fill(T('bet'), { title: esc(data.title), slug: esc(slug), cards, waiting, questions,
    sign: showSign ? `<h2>Sign</h2><div class="signbox">${signHtml}</div>` : '', decide, tasks: tasksTable(root, slug), cost: costSection(root, slug, betCost), specs: specHtml, sections, raw }), opts);
}

// renderAll: read-only pages for every bet, or with { public: true, bets } a progress page for only the
// named bets, with no file paths or command hints (safe to publish).
export function renderAll(root, outDir, { public: pub = false, bets } = {}) {
  const all = st.listBets(root);
  if (pub && !bets?.length) throw new Error('a public page publishes only the bets you name: add --bet <slug> for each');
  const missing = (bets || []).filter(b => !all.includes(b));
  if (missing.length) throw new Error(`no such bet: ${missing.join(', ')}`);
  const opts = { readonly: true, public: pub, bets: bets?.length ? bets : null };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'index.html'), renderInbox(root, opts));
  for (const s of opts.bets || all) writeFileSync(join(outDir, `bet-${s}.html`), renderBet(root, s, opts));
  return outDir;
}

// commitState: same audit trail as the CLI's state_commit (skipped with BRIDGIE_NO_COMMIT=1).
function commitState(root, msg) {
  if (process.env.BRIDGIE_NO_COMMIT === '1') return;
  const git = args => execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    git(['rev-parse', '--is-inside-work-tree']);
    git(['add', '-A', '--', '.bridgie']);
    try { git(['diff', '--cached', '--quiet', '--', '.bridgie']); } catch { git(['commit', '-q', '-m', `bridgie: ${msg}`, '--', '.bridgie']); }
  } catch { /* not a git repository: nothing to commit */ }
}

export const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const sameToken = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p.length === 2));

// serve: the live decision surface (finding 5). Every identity gets its own random access token,
// delivered once in the link this command prints. The token becomes an HttpOnly cookie; every
// decision must carry the same token in a form field (CSRF) and come from the server's own origin.
// The identity a decision is recorded under is the token's identity, never a request field.
//   invites: extra identities (second approvers, teammates on the LAN), one link each.
export function serve(root, { port = 0, host = '127.0.0.1', by = 'unknown', invites = [] } = {}) {
  const tokens = new Map();
  const mint = who => { const t = randomBytes(24).toString('base64url'); tokens.set(t, who); return t; };
  const links = [{ who: by, token: mint(by) }, ...invites.filter(w => w && w !== by).map(who => ({ who, token: mint(who) }))];
  let cookieName = 'bridgie';
  const server = http.createServer((req, res) => {
    const send = (code, html, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', ...headers }); res.end(html); };
    const deny = msg => send(403, page('Not allowed', `<p class="warn">${esc(msg)}</p>`, {}));
    const actualPort = server.address().port;
    // DNS rebinding: on loopback, only answer to loopback host names.
    const hostHeader = (req.headers.host || '').toLowerCase();
    if (LOOPBACK.has(host) && ![...LOOPBACK].some(h => hostHeader === `${h}:${actualPort}`)) return deny('unexpected Host header');
    const url = new URL(req.url, `http://${hostHeader || 'localhost'}`);
    try {
      // First visit: the token in the link becomes a cookie, then the token leaves the address bar.
      const linkToken = url.searchParams.get('t');
      if (req.method === 'GET' && linkToken) {
        if (!tokens.has(linkToken)) return send(401, page('Link not valid', '<p class="warn">This link is not valid for this server. Use the link <code>bridgie open</code> printed.</p>', {}));
        url.searchParams.delete('t');
        return send(303, '', { location: url.pathname + (url.search || ''), 'set-cookie': `${cookieName}=${linkToken}; HttpOnly; SameSite=Lax; Path=/` });
      }
      const token = cookies(req)[cookieName];
      const who = token && tokens.get(token);
      if (!who) return send(401, page('Sign-in link needed', '<p class="warn">Open the link <code>bridgie open</code> printed in your terminal; it carries your access token.</p>', {}));
      const withCsrf = html => html.replace(/<form method="post" action="\/decide"([^>]*)>/g, (m) => `${m}<input type="hidden" name="csrf" value="${esc(token)}">`)
        .replace('</body>', `<p class="cli" style="text-align:center">acting as <b>${esc(who)}</b></p></body>`);
      if (req.method === 'GET' && url.pathname === '/') return send(200, withCsrf(renderInbox(root)));
      const m = url.pathname.match(/^\/bet\/([a-z0-9-]+)$/);
      if (req.method === 'GET' && m) return send(200, withCsrf(renderBet(root, m[1])));
      if (req.method === 'POST' && url.pathname === '/decide') {
        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}`) return deny(`cross-origin request from ${origin} refused`);
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return deny('cross-site request refused');
        let buf = '';
        req.on('data', c => { buf += c; if (buf.length > 1e6) req.destroy(); });
        req.on('end', () => {
          try {
            const p = new URLSearchParams(buf);
            if (!sameToken(p.get('csrf'), token)) return deny('missing or wrong form token; reload the page and try again');
            const slug = p.get('slug'), id = p.get('id'); let answer = p.get('answer'); const text = p.get('text') || undefined;
            if (!slug || !id || !answer) throw new Error('pick an answer first');
            if (answer === '__text__') { if (!text) throw new Error('free-text answer is empty'); answer = text; }
            fl.answer(root, slug, id, answer, { text, by: who, via: st.provenance('surface'), gitSha: fl.featureSha(root, slug) });
            commitState(root, `decide ${slug} ${id}: ${answer} (surface, ${who})`);
            res.writeHead(303, { location: `/bet/${slug}#${id}` }); res.end();
          } catch (e) {
            send(400, page('Not applied', `<p class="warn">${esc(e.message)}</p><p><a href="javascript:history.back()">Back</a></p>`, {}));
          }
        });
        return;
      }
      send(404, page('Not found', '<p>Not found.</p>', {}));
    } catch (e) { send(500, page('Error', `<p class="warn">${esc(e.message)}</p>`, {})); }
  });
  return new Promise(ok => server.listen(port, host, () => {
    const a = server.address();
    cookieName = `bridgie_${a.port}`;             // cookies ignore ports: one name per server
    const shown = host.includes(':') ? `[${host}]` : host;
    const base = `http://${shown}:${a.port}`;
    console.log(`LISTENING ${base}`);
    ok({ server, url: base, links: links.map(l => ({ who: l.who, url: `${base}/?t=${l.token}`, token: l.token })) });
  }));
}

export function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd.exe', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); } catch { /* no browser available; the URL is printed */ }
}

function flag(a, n) { const i = a.indexOf(`--${n}`); return i >= 0 ? a[i + 1] : undefined; }
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [op, ...a] = process.argv.slice(2);
  const root = flag(a, 'root');
  if (op === 'render') { console.log(renderAll(root, flag(a, 'out') || join(root, '.bridgie', 'ui'))); }
  else if (op === 'serve') {
    const invites = a.flatMap((x, i) => (x === '--invite' ? [a[i + 1]] : []));
    const host = flag(a, 'host') || '127.0.0.1';
    serve(root, { port: Number(flag(a, 'port') || 0), host, by: flag(a, 'by') || 'unknown', invites })
      .then(({ links }) => {
        const path = flag(a, 'path') || '/';
        const link = l => l.url.replace('/?t=', `${path}?t=`);
        if (a.includes('--open')) openBrowser(link(links[0]));
        console.log(`OPEN ${link(links[0])}`);
        console.log(`Open ${link(links[0])}  (your link, as ${links[0].who}; Ctrl-C to stop)`);
        for (const l of links.slice(1)) console.log(`Link for ${l.who}: ${link(l)}`);
        if (!LOOPBACK.has(host)) console.log('Listening beyond this machine over plain HTTP: give each link only to its person; anyone holding a link acts as that person.');
      });
  } else { console.error(`surface.mjs: unknown op "${op}"`); process.exit(2); }
}
