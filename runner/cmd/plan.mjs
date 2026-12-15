// bridgie plan <slug> [--replan | --extend] — decomposer turns the approved design into tasks.json.
// --extend keeps every task and its progress and adds tasks only for requirements no task covers
// (an amended design that added some); `run` does this by itself.
// Once tasks have progress, a plain plan is refused; --replan replaces the plan, archives the old task
// branches (bridgie-task-archive/<slug>/<stamp>/<task>) and supersedes pending decisions about tasks.
import { basename, join } from 'node:path';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as fl from '../flow.mjs';
import * as st from '../state.mjs';
import * as g from '../cli/git.mjs';
import { runSeat } from '../cli/seat.mjs';
import { die, log, parseArgs, projectRoot, stateCommit, user } from '../cli/core.mjs';
import { requireBudget } from './build.mjs';

export default async function plan(argv) {
  const a = parseArgs(argv, { replan: 'bool', extend: 'bool' }, 'plan');
  const slug = a._[0];
  if (!slug) die('usage: bridgie plan <slug> [--replan | --extend]');
  if (a.replan && a.extend) die('plan: --replan replaces the plan and --extend adds to it; pick one');
  const root = projectRoot();
  if (!fl.designApproved(root, slug)) die(`plan: the design for '${slug}' is not approved (bridgie open ${slug})`);
  requireBudget(root, slug, 'plan');
  if (a.extend) return extend(root, slug);
  const old = existsSync(st.tasksPath(root, slug)) ? fl.loadTasks(root, slug).tasks : [];
  const started = old.filter(t => t.status !== 'todo' || t.attempts > 0);
  if (started.length && !a.replan) die(`plan: '${slug}' already has task progress (${started.map(t => `${t.id} ${t.status}`).join(', ')}); to replace the plan run: bridgie plan ${slug} --replan (old task branches are archived, not deleted)`);
  const runDir = await runSeat(slug, 'build/decomposer', { root });
  let doc;
  try { doc = fl.writeTasksFromPlan(root, slug, join(runDir, 'seat-output.json')); } catch (e) { die(`${e.message}\nplan: decomposer output rejected; see ${runDir}`); }
  if (a.replan && old.length) {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    const moved = g.archiveTaskBranches(root, slug, stamp);
    const closed = st.supersedeDecisions(root, slug, d => !!d.task || d.type === 'unblock', 're-planned; the task it was about was replaced', { by: user() });
    log(`re-planned: ${moved.length} task branch(es) archived under bridgie-task-archive/${slug}/${stamp}/${closed.length ? `; superseded ${closed.join(', ')}` : ''}`);
  }
  stateCommit(root, `plan ${slug} (${basename(runDir)})${a.replan ? ' --replan' : ''}`);
  const warnings = fl.planWarnings(root, slug);
  for (const w of warnings) log(`warning: ${w}`);
  if (warnings.length) log(`${warnings.length} ordering warning(s): fix the plan now (bridgie plan ${slug} --replan) or go on if the mentions are not real dependencies`);
  log(`planned ${slug}: ${doc.tasks.length} task(s). Next: bridgie build ${slug}   (or bridgie run ${slug})`);
}

// extend: plan only the requirements no task covers, keeping every existing task as it is.
async function extend(root, slug) {
  if (!existsSync(st.tasksPath(root, slug))) die(`plan --extend: '${slug}' has no plan yet; run: bridgie plan ${slug}`);
  const uncovered = fl.uncoveredRequirements(root, slug);
  if (!uncovered.length) { log(`plan --extend: every requirement already has a task in '${slug}'; nothing to add`); return; }
  const tasks = fl.loadTasks(root, slug).tasks.map(t => ({ id: t.id, title: t.title, requirements: t.requirements, depends_on: t.depends_on, status: t.status }));
  const packet = mkdtempSync(join(tmpdir(), 'bridgie-extend-'));
  writeFileSync(join(packet, 'plan-extend.md'), [
    `Uncovered requirements (plan new tasks for these only): ${uncovered.join(', ')}`, '',
    'The plan so far. Keep it as it is: do not repeat, renumber or change these tasks. New tasks take ids after the highest one here and may depend on any of them.', '',
    '```json', JSON.stringify(tasks, null, 2), '```', '',
  ].join('\n'));
  let runDir;
  try { runDir = await runSeat(slug, 'build/decomposer', { root, packet }); } finally { rmSync(packet, { recursive: true, force: true }); }
  let added;
  try { added = fl.extendTasksFromPlan(root, slug, join(runDir, 'seat-output.json')); } catch (e) { die(`${e.message}\nplan --extend: decomposer output rejected, the plan is unchanged; see ${runDir}`); }
  stateCommit(root, `plan ${slug} --extend (${basename(runDir)}): ${added.map(t => t.id).join(', ')}`);
  for (const w of fl.planWarnings(root, slug)) log(`warning: ${w}`);
  log(`extended ${slug}: added ${added.map(t => t.id).join(', ')} for ${uncovered.join(', ')}; existing tasks kept as they are. Next: bridgie run ${slug}`);
}
