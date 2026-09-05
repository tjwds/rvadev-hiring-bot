import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = process.env.STATE_PATH || join(here, "state.json");

// Anyone in the workspace can post, and every post writes an entry, so the file
// is bounded on both age and count. Job posts stop being edited long before
// these limits, and the whole file is rewritten on each save — letting it grow
// without bound would turn every message into a progressively slower disk write.
const MAX_ENTRIES = Number(process.env.STATE_MAX_ENTRIES) || 2000;
const MAX_AGE_MS = (Number(process.env.STATE_MAX_AGE_DAYS) || 30) * 24 * 60 * 60 * 1000;

/**
 * What the bot has already done to a given message, so that an edit can update
 * or clean up the previous reply instead of piling on a second one. A flat JSON
 * file is plenty — this is a low-traffic channel and losing it costs at most a
 * duplicate reply after a restart.
 */
let state = {};

try {
  state = JSON.parse(readFileSync(STATE_PATH, "utf8"));
} catch {
  state = {};
}

function prune(now) {
  for (const [key, entry] of Object.entries(state)) {
    if (now - (entry.updatedAt ?? 0) > MAX_AGE_MS) delete state[key];
  }

  const keys = Object.keys(state);
  if (keys.length <= MAX_ENTRIES) return;

  keys
    .sort((a, b) => (state[a].updatedAt ?? 0) - (state[b].updatedAt ?? 0))
    .slice(0, keys.length - MAX_ENTRIES)
    .forEach((key) => delete state[key]);
}

function persist() {
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}

prune(Date.now());

export function keyFor(channel, ts) {
  return `${channel}:${ts}`;
}

export function get(channel, ts) {
  return state[keyFor(channel, ts)];
}

export function set(channel, ts, value) {
  const now = Date.now();
  const key = keyFor(channel, ts);
  state[key] = { ...state[key], ...value, updatedAt: now };
  prune(now);
  persist();
}

export function remove(channel, ts) {
  delete state[keyFor(channel, ts)];
  persist();
}

/**
 * Every tracked message with its channel/ts split back out of the key, so a
 * periodic sweep can find posts that are due for deletion. Returns a snapshot;
 * callers must not assume an entry still exists by the time they act on it.
 */
export function entries() {
  return Object.entries(state).map(([key, value]) => {
    const sep = key.indexOf(":");
    return { channel: key.slice(0, sep), ts: key.slice(sep + 1), ...value };
  });
}

/** For tests and diagnostics. */
export function size() {
  return Object.keys(state).length;
}
