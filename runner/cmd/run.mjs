// bridgie run <slug> — drive the bet as far as it can go without a human:
// shape → plan → (build → verify)* → accept packaging. Stops at every human decision.
// --parallel N: build up to N independent tasks at the same time (verify stays one at a time).
// --pause-before-verify: stop after each build so a person reads the change first ("I check, Bridgie
// verifies"); running it again verifies that task and builds the next.
// Resumable runs: every run keeps a record in .bridgie/runs/<slug>/runner.json (runs.mjs), beats it
// while it works and records its end, and a second run of the same bet is refused while one is alive.
// --detach: run in the background, writing .bridgie/runs/<slug>/run.log.
// --resume [slug]: restart, in the background and with the flags it had, any run a restarted machine
// or container interrupted; a run that is alive, or that stopped on purpose, is left alone. Meant for
// a session-start hook, so a cloud session picks its build up again by itself.
// --push: after each step, push the bet's feature branch bridgie/<slug> to origin, so a lost machine
// loses no work. Only that branch, never the base branch, never a merge (R7).
// A passing failure (a dropped network, a crashed model CLI) is retried with growing waits.
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import * as st from '../state.mjs';
import * as fl from '../flow.mjs';
import * as runs from '../runs.mjs';
import { pushFeatureBranch } from '../cli/git.mjs';
import { BridgieExit, HOME, die, log, parseArgs, projectRoot, betStatus, stateCommit } from '../cli/core.mjs';

const FLAGS = { 'pause-before-verify': 'bool', parallel: 'value', detach: 'bool', resume: 'bool', push: 'bool' };

/** Starts `bridgie run <args>` in the background, its output appended to the bet's run log. */
function detach(root, slug, args) {
  const file = runs.runLogFile(root, slug);
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, 'a');
  writeSync(fd, `\n=== bridgie run ${args.join(' ')} · ${new Date().toISOString()}\n`);
  const child = spawn(process.execPath, [join(HOME, 'bin', 'bridgie.mjs'), 'run', ...args], { cwd: root, detached: true, stdio: ['ignore', fd, fd], env: process.env });
  child.unref();
  closeSync(fd);
  return { pid: child.pid, log: relative(root, file) };
}

const ago = iso => `${Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))} s ago`;
const aliveText = (slug, rec) => `${slug} is already running (step ${rec.step}, pid ${rec.pid} on ${rec.host}, heartbeat ${ago(rec.heartbeat)})`;

function resume(root, only) {
  const slugs = only ? [only] : st.listBets(root);
  let acted = false;
  for (const slug of slugs) {
    const { state, record } = runs.runnerState(root, slug);
    if (state === 'running') { log(aliveText(slug, record)); acted = true; continue; }
    if (state !== 'interrupted') continue;
    const args = Array.isArray(record.args) && record.args[0] === slug ? record.args : [slug];
    const { pid, log: file } = detach(root, slug, args);
    log(`resumed ${slug} in the background (pid ${pid}), interrupted at ${record.step}; log: ${file}`);
    acted = true;
  }
  if (!acted) log(only ? `no interrupted run of ${only} to resume` : 'no interrupted run to resume');
}

export default async function run(argv) {
  const a = parseArgs(argv, FLAGS, 'run');
  const root = projectRoot();
  if (a.resume) return resume(root, a._[0]);
  const slug = a._[0];
  if (!slug) die('usage: bridgie run <slug> [--pause-before-verify] [--parallel N] [--detach] [--push] | bridgie run --resume [slug]');
  const live = runs.runnerState(root, slug);
  if (live.state === 'running' && live.record.pid !== process.pid) die(`${aliveText(slug, live.record)}; follow it in ${relative(root, runs.runLogFile(root, slug))}`);
  const args = [slug, ...(a['pause-before-verify'] ? ['--pause-before-verify'] : []), ...(a.parallel !== undefined ? ['--parallel', a.parallel] : []), ...(a.push ? ['--push'] : [])];
  if (a.detach) {
    const { pid, log: file } = detach(root, slug, args);
    log(`started ${slug} in the background (pid ${pid}); log: ${file}; bridgie status shows whether it is alive`);
    return;
  }
  let last = '';
  const say = msg => { last = msg; log(msg); };
  let pushWarned = false;
  const push = () => {
    if (!a.push) return;
    const r = pushFeatureBranch(root, slug);
    if (!r.ok && !pushWarned) { pushWarned = true; log(`not pushed: ${r.why}`); }
  };
  runs.startRecord(root, slug, args);
  const timer = setInterval(() => runs.beat(root, slug), runs.HEARTBEAT_MS);
  timer.unref();
  let reason = 'stopped';
  try {
    await runs.withRetries(() => drive(root, slug, a, say, push), {
      waitMs: Number(process.env.BRIDGIE_RUN_RETRY_MS ?? 30_000), log, isFinal: e => e instanceof BridgieExit,
    });
    reason = last || 'stopped';
  } catch (e) {
    reason = e instanceof BridgieExit ? (e.message || last || `stopped (exit ${e.code})`) : `failed: ${e?.message ?? e}`;
    throw e;
  } finally {
    clearInterval(timer);
    push();
    runs.endRecord(root, slug, reason);
  }
}

