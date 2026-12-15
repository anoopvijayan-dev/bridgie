// Build/verify/accept flow on top of state.mjs: tasks, evidence reconciliation, acceptance,
// and the effects of approve_design, ack_risk, unblock and accept decisions.
// Every write still goes through state.mjs's atomic, schema-checked writers.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parse as yparse } from './yaml.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as st from './state.mjs';
import { assertValid } from './schema.mjs';
import { extractLastJson } from '../adapters/lib/extract-json.mjs';
import { calibrationText } from './evals.mjs';
import * as sp from './spec.mjs';

export const acceptancePath = (root, slug) => join(root, '.bridgie', 'acceptance', `${slug}.md`);
const requirementsPath = (root, slug) => join(root, '.bridgie', 'specs', slug, 'requirements.md');

// ---------- requirements and tasks ----------
export function requirementIds(root, slug) {
  const f = requirementsPath(root, slug);
  if (!existsSync(f)) throw new Error(`no requirements.md for bet "${slug}" (run bridgie shape ${slug})`);
  return [...readFileSync(f, 'utf8').matchAll(/^## ([RP][0-9]+)\b/gm)].map(m => m[1]);
}

// requirementRisks: the "risk: <level>" tag on each requirement heading (## R2 · event · risk: money).
export function requirementRisks(root, slug) {
  const f = requirementsPath(root, slug);
  if (!existsSync(f)) return {};
  const out = {};
  for (const m of readFileSync(f, 'utf8').matchAll(/^## ([RP][0-9]+)\b([^\n]*)$/gm)) {
    const r = m[2].match(/risk:\s*([a-z]+)/i);
    if (r && st.RISK_ORDER.includes(r[1].toLowerCase())) out[m[1]] = r[1].toLowerCase();
  }
  return out;
}

// writeSpecFiles: requirements.md and design.md from the shaper's output.
// applyEdits: each {old, new} replaces text that occurs exactly once in the file as it stands
// after the edits before it, so a revision names only what changes (a whole long spec can be
// more than a model returns in one reply).
export function applyEdits(text, edits, name) {
  edits.forEach((e, i) => {
    const at = text.indexOf(e.old);
    const where = `edits["${name}"][${i}] (${JSON.stringify(e.old.slice(0, 60))})`;
    if (at < 0) throw new Error(`${where}: old text not found in ${name}`);
    if (text.indexOf(e.old, at + 1) >= 0) throw new Error(`${where}: old text occurs more than once in ${name}; include more context`);
    text = text.slice(0, at) + e.new + text.slice(at + e.old.length);
  });
  return text;
}

export function writeSpecFiles(root, slug, outputFile) {
  const o = assertValid(st.loadSchema('seat-output'), st.readJson(outputFile), outputFile);
  const files = o.files || {}, edits = o.edits || {};
  const dir = join(root, '.bridgie', 'specs', slug);
  // A file comes whole (files), or as edits to the one already there (a revision).
  const spec = name => {
    if (files[name] !== undefined) return files[name];
    if (!edits[name]) return undefined;
    const f = join(dir, name);
    if (!existsSync(f)) throw new Error(`shaper output edits ${name}, which does not exist yet; send it whole in files`);
    return applyEdits(readFileSync(f, 'utf8'), edits[name], name);
  };
  const req = spec('requirements.md'), design = spec('design.md') ?? o.artifact_md;
  if (!req) throw new Error('shaper output has no files["requirements.md"] (or edits to it)');
  if (!/^## R[0-9]+\b/m.test(req)) throw new Error('requirements.md has no "## R<n>" requirement headings');
  if (!design) throw new Error('shaper output has no files["design.md"] (or edits to it)');
  // The bet's delta (Changes: lines, ## Removed) must fit the living spec as it was when the bet was first shaped.
  const errs = sp.checkDelta(sp.parseDelta(req), sp.parseLiving(sp.ensureBase(root, slug)));
  if (errs.length) throw new Error(`requirements.md does not fit the living spec (.bridgie/spec/requirements.md): ${errs.join('; ')}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'requirements.md'), req.endsWith('\n') ? req : `${req}\n`);
  writeFileSync(join(dir, 'design.md'), design.endsWith('\n') ? design : `${design}\n`);
  return { requirements: join(dir, 'requirements.md'), design: join(dir, 'design.md'), ids: requirementIds(root, slug) };
}

export function loadTasks(root, slug) {
  const f = st.tasksPath(root, slug);
  if (!existsSync(f)) throw new Error(`no tasks.json for bet "${slug}" (run bridgie plan ${slug})`);
  return st.readJson(f);
}
const saveTasks = (root, slug, doc) => st.writeJsonAtomic(st.tasksPath(root, slug), doc, 'tasks');

export function getTask(doc, id) {
  const t = doc.tasks.find(x => x.id === id);
  if (!t) throw new Error(`task ${id} not found`);
  return t;
}
export function setTask(root, slug, id, patch) {
  const doc = loadTasks(root, slug);
  Object.assign(getTask(doc, id), patch);
  saveTasks(root, slug, doc);
  return getTask(doc, id);
}

// planList: the task list a decomposer run produced.
function planList(outputFile) {
  const o = assertValid(st.loadSchema('seat-output'), st.readJson(outputFile), outputFile);
  let raw;
  if (o.files && o.files['tasks.json']) raw = JSON.parse(o.files['tasks.json']);
  else if (o.artifact_md) raw = extractLastJson(o.artifact_md);
  else throw new Error('decomposer output has no tasks (artifact_md json block or files["tasks.json"])');
  const list = Array.isArray(raw) ? raw : raw.tasks;
  if (!Array.isArray(list) || !list.length) throw new Error('decomposer produced an empty task list');
  return list;
}

// taskRecord: a planned task as tasks.json stores it, before any progress.
function taskRecord(t, max) {
  return { id: t.id, title: t.title || t.id, requirements: t.requirements, depends_on: t.depends_on || [], ...(SIZES.includes(t.size) ? { size: t.size } : {}), ...(Array.isArray(t.touches) && t.touches.length && t.touches.every(x => typeof x === 'string' && x.trim()) ? { touches: t.touches.map(x => x.trim()) } : {}), status: 'todo', attempts: 0, max_attempts: max, branch: null, evidence: null, escalation: null };
}

// assertAcyclic: throws on a dependency cycle among these tasks.
function assertAcyclic(list) {
  const deps = Object.fromEntries(list.map(t => [t.id, t.depends_on || []]));
  const seen = {}, visit = (id, path) => {
    if (seen[id] === 'done') return;
    if (seen[id] === 'open') throw new Error(`dependency cycle: ${[...path, id].join(' → ')}`);
    seen[id] = 'open'; for (const d of deps[id]) visit(d, [...path, id]); seen[id] = 'done';
  };
  for (const t of list) visit(t.id, []);
}

// uncoveredRequirements: requirement and property ids no task in the plan lists, e.g. after an
// amended design added some. Empty when there is no plan yet.
export function uncoveredRequirements(root, slug) {
  if (!existsSync(st.tasksPath(root, slug))) return [];
  const tasks = loadTasks(root, slug).tasks;
  return requirementIds(root, slug).filter(r => !tasks.some(t => t.requirements.includes(r)));
}

// extendTasksFromPlan: add a decomposer's tasks for the uncovered requirements to the existing plan.
// Every existing task keeps its status, attempts, branch and evidence. The new tasks must use new
// ids, cover every uncovered requirement, and depend only on tasks that exist. Returns the new tasks.
export function extendTasksFromPlan(root, slug, outputFile) {
  const doc = loadTasks(root, slug);
  const uncovered = uncoveredRequirements(root, slug);
  const list = planList(outputFile);
  const reqs = requirementIds(root, slug);
  const have = new Set(doc.tasks.map(t => t.id)), ids = new Set();
  for (const t of list) {
    if (!/^T[0-9]+$/.test(t.id || '')) throw new Error(`bad task id "${t.id}" (expected T1, T2, …)`);
    if (have.has(t.id)) throw new Error(`task ${t.id} already exists; an extension adds new tasks only`);
    if (ids.has(t.id)) throw new Error(`duplicate task id ${t.id}`);
    ids.add(t.id);
    if (!Array.isArray(t.requirements) || !t.requirements.length) throw new Error(`task ${t.id} maps to no requirement`);
    for (const r of t.requirements) if (!reqs.includes(r)) throw new Error(`task ${t.id} references unknown requirement ${r}`);
  }
  for (const t of list) for (const dep of t.depends_on || []) if (!ids.has(dep) && !have.has(dep)) throw new Error(`task ${t.id} depends on unknown task ${dep}`);
  const still = uncovered.filter(r => !list.some(t => t.requirements.includes(r)));
  if (still.length) throw new Error(`requirements still not covered by any task: ${still.join(', ')}`);
  assertAcyclic([...doc.tasks, ...list]);
  const max = st.loadPolicy(root).retries?.max_attempts || 3;
  const added = list.map(t => taskRecord(t, max));
  doc.tasks.push(...added);
  saveTasks(root, slug, doc);
  for (const [id, risk] of Object.entries(requirementRisks(root, slug))) st.raiseRisk(root, slug, risk, `requirement ${id} is tagged risk: ${risk}`);
  invalidateAcceptance(root, slug, 'plan extended');
  return added;
}

export function writeTasksFromPlan(root, slug, outputFile) {
  const list = planList(outputFile);

  const reqs = requirementIds(root, slug);
  const ids = new Set();
  for (const t of list) {
    if (!/^T[0-9]+$/.test(t.id || '')) throw new Error(`bad task id "${t.id}" (expected T1, T2, …)`);
    if (ids.has(t.id)) throw new Error(`duplicate task id ${t.id}`);
    ids.add(t.id);
    if (!Array.isArray(t.requirements) || !t.requirements.length) throw new Error(`task ${t.id} maps to no requirement`);
    for (const r of t.requirements) if (!reqs.includes(r)) throw new Error(`task ${t.id} references unknown requirement ${r}`);
  }
  for (const t of list) for (const dep of t.depends_on || []) if (!ids.has(dep)) throw new Error(`task ${t.id} depends on unknown task ${dep}`);
  const unmapped = reqs.filter(r => !list.some(t => t.requirements.includes(r)));
  if (unmapped.length) {
    const props = unmapped.filter(r => /^P\d+$/.test(r));
    throw new Error(`requirements not covered by any task: ${unmapped.join(', ')}${props.length ? ' (P ids are correctness properties: each belongs in the task that builds what its Validates: line names)' : ''}`);
  }
  assertAcyclic(list);

  const max = st.loadPolicy(root).retries?.max_attempts || 3;
  const doc = { bet: slug, tasks: list.map(t => taskRecord(t, max)) };
  saveTasks(root, slug, doc);
  // Effective risk (finding 3): a requirement tagged with a higher risk raises the bet's risk.
  for (const [id, risk] of Object.entries(requirementRisks(root, slug))) st.raiseRisk(root, slug, risk, `requirement ${id} is tagged risk: ${risk}`);
  // Re-planning invalidates any acceptance package built from the previous plan (finding 1).
  invalidateAcceptance(root, slug, 're-planned');
  return doc;
}

// ---------- task size ----------
// Risk says how careful a bet must be; size says how much there is to be careful about. A
// three-line change and a locking engine in the same money bet should not cost the same hour.
// The plan gives each task a size; policy.sizes says what each size adds or drops. Risk is the
// floor: a task that builds a requirement tagged at or above sizes.floor_risk, or (once its diff
// is known) changes a risk path, is treated as medium at least, whatever the plan said.
export const SIZES = ['small', 'medium', 'large'];
export function taskProfile(root, slug, id, files = null) {
  const t = getTask(loadTasks(root, slug), id);
  const sizes = st.loadPolicy(root).sizes || {};
  const planned = SIZES.includes(t.size) ? t.size : 'medium';
  let size = planned, reason = null;
  if (planned === 'small') {
    const floor = st.RISK_ORDER.indexOf(sizes.floor_risk || 'data');
    const risks = requirementRisks(root, slug);
    const hot = t.requirements.filter(r => st.RISK_ORDER.indexOf(risks[r] || 'none') >= floor);
    if (hot.length) { size = 'medium'; reason = `it builds ${hot.join(', ')}, tagged risk ${hot.map(r => risks[r]).join(', ')}`; }
    else if (files) {
      const paths = riskOfPaths(root, slug, files).paths;
      if (paths.length) { size = 'medium'; reason = `it changes ${paths.join(', ')}`; }
    }
  }
  const rule = sizes[size] || {};
  return { planned, size, reason, harden: rule.harden, skip_tiers: rule.skip_tiers || [] };
}

export function readyTasks(root, slug) {
  const doc = loadTasks(root, slug);
  const passed = new Set(doc.tasks.filter(t => t.status === 'passed').map(t => t.id));
  return doc.tasks.filter(t =>
    (t.status === 'todo' || (t.status === 'failed' && t.attempts < t.max_attempts)) &&
    t.depends_on.every(d => passed.has(d)));
}

// touchesOverlap: could two tasks' declared paths name the same file? Patterns are compared on the
// fixed part before their first wildcard, so the answer errs towards "yes" ("**/x.py" overlaps all).
const fixedPart = p => p.replace(/\\/g, '/').replace(/^\.\//, '').split(/[*?[{]/)[0];
export function touchesOverlap(a = [], b = []) {
  for (const x of a) for (const y of b) { const fx = fixedPart(x), fy = fixedPart(y); if (fx.startsWith(fy) || fy.startsWith(fx)) return [x, y]; }
  return null;
}
// pickBatch: up to n ready tasks to build side by side. Ready already means every dependency
// passed, so no task in the batch needs another's code. A task that declares the files it touches
// (`touches`, from the plan) is held for a later batch when they overlap with a task already picked:
// two builders in one file end in a merge conflict and a rebuild. Tasks that declare nothing are
// taken on the plan's word that they are independent; verify catches a conflict if they were not.
export function pickBatch(root, slug, n) {
  const picked = [], held = [];
  for (const t of readyTasks(root, slug)) {
    if (picked.length >= n) break;
    const clash = picked.map(p => [p, touchesOverlap(p.touches, t.touches)]).find(([, o]) => o);
    if (clash) held.push({ task: t.id, with: clash[0].id, paths: clash[1] });
    else picked.push(t);
  }
  return { batch: picked.map(t => t.id), held };
}

export function startAttempt(root, slug, id, branch) {
  const doc = loadTasks(root, slug);
  const t = getTask(doc, id);
  if (t.status === 'blocked') throw new Error(`task ${id} is blocked: ${t.escalation || ''}; answer its unblock decision first`);
  if (t.status === 'passed') throw new Error(`task ${id} already passed`);
  if (t.attempts >= t.max_attempts) throw new Error(`task ${id} has used all ${t.max_attempts} attempts`);
  t.attempts += 1; t.status = 'in_progress'; t.branch = branch;
  saveTasks(root, slug, doc);
  return t;
}

// recoverAttempts: tasks left in_progress by a run that is gone (a killed terminal, a restarted
// container) go back to being buildable, and the attempt the dead run started is not counted: it
// never finished, so it is no evidence about the task. Whatever the run left in the task worktree
// stays there for the next attempt. Does nothing while a live agent run holds the seat lock.
export function recoverAttempts(root, slug) {
  if (st.seatLock(root)) return [];
  const doc = loadTasks(root, slug);
  const stuck = doc.tasks.filter(t => t.status === 'in_progress');
  for (const t of stuck) {
    t.attempts = Math.max(0, t.attempts - 1);
    t.status = t.attempts === 0 ? 'todo' : 'failed';
    const note = 'the last attempt was interrupted before it finished (its process ended); it is not counted';
    t.escalation = t.escalation ? `${t.escalation} | ${note}` : note;
  }
  if (stuck.length) saveTasks(root, slug, doc);
  return stuck.map(t => t.id);
}

// unstartAttempt: an attempt that never ran (every model CLI that could take the seat was at its
// usage limit) is not evidence about the task: it is not counted, and the task is buildable again.
export function unstartAttempt(root, slug, id, note = '') {
  const doc = loadTasks(root, slug);
  const t = getTask(doc, id);
  if (t.status !== 'in_progress') return t;
  t.attempts = Math.max(0, t.attempts - 1);
  t.status = t.attempts === 0 ? 'todo' : 'failed';
  if (note) t.escalation = t.escalation ? `${t.escalation} | ${note}` : note;
  saveTasks(root, slug, doc);
  return t;
}

// failAttempt: the producer could not finish (adapter error, bad output, edited .bridgie/).
export function failAttempt(root, slug, id, reason) {
  const doc = loadTasks(root, slug);
  const t = getTask(doc, id);
  if (t.attempts >= t.max_attempts) {
    t.status = 'blocked';
    t.escalation = `blocked after ${t.attempts} attempts. Last: ${reason}`;
    saveTasks(root, slug, doc);
    ensureDecision(root, slug, 'unblock', `Task ${id} "${t.title}" is ${t.escalation}`,
      ['retry with guidance', 'take over manually', 'kill task'], { task: id, allow_free_text: true });
  } else {
    t.status = 'failed';
    t.escalation = `attempt ${t.attempts} of ${t.max_attempts} failed: ${reason}`;
    saveTasks(root, slug, doc);
  }
  return t;
}

// stampTask: the runner, not the model, decides which task an output belongs to.
export function stampTask(file, id) {
  const o = st.readJson(file);
  if (o.task !== id) { o.task = id; writeFileSync(file, JSON.stringify(o, null, 2) + '\n'); }
}

export const allPassed = (root, slug) => loadTasks(root, slug).tasks.every(t => t.status === 'passed');

// ---------- evidence ----------
// reconcile: combine the reviewer's evidence with mechanical rows; every requirement on the task
// needs a passing row (a missing row is not_proven, R4); blocker/major findings fail the task.
// On pass the task stays in "verify" until the runner has merged it (markPassed).
export function reconcile(root, slug, id, reviewerFile, mechanicalRows, outFile) {
  const doc = loadTasks(root, slug);
  const t = getTask(doc, id);
  const rev = assertValid(st.loadSchema('evidence'), st.readJson(reviewerFile), reviewerFile);
  // Every reviewer row counts (finding 2): a requirement is proven only when it has at least one
  // row and every one of its rows passes. Rows for ids outside the task still count.
  const missing = r => ({ id: r, tier: 'adversarial', check: 'no evidence row from the reviewer', result: 'not_proven', artifact: null });
  const criteria = [
    ...t.requirements.flatMap(r => { const rs = rev.criteria.filter(c => c.id === r); return rs.length ? rs : [missing(r)]; }),
    ...rev.criteria.filter(c => !t.requirements.includes(c.id)),
  ];
  const rows = [...criteria, ...mechanicalRows];
  const serious = rev.findings.filter(f => f.severity === 'blocker' || f.severity === 'major');
  // The reviewer's own verdict can only make the result stricter, never looser.
  let verdict = 'pass';
  if (rows.some(r => r.result === 'fail') || serious.length || rev.verdict === 'fail') verdict = 'fail';
  else if (rows.some(r => r.result !== 'pass') || rev.verdict !== 'pass') verdict = 'not_proven';
  const evidence = { task: id, criteria: rows, findings: rev.findings, verdict, verifier: rev.verifier };
  st.writeJsonAtomic(outFile, evidence, 'evidence');

  if (verdict !== 'pass') {
    const why = [
      ...rows.filter(r => r.result !== 'pass').map(r => `${r.id} ${r.result} (${r.check})`),
      ...serious.map(f => `${f.severity}: ${f.claim}${f.file ? ` at ${f.file}:${f.line ?? '?'}` : ''}`),
      ...(rev.verdict !== 'pass' ? [`reviewer verdict ${rev.verdict}`] : []),
    ].join('; ');
    t.evidence = outFile;
    if (t.attempts >= t.max_attempts) {
      t.status = 'blocked';
      t.escalation = `blocked after ${t.attempts} attempts. Last verdict ${verdict}: ${why}`;
      saveTasks(root, slug, doc);
      // What stands between the task and a pass is the reviewer's findings alone when every tier
      // the runner ran passed: only then can the owner accept them as known limitations.
      const tiersPassed = mechanicalRows.every(r => r.result === 'pass');
      ensureDecision(root, slug, 'unblock', `Task ${id} "${t.title}" is ${t.escalation}`,
        ['retry with guidance', 'take over manually', ...(tiersPassed ? [ACCEPT_LIMITATIONS] : []), 'kill task'], { task: id, allow_free_text: true });
    } else {
      t.status = 'failed';
      t.escalation = `attempt ${t.attempts} of ${t.max_attempts} ${verdict}: ${why}`;
      saveTasks(root, slug, doc);
    }
  } else {
    t.evidence = outFile;
    saveTasks(root, slug, doc);
  }
  return { verdict, evidence };
}

export function markPassed(root, slug, id, evidenceFile, extra = {}) {
  return setTask(root, slug, id, { status: 'passed', evidence: evidenceFile, escalation: null, ...extra });
}

// ---------- accepted limitations ----------
// A review that never converges is a decision the owner has not been offered. When a task is
// blocked by the reviewer's findings alone (every tier the runner ran passed), the owner can accept
// those findings as known limitations, with a reason. The acceptance is bound to the commit that
// was reviewed: verify then re-checks the tiers for that commit and merges without asking the
// reviewer again. The findings stay on the task, are shown to later reviewers so they are not
// raised again, and are listed in the acceptance package. Nothing is hidden: the evidence keeps
// the reviewer's verdict.
export const ACCEPT_LIMITATIONS = 'accept as limitations';
export function acceptLimitations(root, slug, id, { by, text }) {
  if (!text) throw new Error(`"${ACCEPT_LIMITATIONS}" needs the reason (--text): why these findings are acceptable`);
  const t = getTask(loadTasks(root, slug), id);
  if (!t.evidence || !existsSync(t.evidence)) throw new Error(`task ${id} has no review evidence to accept findings from`);
  const ev = st.readJson(t.evidence);
  const failedTiers = ev.criteria.filter(c => c.tier !== 'adversarial' && c.result !== 'pass');
  if (failedTiers.length) throw new Error(`task ${id} has failing tiers (${failedTiers.map(c => c.id).join(', ')}); a limitation cannot cover a failing check`);
  let sha = null;
  try { sha = st.readJson(join(resolve(t.evidence, '..'), 'mechanical-key.json')).sha || null; } catch { /* a review from before tier results were keyed by commit */ }
  const findings = ev.findings.filter(f => f.severity === 'blocker' || f.severity === 'major').map(f => ({ severity: f.severity, claim: f.claim, file: f.file ?? null, line: f.line ?? null }));
  const rows = ev.criteria.filter(c => c.tier === 'adversarial' && c.result !== 'pass').map(c => ({ id: c.id, result: c.result, check: c.check }));
  setTask(root, slug, id, { status: 'verify', accepted: { by, at: st.now(), reason: text, sha, evidence: t.evidence, findings, criteria: rows } });
  return `task ${id}: ${findings.length} finding(s) and ${rows.length} unproven row(s) accepted as known limitations by ${by}; bridgie verify ${slug} --task ${id} re-checks the tiers and merges`;
}
// limitations: every accepted limitation of a bet, for the reviewer's context and the acceptance package.
export function limitations(root, slug) {
  if (!existsSync(st.tasksPath(root, slug))) return [];
  return loadTasks(root, slug).tasks.filter(t => t.accepted && (t.accepted.findings?.length || t.accepted.criteria?.length))
    .map(t => ({ task: t.id, title: t.title, ...t.accepted }));
}
export function limitationsText(root, slug) {
  const all = limitations(root, slug);
  if (!all.length) return '';
  return all.map(l => [`### ${l.task}: accepted by ${l.by} on ${String(l.at).slice(0, 10)}`, `Reason: ${l.reason}`,
    ...l.findings.map(f => `- ${f.severity}: ${f.claim}${f.file ? ` (${f.file}:${f.line ?? '?'})` : ''}`),
    ...l.criteria.map(c => `- ${c.id} ${c.result}: ${c.check}`)].join('\n')).join('\n\n');
}

// ---------- review record and review debt ----------
// reviewDebt: passed tasks whose review was by the producer's own model family (same), and ones
// passed before Bridgie recorded who reviewed (unknown). A second-family review clears the debt.
export function reviewDebt(root, slug) {
  if (!existsSync(st.tasksPath(root, slug))) return { same: [], unknown: [] };
  const passed = loadTasks(root, slug).tasks.filter(t => t.status === 'passed');
  return {
    same: passed.filter(t => t.review && t.review.cross_family === false && !t.review.rereview?.cross_family).map(t => t.id),
    unknown: passed.filter(t => !t.review).map(t => t.id),
  };
}

// ---------- verification planning ----------
export function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const RISK_ORDER = st.RISK_ORDER;
export function riskOfPaths(root, slug, files) {
  const bet = st.readFm(st.betPath(root, slug)).data;
  const policy = st.loadPolicy(root);
  const laneFile = join(st.HOME, 'lanes', bet.lane, 'risk-paths.yaml');
  const rules = [
    ...(existsSync(laneFile) ? yparse(readFileSync(laneFile, 'utf8')).paths || [] : []),
    ...(policy.lanes?.[bet.lane]?.risk_paths || []),
  ].map(r => ({ re: globToRegex(r.glob), risk: r.risk }));
  let risk = 'none'; const paths = [];
  for (const f of files) {
    const hit = rules.filter(r => r.re.test(f)).map(r => r.risk).sort((a, b) => RISK_ORDER.indexOf(b) - RISK_ORDER.indexOf(a))[0];
    if (!hit) continue;
    paths.push(`${f} (${hit})`);
    if (RISK_ORDER.indexOf(hit) > RISK_ORDER.indexOf(risk)) risk = hit;
  }
  const effective = st.maxRisk(bet.risk, risk);
  const needs_ack = !!st.lanePolicy(policy, bet.lane, effective).human_ack_before_build && effective !== 'none';
  return { risk, paths, needs_ack, effective };
}

function detectStacks(wt) {
  const stacks = [];
  const has = (dir, test) => existsSync(dir) && readdirSync(dir).some(test);
  if (has(wt, f => f.endsWith('.sln')) || has(join(wt, 'src'), f => f.endsWith('.sln'))) stacks.push('dotnet');
  if (existsSync(join(wt, 'package.json'))) stacks.push('node');
  if (['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt'].some(f => existsSync(join(wt, f)))) stacks.push('python');
  return stacks;
}

// Tiers the runner runs as commands; "adversarial" is the reviewer seat and "human" is acceptance.
export const COMMAND_TIERS = ['mechanical', 'specified', 'contracts', 'invariants', 'behavioural', 'dual_run', 'mutation'];
// The mutation tier needs no project setup: with no command of its own it runs Bridgie's built-in
// check (runner/mutate.mjs) with the specified tier's test commands.
export const BUILTIN_MUTATION = `"${process.execPath}" "${join(st.HOME, 'bin', 'bridgie.mjs')}" mutate`;

// mechanicalPlan: commands for every command tier the policy requires at the bet's risk.
// A required tier with no command is returned as { tier, cmd: null, missing: true } so verify
// records it as not_proven instead of silently dropping it (finding 3).
export function mechanicalPlan(root, slug, wt, skip = []) {
  const bet = st.readFm(st.betPath(root, slug)).data;
  const policy = st.loadPolicy(root);
  const tiers = st.lanePolicy(policy, bet.lane, bet.risk).tiers || policy.lanes?.[bet.lane]?.tiers_default || ['mechanical'];
  // `skip`: tiers a small task drops (taskProfile). mechanical and specified are never dropped:
  // every change is linted, built and tested.
  const dropped = skip.filter(t => !['mechanical', 'specified'].includes(t));
  const commandTiers = COMMAND_TIERS.filter(t => tiers.includes(t) && !dropped.includes(t));
  const project = policy.verify?.commands;
  let byTier;
  if (project) byTier = t => project[t] || [];
  else {
    const laneFile = join(st.HOME, 'lanes', bet.lane, 'verifiers.yaml');
    const lane = existsSync(laneFile) ? yparse(readFileSync(laneFile, 'utf8')).tiers || {} : {};
    const stacks = detectStacks(wt);
    // the interpreter is `python` on Windows and `python3` where only that name is installed
    const py = c => c.replace(/^python /, process.platform === 'win32' ? 'python ' : 'python3 ');
    byTier = t => stacks.flatMap(sk => (lane[t]?.[sk] || []).map(py));
  }
  return commandTiers.flatMap(t => {
    const cmds = byTier(t);
    if (!cmds.length && t === 'mutation') return [{ tier: t, cmd: BUILTIN_MUTATION, builtin: true }];
    return cmds.length ? cmds.map(cmd => ({ tier: t, cmd })) : [{ tier: t, cmd: null, missing: true }];
  });
}

// producerVendor: vendor of the newest producer run (implementer/hardener) for a task.
export function producerVendor(root, slug, task) {
  const d = st.runsDir(root, slug);
  let best = null;
  for (const run of existsSync(d) ? readdirSync(d) : []) {
    if (!/^(implementer|hardener)-/.test(run)) continue;
    const claim = join(d, run, 'claim.json'), caps = join(d, run, 'adapter.json');
    if (!existsSync(claim) || !existsSync(caps)) continue;
    try { if (st.readJson(claim).task !== task) continue; } catch { continue; }
    const m = statSync(claim).mtimeMs;
    if (!best || m > best.m) best = { m, vendor: st.readJson(caps).vendor };
  }
  return best ? best.vendor : '';
}

export function crossFamily(root, slug) {
  const bet = st.readFm(st.betPath(root, slug)).data;
  return !!st.lanePolicy(st.loadPolicy(root), bet.lane, bet.risk).cross_family;
}

// ---------- decisions ----------
export function ensureDecision(root, slug, type, context, options, extra = {}) {
  const doc = st.loadDecisions(root, slug);
  const open = doc.decisions.find(d => d.type === type && d.status !== 'answered' && (extra.task ? d.task === extra.task : true));
  if (open && !(extra.risk && open.risk !== extra.risk)) return open;
  if (open) st.supersedeDecision(root, slug, open.id, `superseded: risk is now ${extra.risk}`);
  return st.addDecision(root, slug, { type, context, options, allow_free_text: extra.allow_free_text ?? true, task: extra.task, risk: extra.risk });
}

const latest = (root, slug, type) => st.loadDecisions(root, slug).decisions.filter(d => d.type === type && d.status === 'answered' && d.answer !== 'superseded').pop();
export const designApproved = (root, slug) => latest(root, slug, 'approve_design')?.answer === 'approve';
// An ack covers the risk level it was given for; a later raise needs a new ack (finding 3).
export function ackRecorded(root, slug) {
  const d = latest(root, slug, 'ack_risk');
  if (d?.answer !== 'ack') return false;
  const risk = st.readFm(st.betPath(root, slug)).data.risk;
  return st.RISK_ORDER.indexOf(d.risk || 'none') >= st.RISK_ORDER.indexOf(risk);
}
export const ackDeclined = (root, slug) => latest(root, slug, 'ack_risk')?.answer === 'decline';

function effectFor(root, slug, extra) {
  return (d, answer, { by, text, via }) => {
    if (d.type === 'governance') return governanceEffect(root, slug, answer, by);
    if (d.type === 'budget') return budgetEffect(root, slug, answer, { by, text });
    if (d.type === 'approve_design') return answer === 'approve' ? 'design approved' : `changes requested${text ? `: ${text}` : ''}; re-run bridgie shape ${slug}`;
    if (d.type === 'ack_risk') return answer === 'ack' ? 'risk paths acknowledged' : 'declined; build and verify stay stopped';
    if (d.type === 'unblock') {
      const id = d.task;
      if (answer === 'retry with guidance') {
        const t = loadTasks(root, slug).tasks.find(x => x.id === id);
        setTask(root, slug, id, { status: 'failed', max_attempts: t.max_attempts + 1, escalation: `${t.escalation || ''}${text ? ` | guidance: ${text}` : ''}` });
        return `task ${id} gets one more attempt`;
      }
      if (answer === ACCEPT_LIMITATIONS) return acceptLimitations(root, slug, id, { by, text });
      if (answer === 'take over manually') { setTask(root, slug, id, { status: 'verify' }); return `task ${id} handed to ${by}; commit in its worktree, then bridgie verify ${slug} --task ${id}`; }
      if (answer === 'kill task') { setTask(root, slug, id, { escalation: `killed by ${by}` }); return `task ${id} killed; re-plan the bet to continue`; }
    }
    if (d.type === 'spec_drift') {
      if (answer === 'still holds' && !text) throw new Error('"still holds" needs the reason (--text)');
      return answer === 'amend the design' ? `the design is re-opened; re-run bridgie shape ${slug}, approve it, then bridgie accept ${slug}` : `still holds: ${text || answer}`;
    }
    if (d.type === 'accept') return acceptEffect(root, slug, answer, { by, text, via, gitSha: extra.gitSha, override: extra.override });
    if (d.type === 'confidence') {
      const m = answer.match(/^accept (opinion|anecdote|data|test)$/);
      if (m) { st.setFm(st.betPath(root, slug), { confidence: m[1] }, 'bet'); return `confidence set to ${m[1]}`; }
      return 'confidence unchanged';
    }
    return null;
  };
}

// ---------- plan checks ----------
// requirementSections: { id: text } for every "## R1 · …" / "## P1 · …" section of requirements.md.
export function requirementSections(root, slug) {
  const f = requirementsPath(root, slug);
  if (!existsSync(f)) return {};
  const out = {};
  // Each section ends at the next "## " heading (## Removed is not part of the last requirement), and a
  // "Changes: <living id>" line names the living spec, not a requirement of this bet.
  const parts = readFileSync(f, 'utf8').split(/^(?=## )/m);
  for (const p of parts) { const m = p.match(/^## ([RP][0-9]+)\b/); if (m) out[m[1]] = p.replace(/^Changes:.*\n?/gm, ''); }
  return out;
}
// planWarnings: tasks whose requirements lean on something a task they do not depend on builds.
// A requirement's text that names another requirement ("as R41 defines", "Validates: R2") needs that
// one built first. When it is built later — or by a task that depends on this one — the task cannot
// be verified against it, and review fails for a reason no retry fixes. Warnings, not errors: a
// mention is not always a dependency, and the planner or the owner decides.
export function planWarnings(root, slug) {
  const tasks = loadTasks(root, slug).tasks;
  const sections = requirementSections(root, slug);
  const owner = {};                                  // requirement → the first task that builds it
  for (const t of tasks) for (const r of t.requirements) owner[r] ??= t.id;
  const byId = Object.fromEntries(tasks.map(t => [t.id, t]));
  const reach = (id, seen = new Set()) => { for (const d of byId[id]?.depends_on || []) if (!seen.has(d)) { seen.add(d); reach(d, seen); } return seen; };
  const out = [];
  for (const t of tasks) {
    const deps = reach(t.id);
    const said = new Set();
    for (const r of t.requirements) {
      if (owner[r] !== t.id) continue;
      const text = (sections[r] || '').replace(/^## [^\n]*\n/, '');
      for (const q of new Set(text.match(/(?<![\w.-])[RP][0-9]+\b/g) || [])) {
        const o = owner[q];
        if (!o || o === t.id || deps.has(o) || said.has(`${q}`)) continue;
        said.add(q);
        out.push(reach(o).has(t.id)
          ? `${t.id} builds ${r}, whose text refers to ${q}, but ${q} is built by ${o}, which depends on ${t.id}: ${t.id} cannot be verified against ${q} until ${o} exists. Build ${r} and ${q} in one task, or move ${r} to ${o}`
          : `${t.id} builds ${r}, whose text refers to ${q}, but ${q} is built by ${o}, which ${t.id} does not depend on: add ${o} to ${t.id}'s depends_on, or say why ${r} does not need ${q}`);
      }
    }
  }
  return out;
}

// ---------- cost ----------
// costByTask: where a bet's time went. One row per task (and one for the bet's own seats: shaping,
// planning, packaging): attempts, seat runs, and seconds split into build (implementer, hardener),
// review, and checks (the command tiers). Tokens and money are summed when adapters report them.
// entryTokens: every token a run used (input, output, cache reads and writes), or null when its CLI
// reported none.
export function entryTokens(e) {
  if (typeof e.tokens_total === 'number') return e.tokens_total;
  const parts = [e.tokens_in, e.tokens_out, e.tokens_cache_read, e.tokens_cache_write].filter(v => typeof v === 'number');
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}
const COST_KIND = { implementer: 'build', hardener: 'build', reviewer: 'review', tiers: 'checks' };
// costEntries: every cost entry a bet's runs recorded, oldest run first, each with its run dir name
// and its task (the entry's own, else the run's claim or evidence, else '(bet)').
function costEntries(root, slug) {
  const taskOf = dir => {
    for (const f of ['claim.json', 'evidence.json']) {
      const p = join(dir, f);
      if (existsSync(p)) { try { const t = st.readJson(p).task; if (typeof t === 'string') return t; } catch { /* a half-written file */ } }
    }
    return null;
  };
  const out = [];
  const d = st.runsDir(root, slug);
  for (const run of existsSync(d) ? readdirSync(d).sort() : []) {
    const c = join(d, run, 'cost.json');
    if (!existsSync(c)) continue;
    let entries; try { entries = st.readJson(c).entries; } catch { continue; }
    let fallback;
    for (const e of Array.isArray(entries) ? entries : []) {
      if (!e.task && fallback === undefined) fallback = taskOf(join(d, run));
      out.push({ run, e, task: e.task || fallback || '(bet)' });
    }
  }
  return out;
}
export function costByTask(root, slug) {
  const tasks = existsSync(st.tasksPath(root, slug)) ? loadTasks(root, slug).tasks : [];
  const rows = new Map();
  const row = id => { if (!rows.has(id)) rows.set(id, { task: id, runs: 0, build: 0, review: 0, checks: 0, other: 0, seconds: 0, tokens: null, usd: null, unreported: 0 }); return rows.get(id); };
  for (const { e, task } of costEntries(root, slug)) {
    const r = row(task);
    const s = e.duration_s || 0;
    r.runs++; r.seconds += s; r[COST_KIND[e.seat] || 'other'] += s;
    if (typeof e.usd === 'number') r.usd = (r.usd || 0) + e.usd;
    const tok = entryTokens(e);
    if (tok !== null) r.tokens = (r.tokens || 0) + tok;
    else if (e.seat !== 'tiers' && typeof e.usd !== 'number') r.unreported++;       // a model run whose CLI said nothing about usage
  }
  const out = [];
  for (const t of tasks) { const r = row(t.id); out.push({ ...r, title: t.title, size: t.size || null, status: t.status, attempts: t.attempts }); rows.delete(t.id); }
  for (const r of rows.values()) out.push({ ...r, title: r.task === '(bet)' ? 'shaping, planning, packaging' : 'not in the current plan', size: null, status: null, attempts: null });
  return out;
}
// seatRunsCost: one row per recorded seat run (the per-seat breakdown on the bet page).
export function seatRunsCost(root, slug) {
  const num = v => (typeof v === 'number' ? v : null);
  return costEntries(root, slug).map(({ run, e, task }) => {
    const cache = [e.tokens_cache_read, e.tokens_cache_write].filter(v => typeof v === 'number');
    return {
      run, task,
      seat: e.seat || run,
      model: e.model || '-',
      seconds: e.duration_s || 0,
      tokens_in: num(e.tokens_in),
      tokens_out: num(e.tokens_out),
      tokens_cache: cache.length ? cache.reduce((a, b) => a + b, 0) : null,
      tokens_total: entryTokens(e),
      usd: num(e.usd),
    };
  });
}
export const durText = s => s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.round((s % 3600) / 60)).padStart(2, '0')}m` : s >= 60 ? `${Math.round(s / 60)}m` : `${s}s`;
const dur = durText;
// isolation: of the runs that wrote code and recorded it, how many were sandboxed.
export function isolation(root, slug) {
  let runs = 0, sandboxed = 0;
  const d = st.runsDir(root, slug);
  for (const run of existsSync(d) ? readdirSync(d) : []) {
    const c = join(d, run, 'cost.json');
    if (!existsSync(c)) continue;
    let entries; try { entries = st.readJson(c).entries; } catch { continue; }
    for (const e of entries) if (e.sandbox) { runs++; if (e.sandbox === 'os' || e.sandbox === 'builtin') sandboxed++; }
  }
  return { runs, sandboxed };
}
export const tokensText = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
// costTotals: the bet's totals, and cost per accepted task — everything spent (failed attempts,
// planning and review included) divided by the tasks that passed.
export function costTotals(rows) {
  const sum = k => rows.reduce((n, r) => n + (r[k] || 0), 0);
  const usd = rows.some(r => r.usd !== null) ? sum('usd') : null, tokens = rows.some(r => r.tokens !== null) ? sum('tokens') : null;
  const passed = rows.filter(r => r.status === 'passed').length;
  return { runs: sum('runs'), seconds: sum('seconds'), tokens, usd, unreported: sum('unreported'), passed, usd_per_passed: usd !== null && passed ? usd / passed : null };
}
export function betCost(root, slug) {
  const rows = costByTask(root, slug);
  return { rows, ...costTotals(rows) };
}
// ---------- budget guard ----------
// The bet's appetite (tokens_usd) is a ceiling, not a note: once the list-price cost the model CLIs
// report reaches it, the Build loop stops and the owner decides. Learned on a bet signed at $150
// that spent $817 with nobody asked. Runs whose CLI reports no cost are not counted.
export const RAISE_BUDGET = 'raise the budget', NO_CAP = 'no cap for this bet';
export const usdText = n => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
export function budgetStatus(root, slug) {
  const policy = st.loadPolicy(root);
  const guard = policy.budget?.stop_at_appetite !== false;
  const w = policy.budget?.warn_at;
  const warnAt = typeof w === 'number' && w > 0 && w <= 1 ? w : 0.8;
  const app = st.readFm(st.betPath(root, slug)).data.appetite || {};
  const budget = typeof app.tokens_usd === 'number' && app.tokens_usd > 0 ? app.tokens_usd : null;
  const { usd: spent, unreported } = betCost(root, slug);
  const base = { spent, budget, unreported, no_cap: app.no_cap === true, share: null, warn: false, over: false };
  if (budget === null || spent === null || base.no_cap) return base;
  const share = spent / budget;
  const over = guard && spent >= budget;
  return { ...base, share, over, warn: !over && share >= warnAt };
}
// budgetText: one line for status and warnings, e.g. "$8.50 of its $10 budget (85%)".
export const budgetText = s => `$${s.spent.toFixed(2)} of its ${usdText(s.budget)} budget (${Math.round(s.share * 100)}%)`;
// budgetGate: null when the bet may spend on; otherwise the decision raised for the owner.
export function budgetGate(root, slug) {
  const s = budgetStatus(root, slug);
  if (!s.over) return null;
  const bet = st.readFm(st.betPath(root, slug)).data;
  const more = s.unreported ? ` ${s.unreported} run(s) reported no cost, so the real figure is higher.` : '';
  const context = `"${bet.title}" has used $${s.spent.toFixed(2)} of its ${usdText(s.budget)} budget, at the list price the model CLIs report.${more} Raise the budget (--text, the new amount in US dollars) or lift the cap for this bet. To stop here, leave this unanswered.`;
  const d = ensureDecision(root, slug, 'budget', context, [RAISE_BUDGET, NO_CAP], { allow_free_text: false });
  return { spent: s.spent, budget: s.budget, decision: d.id,
    message: `${slug} has used $${s.spent.toFixed(2)} of its ${usdText(s.budget)} budget at list price.${more} The owner decides ${d.id}: bridgie decide ${slug} ${d.id} "${RAISE_BUDGET}" --text <new budget in USD> | "${NO_CAP}" (or bridgie open ${slug}); to stop here, leave it unanswered` };
}
function budgetEffect(root, slug, answer, { by, text }) {
  const file = st.betPath(root, slug);
  const bet = st.readFm(file).data;
  if (by !== bet.owner) throw new Error(`only the owner "${bet.owner}" can change the budget of "${slug}" (acting as "${by}")`);
  const app = bet.appetite || {};
  if (answer === NO_CAP) { st.setFm(file, { appetite: { ...app, no_cap: true } }, 'bet'); return 'no cap for this bet: the budget guard is off for it'; }
  const m = String(text ?? '').trim().match(/^\$?\s*(\d+(?:\.\d+)?)$/);
  if (!m) throw new Error(`"${RAISE_BUDGET}" needs the new budget in US dollars (--text 300)`);
  const n = Number(m[1]);
  const spent = betCost(root, slug).usd || 0;
  if (n <= spent) throw new Error(`the new budget must be above the $${spent.toFixed(2)} already spent`);
  st.setFm(file, { appetite: { ...app, tokens_usd: n } }, 'bet');
  return `budget raised from ${usdText(app.tokens_usd)} to ${usdText(n)}`;
}

export function costTable(rows) {
  const t = costTotals(rows);
  const money = t.usd !== null, toks = t.tokens !== null;
  const head = ['Task', 'Size', 'Status', 'Attempts', 'Runs', 'Build', 'Review', 'Checks', 'Other', 'Total', ...(toks ? ['Tokens'] : []), ...(money ? ['Cost'] : [])];
  const body = [...rows].sort((a, b) => b.seconds - a.seconds).map(r => [r.task, r.size || '-', r.status || '-', r.attempts ?? '-', r.runs, dur(r.build), dur(r.review), dur(r.checks), dur(r.other), dur(r.seconds),
    ...(toks ? [r.tokens === null ? '-' : tokensText(r.tokens)] : []), ...(money ? [r.usd === null ? '-' : `$${r.usd.toFixed(2)}`] : [])].map(String));
  const w = head.map((h, i) => Math.max(h.length, ...body.map(b => b[i].length)));
  const line = cells => cells.map((c, i) => c.padEnd(w[i])).join('  ').trimEnd();
  let foot = `${t.runs} runs, ${dur(t.seconds)} of agent and check time`;
  if (!toks && !money) foot += '; the model CLIs did not report tokens or cost';
  else {
    if (toks) foot += `; ${tokensText(t.tokens)} tokens`;
    if (money) foot += `; $${t.usd.toFixed(2)} at list price${t.usd_per_passed !== null ? ` ($${t.usd_per_passed.toFixed(2)} per passed task, everything included)` : ''}`;
    if (t.unreported) foot += `. ${t.unreported} model run(s) reported no usage, so the real figures are higher`;
    if (money) foot += '. Cost is what the CLI computed from list prices: on a subscription it is not a bill';
  }
  return [line(head), ...body.map(line), '', foot].join('\n');
}

// ---------- governance lock ----------
// A bet is signed under a set of rules (tiers, approvers, cross-family review, who may decide). If
// policy is later made weaker, nothing applies silently: build, verify and accept stop, and the owner
// decides whether the bet moves to the new rules or the policy file goes back.
export const ACCEPT_CHANGE = 'accept the change', KEEP_SIGNED = 'keep the signed rules';
// governanceDrift: how today's policy is weaker than the rules the bet was signed under ([] = it is not).
export function governanceDrift(root, slug) {
  const bet = st.readFm(st.betPath(root, slug)).data;
  if (!bet.governance?.rules) return [];              // signed before rules were recorded
  return st.governanceDrift(bet.governance.rules, st.governanceRules(root, bet.lane, bet.risk));
}
// governanceGate: null when the bet may go on; otherwise the drift and the decision raised for it.
export function governanceGate(root, slug) {
  const drift = governanceDrift(root, slug);
  if (!drift.length) return null;
  const bet = st.readFm(st.betPath(root, slug)).data;
  const context = `Policy changed after "${bet.title}" was signed, and this bet would now be held to less: ${drift.join('; ')}. Accept the change for this bet, or keep the rules it was signed under (then put policy.yaml back).`;
  const last = latest(root, slug, 'governance');
  if (last?.answer === KEEP_SIGNED && last.context === context) return { drift, decision: last.id, kept: true };
  const d = ensureDecision(root, slug, 'governance', context, [ACCEPT_CHANGE, KEEP_SIGNED], { allow_free_text: false });
  return { drift, decision: d.id, kept: false };
}
function governanceEffect(root, slug, answer, by) {
  const bet = st.readFm(st.betPath(root, slug)).data;
  if (answer !== ACCEPT_CHANGE) return 'the signed rules stand; build, verify and accept stay stopped until policy.yaml meets them again';
  if (by !== bet.owner) throw new Error(`only the owner "${bet.owner}" can move this bet to weaker rules (acting as "${by}")`);
  st.setFm(st.betPath(root, slug), { governance: { at: st.now(), rules: st.governanceRules(root, bet.lane, bet.risk), accepted_by: by } }, 'bet');
  return 'the bet is now held to the current policy';
}

// answer: the one entry point for answering any decision (CLI, surface, shorthands).
export function answer(root, slug, id, ans, opts = {}) {
  const d = st.answerDecision(root, slug, id, ans, { ...opts, effectFn: effectFor(root, slug, opts) });
  // Raise follow-up decisions only after the answer is saved (answerDecision rewrites the file).
  if (d.type === 'accept' && /^approval \d+ of \d+ recorded$/.test(d.effect)) {
    const { data } = st.readFm(acceptancePath(root, slug));
    ensureDecision(root, slug, 'accept', `Another approval needed for "${data.title}" (${data.approvals.length} of ${data.approvers_required}; not ${data.approvals.map(a => a.by).join(', ')}).`,
      ['approve', 'approve with conditions', 'reject'], { allow_free_text: true });
  }
  // A drift finding the owner wants fixed re-opens the design, as `bridgie shape --amend` does: the
  // shaper revises with the finding, the owner approves again, and re-planning adds work if needed.
  if (d.type === 'spec_drift' && ans === 'amend the design') {
    const a = st.addDecision(root, slug, { type: 'approve_design', context: `Amend the approved design for '${slug}' after a living-spec finding (${id})?`, options: ['approve', 'request changes'], allow_free_text: true });
    st.answerDecision(root, slug, a.id, 'request changes', { by: opts.by, via: opts.via, text: `Spec drift (${id}): ${d.context}${opts.text ? ` Owner: ${opts.text}` : ''}`, effectFn: effectFor(root, slug, opts) });
  }
  return d;
}

// driftAnswers: living-spec findings the owner answered, one line each (for the spec-checker and the package).
export function driftAnswers(root, slug) {
  return st.loadDecisions(root, slug).decisions.filter(d => d.type === 'spec_drift' && d.status === 'answered' && d.answer !== 'superseded')
    .map(d => `- ${d.id}: ${d.context} → ${d.answer}${d.free_text ? `: ${d.free_text}` : ''} (${d.decided_by})`).join('\n');
}

// acceptancePacket: the runner's own summary for the packager — every task's verdict and rows,
// findings, and cost totals. Returns { md, cost }.
export function acceptancePacket(root, slug, diffStat = '') {
  const doc = loadTasks(root, slug);
  const lines = [`# Acceptance packet — ${slug}`, '', '## Tasks', '', '| Task | Title | Attempts | Status | Verdict |', '|---|---|---|---|---|'];
  const details = [];
  for (const t of doc.tasks) {
    const ev = t.evidence && existsSync(t.evidence) ? st.readJson(t.evidence) : null;
    lines.push(`| ${t.id} | ${t.title} | ${t.attempts} | ${t.status} | ${ev ? ev.verdict : 'no evidence'} |`);
    if (!ev) continue;
    details.push(`### ${t.id} evidence`, '', '| Criterion | Tier | Check | Result |', '|---|---|---|---|',
      ...ev.criteria.map(c => `| ${c.id} | ${c.tier} | ${String(c.check).replace(/\|/g, '/')} | ${c.result} |`), '');
    if (ev.findings.length) details.push(`Findings for ${t.id}:`, ...ev.findings.map(f => `- ${f.severity}: ${f.claim}${f.file ? ` (${f.file}:${f.line ?? '?'})` : ''}`), '');
  }
  let retries = 0;
  for (const t of doc.tasks) retries += Math.max(0, t.attempts - 1);
  const tot = costTotals(costByTask(root, slug));
  const cost = { seat_runs: tot.runs, seconds: tot.seconds, attempts_total: doc.tasks.reduce((n, t) => n + t.attempts, 0), retries, tokens: tot.tokens, usd: tot.usd, runs_without_usage: tot.unreported };
  const lim = limitationsText(root, slug);
  if (lim) details.push('## Accepted limitations', '', 'Findings the owner accepted instead of fixing. They are part of what is being accepted.', '', lim, '');
  const debt = reviewDebt(root, slug);
  if (crossFamily(root, slug) && debt.same.length) details.push('## Review debt', '', `Policy asks for a reviewer from another model family. These tasks passed with a reviewer of the producer's own family and have not been re-reviewed: ${debt.same.join(', ')} (bridgie rereview ${slug}).`, '');
  // Isolation: how many of the runs that wrote code ran inside a sandbox (recorded since 0.7.0).
  const iso = isolation(root, slug);
  if (iso.runs) details.push('## Isolation', '', `${iso.sandboxed} of ${iso.runs} runs that wrote code ran in a sandbox (shell commands held to the task worktree and an allowlist of hosts)${iso.runs > iso.sandboxed ? `; ${iso.runs - iso.sandboxed} ran with the full access of the account that started Bridgie` : ''}.`, '');
  // Which reviewers passed these tasks, and what is known about how well each finds bugs.
  const reviewers = [...new Set(doc.tasks.flatMap(t => [t.review?.adapter, t.review?.rereview?.adapter]).filter(a => a && a !== 'fake'))].sort();
  if (reviewers.length) details.push('## Reviewer calibration', '', 'How each reviewer that passed these tasks did when last tested on changes with a planted bug (bridgie eval reviewer):', '', ...reviewers.map(a => `- ${calibrationText(a)}`), '');
  lines.push('', ...details, '## Change', '', '```', diffStat.trim() || '(no diff stat)', '```', '',
    '## Cost', '', `${cost.seat_runs} runs, ${cost.seconds}s, ${cost.attempts_total} attempts (${cost.retries} retries).${cost.tokens !== null ? ` ${tokensText(cost.tokens)} tokens.` : ''}${cost.usd !== null ? ` $${cost.usd.toFixed(2)} at list price (what the model CLIs computed; on a subscription it is not a bill).` : ''}${cost.tokens === null && cost.usd === null ? ' The model CLIs did not report tokens or cost.' : cost.runs_without_usage ? ` ${cost.runs_without_usage} model run(s) reported no usage, so the real figures are higher.` : ''}`, '');
  return { md: lines.join('\n'), cost };
}

// proposeConfidence: a seat's confidence proposal becomes a decision the owner answers; nothing
// changes until they accept. Returns the decision, or null when the proposal is not a valid tier.
export function proposeConfidence(root, slug, text, raisedBy) {
  const m = String(text).match(/\b(opinion|anecdote|data|test)\b/i);
  if (!m) return null;
  const tier = m[1].toLowerCase();
  const current = st.readFm(st.betPath(root, slug)).data.confidence;
  if (tier === current) return null;
  const open = st.loadDecisions(root, slug).decisions.find(d => d.type === 'confidence' && d.status !== 'answered');
  if (open) st.supersedeDecision(root, slug, open.id, 'superseded by a newer confidence proposal');
  return st.addDecision(root, slug, { type: 'confidence', context: `Evidence proposal: confidence ${current} → ${tier}. ${text}`, options: [`accept ${tier}`, `keep ${current}`], allow_free_text: false, raised_by: raisedBy });
}

// ---------- acceptance ----------
// featureSha: the commit of bridgie/<slug>, or null outside git.
export function featureSha(root, slug) {
  try { return execFileSync('git', ['-C', root, 'rev-parse', '-q', '--verify', `bridgie/${slug}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

// packageDigest: one hash over everything an approval vouches for — requirements, design,
// the task list with statuses, and every task's evidence file.
export function packageDigest(root, slug) {
  const h = createHash('sha256');
  const add = (name, f) => { h.update(`${name}\0`); h.update(existsSync(f) ? readFileSync(f) : '(missing)'); h.update('\0'); };
  const dir = join(root, '.bridgie', 'specs', slug);
  add('requirements.md', join(dir, 'requirements.md'));
  add('design.md', join(dir, 'design.md'));
  add('tasks.json', st.tasksPath(root, slug));
  add('living-spec', sp.livingPath(root));
  for (const t of loadTasks(root, slug).tasks) if (t.evidence) add(`evidence:${t.id}`, t.evidence);
  return h.digest('hex');
}

// stalePackage: why the acceptance package no longer describes the work, or null if it still does.
export function stalePackage(root, slug, data) {
  const pending = loadTasks(root, slug).tasks.filter(t => t.status !== 'passed');
  if (pending.length) return `tasks no longer passed: ${pending.map(t => `${t.id} (${t.status})`).join(', ')}`;
  if (data.packaged_digest && data.packaged_digest !== packageDigest(root, slug)) return 'requirements, design, tasks or evidence changed since the package was built';
  const sha = featureSha(root, slug);
  if (data.packaged_sha && !sameWork(root, data.packaged_sha, sha)) return `bridgie/${slug} moved from ${data.packaged_sha.slice(0, 10)} to ${sha ? sha.slice(0, 10) : 'nothing'} since the package was built`;
  return null;
}

// sameWork: true when `to` is `from`, or descends from it only through commits that each change
// Bridgie's own state (.bridgie/) and nothing else. Bridgie commits its state, the acceptance package
// included, to the feature branch, so those commits must not count as the work moving; the package
// digest covers the state an approval vouches for. Any other commit (code, an empty commit, a merge)
// or history that does not descend is new work.
function sameWork(root, from, to) {
  if (!to) return false;
  if (from === to) return true;
  const g = args => { try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
  if (g(['merge-base', '--is-ancestor', from, to]) === null) return false;
  const commits = g(['rev-list', '--parents', `${from}..${to}`]);
  if (!commits) return false;
  return commits.split('\n').filter(Boolean).every(line => {
    const [c, ...parents] = line.split(' ');
    if (parents.length !== 1) return false;
    const files = (g(['diff-tree', '--no-commit-id', '--name-only', '-r', c]) || '').split('\n').filter(Boolean);
    return files.length > 0 && files.every(p => p.startsWith('.bridgie/'));
  });
}

// invalidateAcceptance: close pending accept decisions and mark the package superseded.
export function invalidateAcceptance(root, slug, reason) {
  for (const d of st.loadDecisions(root, slug).decisions.filter(x => x.type === 'accept' && x.status !== 'answered')) st.supersedeDecision(root, slug, d.id, `superseded: ${reason}`);
  const f = acceptancePath(root, slug);
  if (!existsSync(f)) return;
  const { data, body } = st.readFm(f);
  if (data.decision === 'pending') st.writeFm(f, { ...data, decision: 'superseded', conditions: [...(data.conditions || []), `superseded: ${reason}`] }, body, 'acceptance');
}

export function writeAcceptance(root, slug, { body, residual = [], cost = {} }) {
  const pending = loadTasks(root, slug).tasks.filter(t => t.status !== 'passed');
  if (pending.length) throw new Error(`cannot accept "${slug}": tasks not passed: ${pending.map(t => t.id).join(', ')}`);
  invalidateAcceptance(root, slug, 'a new package was built');
  const bet = st.readFm(st.betPath(root, slug)).data;
  const required = st.lanePolicy(st.loadPolicy(root), bet.lane, bet.risk).approvers || 1;
  const data = { bet: slug, title: bet.title, decision: 'pending', approver: null, decided_at: null, git_sha: null, conditions: [], residual_uncertainty: residual, cost, approvals: [], approvers_required: required,
    risk: bet.risk, packaged_at: st.now(), packaged_sha: featureSha(root, slug), packaged_digest: packageDigest(root, slug) };
  st.writeFm(acceptancePath(root, slug), data, body.startsWith('\n') ? body : `\n${body}`, 'acceptance');
  ensureDecision(root, slug, 'accept', `Accept "${bet.title}"? ${required} approval(s) required. Read the acceptance package first.`,
    ['approve', 'approve with conditions', 'reject'], { allow_free_text: true });
}

function acceptEffect(root, slug, ans, { by, text, gitSha, via = null, override = null }) {
  const f = acceptancePath(root, slug);
  const { data, body } = st.readFm(f);
  if (ans !== 'approve' && !text) throw new Error(`"${ans}" needs a reason or the conditions (--text)`);
  if (data.decision !== 'pending') throw new Error(`the acceptance package for "${slug}" is ${data.decision}; run bridgie accept ${slug} to build a new one`);
  if (ans === 'reject') {
    st.writeFm(f, { ...data, decision: 'rejected', approver: by, decided_at: st.now(), git_sha: data.packaged_sha || gitSha || null, conditions: [text] }, body, 'acceptance');
    return 'rejected; fix and re-run bridgie accept';
  }
  // Approval is bound to what was packaged (finding 1): re-check the gates at the moment of approval.
  const drift = governanceDrift(root, slug);
  if (drift.length) throw new Error(`policy is weaker than the rules "${slug}" was signed under (${drift.join('; ')}); the owner decides that first: bridgie accept ${slug}`);
  const stale = stalePackage(root, slug, data);
  if (stale) throw new Error(`the acceptance package for "${slug}" is stale: ${stale}. Run bridgie accept ${slug} again`);
  if (data.packaged_sha && gitSha && !sameWork(root, data.packaged_sha, gitSha)) throw new Error(`approval names ${gitSha.slice(0, 10)} but the package was built at ${data.packaged_sha.slice(0, 10)}`);
  const bet = st.readFm(st.betPath(root, slug)).data;
  const policy = st.loadPolicy(root);
  const required = Math.max(data.approvers_required, st.lanePolicy(policy, bet.lane, bet.risk).approvers || 1);
  const sha = data.packaged_sha || gitSha || null;
  const already = data.approvals.some(a => a.by === by);
  if (already && !override) throw new Error(`${by} already approved; a different approver is required`);
  const approvals = already ? data.approvals : [...data.approvals, { by, at: st.now(), decision: ans, conditions: override ? null : text || null, sha, digest: data.packaged_digest || null, ...(via ? { via } : {}) }];
  const conditions = approvals.filter(a => a.conditions).map(a => a.conditions);
  // Owner override: the owner delivers with fewer approvals than policy asks for, and the record
  // says exactly that — who, why, how many approvals there were. Policy can turn it off.
  if (override) {
    if (by !== bet.owner) throw new Error(`only the owner "${bet.owner}" can override the approvals (acting as "${by}")`);
    if (policy.acceptance?.owner_override === false) throw new Error('policy does not allow an owner override at acceptance (acceptance.owner_override: false)');
    if (approvals.length >= required) throw new Error(`no override is needed: ${approvals.length} of ${required} approvals are recorded`);
    st.writeFm(f, { ...data, approvers_required: required, approvals, conditions, decision: 'approved', approver: approvals.map(a => a.by).join(', '), decided_at: st.now(), git_sha: sha,
      override: { by, at: st.now(), reason: override, approvals: approvals.length, required } }, body, 'acceptance');
    st.betTransition(root, slug, 'delivered');
    return `approved by owner override with ${approvals.length} of ${required} approvals (${override}); bet delivered. Merge bridgie/${slug} when you are ready.`;
  }
  if (approvals.length < required) {
    st.writeFm(f, { ...data, approvers_required: required, approvals, conditions }, body, 'acceptance');
    return `approval ${approvals.length} of ${required} recorded`;
  }
  const decision = approvals.some(a => a.decision === 'approve with conditions') ? 'approved_with_conditions' : 'approved';
  st.writeFm(f, { ...data, approvers_required: required, approvals, conditions, decision, approver: approvals.map(a => a.by).join(', '), decided_at: st.now(), git_sha: sha }, body, 'acceptance');
  st.betTransition(root, slug, 'delivered');
  return `${decision}; bet delivered. Merge bridgie/${slug} when you are ready.`;
}

// ---------- CLI ----------
function flag(a, n) { const i = a.indexOf(`--${n}`); return i >= 0 ? a[i + 1] : undefined; }
const out = x => process.stdout.write((typeof x === 'string' ? x : JSON.stringify(x, null, 2)) + '\n');
const OPS = {
  'requirement-ids': a => out(requirementIds(a[0], a[1])),
  'write-spec': a => out(writeSpecFiles(a[0], a[1], a[2]).ids.join(' ')),
  'write-tasks': a => out(writeTasksFromPlan(a[0], a[1], a[2])),
  'ready-tasks': a => out(readyTasks(a[0], a[1]).map(t => t.id).join('\n')),
  'task-get': a => out(getTask(loadTasks(a[0], a[1]), a[2])),
  'task-set': a => out(setTask(a[0], a[1], a[2], JSON.parse(a[3]))),
  'start-attempt': a => out(startAttempt(a[0], a[1], a[2], a[3])),
  'reconcile': a => out(reconcile(a[0], a[1], a[2], a[3], JSON.parse(readFileSync(a[4], 'utf8')), a[5]).verdict),
  'fail-attempt': a => out(failAttempt(a[0], a[1], a[2], a[3]).status),
  'cost-by-task': a => out(costByTask(a[0], a[1])),
  'plan-warnings': a => out(planWarnings(a[0], a[1]).join('\n')),
  'governance-gate': a => out(governanceGate(a[0], a[1])?.decision || ''),
  'recover-attempts': a => out(recoverAttempts(a[0], a[1]).join('\n')),
  'stamp-task': a => { stampTask(a[0], a[1]); out('ok'); },
  'risk-of-paths': a => out(riskOfPaths(a[0], a[1], readFileSync(a[2], 'utf8').split('\n').filter(Boolean))),
  'mechanical-plan': a => out(mechanicalPlan(a[0], a[1], a[2])),
  'task-profile': a => out(taskProfile(a[0], a[1], a[2])),
  'producer-vendor': a => out(producerVendor(a[0], a[1], a[2])),
  'cross-family': a => out(String(crossFamily(a[0], a[1]))),
  'mark-passed': a => out(markPassed(a[0], a[1], a[2], a[3])),
  'all-passed': a => out(String(allPassed(a[0], a[1]))),
  'ensure-decision': a => out(ensureDecision(a[0], a[1], a[2], a[3], JSON.parse(a[4]), { ...(flag(a, 'task') ? { task: flag(a, 'task') } : {}), ...(flag(a, 'risk') ? { risk: flag(a, 'risk') } : {}) }).id),
  'propose-confidence': a => out(proposeConfidence(a[0], a[1], a[2], flag(a, 'run') ? { seat: flag(a, 'seat') || 'evidence', run: flag(a, 'run') } : null)?.id || ''),
  'raise-risk': a => out(st.raiseRisk(a[0], a[1], a[2], flag(a, 'reason') || 'raised by the runner')),
  'stale-package': a => { const f = acceptancePath(a[0], a[1]); out(existsSync(f) ? stalePackage(a[0], a[1], st.readFm(f).data) || '' : 'no package'); },
  'invalidate-acceptance': a => { invalidateAcceptance(a[0], a[1], a[2] || 'invalidated'); out('ok'); },
  'design-approved': a => out(String(designApproved(a[0], a[1]))),
  'ack-recorded': a => out(String(ackRecorded(a[0], a[1]))),
  'ack-declined': a => out(String(ackDeclined(a[0], a[1]))),
  'decision-answer': a => out(answer(a[0], a[1], a[2], a[3], { text: flag(a, 'text'), by: flag(a, 'by'), gitSha: flag(a, 'sha') })),
  'pending-of-type': a => out(st.listDecisions(a[0], a[1], { pending: true }).filter(d => d.type === a[2]).map(d => d.id).join('\n')),
  'acceptance-packet': a => {
    const diffStat = a[3] && existsSync(a[3]) ? readFileSync(a[3], 'utf8') : '';
    const { md, cost } = acceptancePacket(a[0], a[1], diffStat);
    writeFileSync(a[2], md);
    out(cost);
  },
  'write-acceptance': a => {
    const o = st.readJson(a[2]);
    const cost = JSON.parse(a[3] || '{}');
    const body = o.artifact_md || o.summary_md;
    const sec = body.split(/^## /m).find(x => /^residual uncertainty/i.test(x)) || '';
    const residual = sec.split('\n').filter(l => /^\s*-\s+/.test(l)).map(l => l.replace(/^\s*-\s+/, '').trim());
    out(writeAcceptance(a[0], a[1], { body, residual, cost }) ?? 'ok');
  },
};
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [op, ...a] = process.argv.slice(2);
  try {
    if (!OPS[op]) throw new Error(`unknown op "${op}"`);
    OPS[op](a);
  } catch (e) { console.error(`flow.mjs: ${e.message}`); process.exit(1); }
}
