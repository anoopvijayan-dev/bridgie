// The run record (resumable runs): a run of `bridgie run` writes who runs it and how recently it was
// alive to .bridgie/runs/<slug>/runner.json, so `status` can say whether it is running, and
// `run --resume` can restart a run that a restarted machine or container killed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import * as runs from './runs.mjs';

function project() {
  const root = mkdtempSync(join(tmpdir(), 'bridgie-runs-'));
  mkdirSync(join(root, '.bridgie', 'runs', 'b'), { recursive: true });
  return root;
}
const write = (root, rec) => writeFileSync(runs.runnerFile(root, 'b'), JSON.stringify(rec));

test('no record: no run has started here', () => {
  assert.equal(runs.runnerState(project(), 'b').state, 'none');
});

test('a run records its process, host, start, step and heartbeat, and is running while it beats', () => {
  const root = project();
  runs.startRecord(root, 'b', ['b', '--push']);
  const rec = JSON.parse(readFileSync(runs.runnerFile(root, 'b'), 'utf8'));
  assert.equal(rec.pid, process.pid);
  assert.equal(rec.host, hostname());
  assert.deepEqual(rec.args, ['b', '--push']);
  assert.equal(rec.step, 'starting');
  assert.ok(Date.parse(rec.started) && Date.parse(rec.heartbeat));
  runs.beat(root, 'b', 'build T03');
  const s = runs.runnerState(root, 'b');
  assert.equal(s.state, 'running');
  assert.equal(s.record.step, 'build T03');
});

test('a run whose process is gone, with no end recorded, was interrupted', () => {
  const root = project();
  const now = new Date().toISOString();
  write(root, { pid: 999999999, host: hostname(), started: now, heartbeat: now, step: 'verify T12', args: ['b'] });
  assert.equal(runs.runnerState(root, 'b').state, 'interrupted');
});

test('a heartbeat gone quiet means interrupted, even if its pid now belongs to another process (a restarted container reuses pids)', () => {
  const root = project();
  const old = new Date(Date.now() - runs.HEARTBEAT_STALE_MS - 1000).toISOString();
  write(root, { pid: process.pid, host: hostname(), started: old, heartbeat: old, step: 'build T03', args: ['b'] });
  assert.equal(runs.runnerState(root, 'b').state, 'interrupted');
});

test('a run on another machine counts as running while its heartbeat is fresh', () => {
  const root = project();
  const now = new Date().toISOString();
  write(root, { pid: 999999999, host: 'elsewhere', started: now, heartbeat: now, step: 'build T03', args: ['b'] });
  assert.equal(runs.runnerState(root, 'b').state, 'running');
});

test('a run that stopped on purpose (done, waiting for a person, refused) is ended, not interrupted', () => {
  const root = project();
  runs.startRecord(root, 'b', ['b']);
  runs.endRecord(root, 'b', 'waiting for a person');
  const s = runs.runnerState(root, 'b');
  assert.equal(s.state, 'ended');
  assert.equal(s.record.ended.reason, 'waiting for a person');
});

test('an unreadable record reads as no run, never as a crash', () => {
  const root = project();
  writeFileSync(runs.runnerFile(root, 'b'), '{not json');
  assert.equal(runs.runnerState(root, 'b').state, 'none');
});

test('withRetries retries a passing failure with growing waits, and gives up after the last', async () => {
  const waits = [], said = [];
  let calls = 0;
  const ok = await runs.withRetries(async () => { if (++calls < 3) throw new Error(`glitch ${calls}`); return 'done'; },
    { retries: 3, waitMs: 10, sleep: async ms => waits.push(ms), log: m => said.push(m) });
  assert.equal(ok, 'done');
  assert.deepEqual(waits, [10, 20]);
  assert.match(said[0], /glitch 1/);
  calls = 0;
  await assert.rejects(runs.withRetries(async () => { calls++; throw new Error('down'); }, { retries: 2, waitMs: 1, sleep: async () => {}, log: () => {} }), /down/);
  assert.equal(calls, 3);
});

test('withRetries never retries a deliberate stop', async () => {
  let calls = 0;
  class Stop extends Error {}
  await assert.rejects(runs.withRetries(async () => { calls++; throw new Stop('waiting'); }, { retries: 3, waitMs: 1, sleep: async () => {}, log: () => {}, isFinal: e => e instanceof Stop }), /waiting/);
  assert.equal(calls, 1);
});