async function drive(root, slug, a, say, push) {
  // step: one subcommand in-process; returns its exit code (0 ok, 2 verify failed, 3 waiting for a human).
  const step = async (name, extra = [], label = name) => {
    runs.beat(root, slug, label);
    process.stderr.write(`→ bridgie ${name} ${slug}${extra.length ? ` ${extra.join(' ')}` : ''}\n`);
    const mod = await import(`./${name}.mjs`);
    try { await mod.default([slug, ...extra]); return 0; }
    catch (e) {
      if (!(e instanceof BridgieExit)) throw e;
      if (e.message) log(`bridgie: ${e.message}`);
      return e.code;
    }
    finally { push(); }
  };
  const log = say;
  const stop = rc => { if (rc === 3) return true; throw new BridgieExit('', rc); };
  let i = 0;
  for (; i < 60; i++) {
    const status = betStatus(root, slug);
    if (status === 'delivered' || status === 'evaluated') { log(`bet ${slug} is ${status}. Next: bridgie learn ${slug}`); return; }
    if (status !== 'signed') die(`run: bet '${slug}' is '${status}'; Decide comes first (bridgie grill ${slug}, then answer and sign on bridgie open ${slug})`);
    const pendingOf = type => st.listDecisions(root, slug, { pending: true }).some(d => d.type === type);
    if (!fl.designApproved(root, slug)) {
      if (pendingOf('approve_design')) { log(`waiting for you to approve the design: bridgie open ${slug}`); return; }
      const rc = await step('shape'); if (rc && stop(rc)) return; continue;
    }
    if (!existsSync(join(root, '.bridgie', 'specs', slug, 'tasks.json'))) { const rc = await step('plan'); if (rc && stop(rc)) return; continue; }
    // An amended design can add requirements after planning: plan them before building on or accepting.
    if (fl.uncoveredRequirements(root, slug).length) { const rc = await step('plan', ['--extend']); if (rc && stop(rc)) return; if (fl.uncoveredRequirements(root, slug).length) { log(`the plan still leaves requirements without a task; see bridgie status`); return; } continue; }
    if (fl.allPassed(root, slug)) {
      if (pendingOf('accept')) { log(`every task passed; waiting for your acceptance: bridgie open ${slug}`); return; }
      const af = fl.acceptancePath(root, slug);
      if (existsSync(af) && st.readFm(af).data.decision === 'rejected') { log(`acceptance was rejected; fix, then re-package with bridgie accept ${slug}`); return; }
      const rc = await step('accept'); if (rc && stop(rc)) return; continue;
    }
    const recovered = fl.recoverAttempts(root, slug);   // a killed run's in_progress tasks
    if (recovered.length) { stateCommit(root, `recover ${slug}: ${recovered.join(', ')}`); log(`recovered ${recovered.join(', ')}: the last attempt was interrupted and is not counted`); }
    const tasks = fl.loadTasks(root, slug).tasks;
    const states = tasks.map(t => `${t.id}:${t.status}`).join(' ');
    if (tasks.some(t => t.status === 'blocked')) { log(`a task is blocked (${states}); decide on bridgie open ${slug}`); return; }
    if (tasks.some(t => t.status === 'verify')) {
      const rc = await step('verify', [], `verify ${tasks.filter(t => t.status === 'verify').map(t => t.id).join(', ')}`);
      if (rc !== 0 && rc !== 2 && stop(rc)) return;   // 2 = verdict failed: loop on to retry
      continue;
    }
    if (fl.readyTasks(root, slug).length) {
      const rc = await step('build', a.parallel !== undefined ? ['--parallel', a.parallel] : [], `build ${fl.readyTasks(root, slug).map(t => t.id).join(', ')}`); if (rc && stop(rc)) return;
      const waiting = fl.loadTasks(root, slug).tasks.filter(t => t.status === 'verify'), built = waiting[0];
      if (a['pause-before-verify'] && built) {
        if (waiting.length > 1) log(`paused before verify: ${waiting.map(t => t.id).join(', ')} are built, each on its own branch (${waiting.map(t => t.branch).join(', ')}). Read them, then run this again to verify them and build the next tasks`);
        else log(`paused before verify: ${built.id} is built on ${built.branch}. Read it (git diff bridgie/${slug}...${built.branch}), then run this again to verify it and build the next task`);
        return;
      }
      continue;
    }
    log(`nothing is ready (${states}); see bridgie status`); return;
  }
  die(`run: stopped after ${i} steps without finishing; see bridgie status`);
}
