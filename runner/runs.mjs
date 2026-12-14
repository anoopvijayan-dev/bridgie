// The run record (resumable runs). `bridgie run` writes who runs it and how recently it was alive to
// .bridgie/runs/<slug>/runner.json (this machine's note, never committed), beats it while it works,
// and records its end when it stops on purpose: done, waiting for a person, or refused. A record
// with no end whose heartbeat has gone quiet is a run that a closed terminal, a restarted machine or
// a recycled container killed: `status` reports it and `run --resume` restarts it.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { pidAlive } from './state.mjs';

/** How often a run beats its record, and how long a silent one is taken to be gone. */
export const HEARTBEAT_MS = 30_000;
export const HEARTBEAT_STALE_MS = 4 * HEARTBEAT_MS;

export const runnerFile = (root, slug) => join(root, '.bridgie', 'runs', slug, 'runner.json');
export const runLogFile = (root, slug) => join(root, '.bridgie', 'runs', slug, 'run.log');

export function readRecord(root, slug) {
  try { return JSON.parse(readFileSync(runnerFile(root, slug), 'utf8')); } catch { return null; }
}

function writeRecord(root, slug, rec) {
  const file = runnerFile(root, slug);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Starts this process's record: its pid, machine, the arguments to resume it with, and a first beat. */
export function startRecord(root, slug, args) {
  const now = new Date().toISOString();
  writeRecord(root, slug, { pid: process.pid, host: hostname(), started: now, heartbeat: now, step: 'starting', args: [...args] });
}

/** Beats the record, and names the step the run is on when given. A record this process does not own is left alone. */
export function beat(root, slug, step) {
  const rec = readRecord(root, slug);
  if (!rec || rec.pid !== process.pid || rec.host !== hostname() || rec.ended) return;
  rec.heartbeat = new Date().toISOString();
  if (step) rec.step = step;
  writeRecord(root, slug, rec);
}

/** Records that the run stopped on purpose, and why, so it is never taken for an interrupted one. */
export function endRecord(root, slug, reason) {
  const rec = readRecord(root, slug);
  if (!rec || rec.pid !== process.pid || rec.host !== hostname()) return;
  rec.ended = { at: new Date().toISOString(), reason: String(reason || 'stopped') };
  writeRecord(root, slug, rec);
}

/**
 * none: no run has been recorded here. running: its heartbeat is fresh and, on this machine, its
 * process is alive. ended: it stopped on purpose. interrupted: it has no end and has gone quiet, or
 * its process is gone. A pid alone proves nothing after a restart, which reuses pids.
 */
export function runnerState(root, slug, now = Date.now()) {
  const record = readRecord(root, slug);
  if (!record || typeof record !== 'object') return { state: 'none', record: null };
  if (record.ended) return { state: 'ended', record };
  const fresh = now - Date.parse(record.heartbeat) < HEARTBEAT_STALE_MS;
  const here = record.host === hostname();
  if (fresh && (!here || pidAlive(record.pid))) return { state: 'running', record };
  return { state: 'interrupted', record };
}

const pause = ms => new Promise(r => setTimeout(r, ms));

/**
 * Runs `fn`, and on a failure that is not final waits and runs it again, the wait doubling each time,
 * up to `retries` more times: a dropped network or a model CLI that crashed should not end a run of
 * hours. A deliberate stop (`isFinal`) is never retried.
 */
export async function withRetries(fn, { retries = 3, waitMs = 30_000, sleep = pause, log = () => {}, isFinal = () => false } = {}) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (isFinal(e) || i >= retries) throw e;
      const wait = waitMs * 2 ** i;
      log(`${e?.message ?? e}: trying again in ${Math.round(wait / 1000)} s (${i + 1} of ${retries})`);
      await sleep(wait);
    }
  }
}

export const recordExists = (root, slug) => existsSync(runnerFile(root, slug));
