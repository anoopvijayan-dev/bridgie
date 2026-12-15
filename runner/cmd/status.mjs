// bridgie status — one line per bet, plus pending decisions.
// bridgie status --cost [slug] — where each bet's time went, task by task.
import * as st from '../state.mjs';
import * as fl from '../flow.mjs';
import * as runs from '../runs.mjs';
import { relative } from 'node:path';
import { die, parseArgs, projectRoot } from '../cli/core.mjs';

export default async function status(argv = []) {
  const a = parseArgs(argv, { cost: 'bool' }, 'status');
  const root = projectRoot();
  if (a.cost) {
    const slugs = a._[0] ? [a._[0]] : st.listBets(root);
    if (a._[0] && !st.listBets(root).includes(a._[0])) die(`status: no bet '${a._[0]}'`);
    for (const slug of slugs) {
      const rows = fl.costByTask(root, slug);
      if (!rows.some(r => r.runs)) { process.stdout.write(`${slug}: no runs yet\n\n`); continue; }
      process.stdout.write(`${slug}\n${fl.costTable(rows)}\n\n`);
    }
    return;
  }
  process.stdout.write(`${st.statusTable(st.status(root))}\n`);
  // Runs: alive, or interrupted by a machine that went away (resumable runs).
  for (const slug of st.listBets(root)) {
    const { state, record } = runs.runnerState(root, slug);
    const logFile = relative(root, runs.runLogFile(root, slug));
    if (state === 'running') process.stdout.write(`\n${slug}: running, step ${record.step} (pid ${record.pid} on ${record.host}, heartbeat ${record.heartbeat.replace(/\.\d+Z$/, 'Z')}); log: ${logFile}\n`);
    if (state === 'interrupted') process.stdout.write(`\n${slug}: the run was interrupted at ${record.step} (last heard from ${record.heartbeat.replace(/\.\d+Z$/, 'Z')}); resume it in the background with bridgie run --resume\n`);
  }
  // Budget: what each bet has spent at list price against its appetite (tokens_usd).
  for (const slug of st.listBets(root)) {
    let s; try { s = fl.budgetStatus(root, slug); } catch { continue; }
    if (s.spent === null || s.budget === null) continue;
    const pct = Math.round((s.spent / s.budget) * 100);
    const note = s.no_cap ? '; no cap for this bet' : s.over ? '; over budget: build stops until the owner decides' : s.warn ? '; close to the budget' : '';
    process.stdout.write(`\n${slug}: budget: $${s.spent.toFixed(2)} of ${fl.usdText(s.budget)} used (${pct}%)${note}${s.unreported ? `; ${s.unreported} run(s) reported no cost` : ''}\n`);
  }
  // Adapters at a usage limit on this machine: seats routed to them wait or fall back until then.
  for (const [a, v] of Object.entries(st.adapterState(root))) {
    if (st.exhaustedUntil(root, a)) process.stdout.write(`\n${a} is at its usage limit until ${v.exhausted_until.replace(/\.\d+Z$/, 'Z')}; seats routed to it fall back or wait until then\n`);
  }
  // Review debt: passed tasks reviewed by their producer's own model family, where policy asks for another.
  for (const slug of st.listBets(root)) {
    let debt; try { if (!fl.crossFamily(root, slug)) continue; debt = fl.reviewDebt(root, slug); } catch { continue; }
    if (debt.same.length) process.stdout.write(`\n${slug}: review debt on ${debt.same.length} task(s) reviewed by the producer's own model family (${debt.same.join(', ')}): bridgie rereview ${slug}\n`);
  }
  const pending = st.listDecisions(root, null, { pending: true });
  if (pending.length) {
    process.stdout.write(`\n${pending.length} decision(s) waiting: bridgie open\n`);
    for (const d of pending) process.stdout.write(`  ${d.bet}  ${d.id}  ${d.type.padEnd(8)} ${d.context.slice(0, 70)}\n`);
  }
}
