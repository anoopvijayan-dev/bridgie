// Budget guard: a bet's appetite (tokens_usd) is a ceiling the runner holds it to. Learned on a real
// bet signed at $150 that spent $817 at list price with nobody asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as st from './state.mjs';
import * as fl from './flow.mjs';

function project(budget = 100, policy = 'version: 1\n') {
  const root = mkdtempSync(join(tmpdir(), 'bridgie-budget-'));
  for (const d of ['bets', 'specs', 'runs', 'acceptance', 'decisions', 'learn']) mkdirSync(join(root, '.bridgie', d), { recursive: true });
  writeFileSync(join(root, '.bridgie', 'policy.yaml'), policy);
  st.betNew(root, 'b', { title: 'B', lane: 'engineering', risk: 'none', owner: 'tester' });
  st.setFm(st.betPath(root, 'b'), { appetite: { time: '2w', tokens_usd: budget } }, 'bet');
  return root;
}
let n = 0;
function spend(root, usd, seat = 'implementer') {
  const dir = join(st.runsDir(root, 'b'), `${seat}-${String(++n).padStart(3, '0')}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'cost.json'), JSON.stringify({ entries: [{ seat, duration_s: 60, ...(usd === null ? {} : { usd }) }] }));
}
const pendingBudget = root => st.listDecisions(root, 'b', { pending: true }).filter(d => d.type === 'budget');

test('under budget: no gate; at 80% a warning; over budget: one decision for the owner', () => {
  const root = project(100);
  spend(root, 50);
  assert.equal(fl.budgetGate(root, 'b'), null);
  assert.equal(fl.budgetStatus(root, 'b').warn, false);
  spend(root, 30);
  const s = fl.budgetStatus(root, 'b');
  assert.equal(s.spent, 80); assert.equal(s.budget, 100); assert.equal(s.warn, true); assert.equal(s.over, false);
  assert.equal(fl.budgetGate(root, 'b'), null, 'a warning never stops anything');
  spend(root, 25);
  const gate = fl.budgetGate(root, 'b');
  assert.ok(gate, 'over budget stops');
  assert.equal(gate.spent, 105);
  assert.match(gate.message, /\$105\.00 of its \$100 budget/);
  assert.equal(pendingBudget(root).length, 1);
  assert.equal(fl.budgetGate(root, 'b').decision, gate.decision, 'the same pending decision, not a new one');
  assert.equal(pendingBudget(root).length, 1);
});

test('no gate when the model CLIs report no cost, or the bet has no budget', () => {
  const root = project(10);
  spend(root, null); spend(root, null);
  assert.equal(fl.budgetGate(root, 'b'), null);
  assert.equal(fl.budgetStatus(root, 'b').spent, null);
  const open = project(0);
  spend(open, 500);
  assert.equal(fl.budgetGate(open, 'b'), null, 'a budget of 0 or none is no budget');
});

test('policy can turn the guard off, and sets where the warning starts', () => {
  const off = project(10, 'version: 1\nbudget: { stop_at_appetite: false }\n');
  spend(off, 50);
  assert.equal(fl.budgetGate(off, 'b'), null);
  const early = project(100, 'version: 1\nbudget: { warn_at: 0.5 }\n');
  spend(early, 55);
  assert.equal(fl.budgetStatus(early, 'b').warn, true);
});

test('"raise the budget" needs the owner and a new amount above what is spent', () => {
  const root = project(100);
  spend(root, 120);
  const { decision } = fl.budgetGate(root, 'b');
  assert.throws(() => fl.answer(root, 'b', decision, fl.RAISE_BUDGET, { by: 'tester' }), /needs the new budget/);
  assert.throws(() => fl.answer(root, 'b', decision, fl.RAISE_BUDGET, { by: 'tester', text: 'lots' }), /needs the new budget/);
  assert.throws(() => fl.answer(root, 'b', decision, fl.RAISE_BUDGET, { by: 'tester', text: '110' }), /above the \$120\.00 already spent/);
  assert.throws(() => fl.answer(root, 'b', decision, fl.RAISE_BUDGET, { by: 'mallory', text: '300' }), /only the owner "tester"/);
  const d = fl.answer(root, 'b', decision, fl.RAISE_BUDGET, { by: 'tester', text: '$300' });
  assert.match(d.effect, /budget raised from \$100 to \$300/);
  assert.equal(st.readFm(st.betPath(root, 'b')).data.appetite.tokens_usd, 300);
  assert.equal(fl.budgetGate(root, 'b'), null);
  spend(root, 200);
  assert.ok(fl.budgetGate(root, 'b'), 'the raised budget is a ceiling too');
});

test('"no cap for this bet" lifts the guard for good, and only the owner can do it', () => {
  const root = project(100);
  spend(root, 120);
  const { decision } = fl.budgetGate(root, 'b');
  assert.throws(() => fl.answer(root, 'b', decision, fl.NO_CAP, { by: 'mallory' }), /only the owner "tester"/);
  fl.answer(root, 'b', decision, fl.NO_CAP, { by: 'tester' });
  assert.equal(st.readFm(st.betPath(root, 'b')).data.appetite.no_cap, true);
  spend(root, 1000);
  assert.equal(fl.budgetGate(root, 'b'), null);
  assert.equal(fl.budgetStatus(root, 'b').warn, false);
});

test('budget decisions are for a person by default', () => {
  const root = project(100);
  assert.ok(st.loadPolicy(root).humans_only.decisions.includes('budget'));
});

test('the decision page shows a budget decision with a box for the new amount', async () => {
  const { renderBet } = await import('./surface.mjs');
  const root = project(100);
  spend(root, 120);
  const { decision } = fl.budgetGate(root, 'b');
  const html = renderBet(root, 'b');
  assert.match(html, new RegExp(`Budget reached <small class="empty">${decision}</small>`));
  assert.match(html, /placeholder="the new budget in US dollars, e\.g\. 300"/);
  assert.match(html, /value="raise the budget"/);
  assert.match(html, /value="no cap for this bet"/);
  const ro = renderBet(root, 'b', { readonly: true });
  assert.match(ro, /bridgie decide b D\d+ &quot;raise the budget&quot; --text &lt;new budget in USD&gt;/);
});
