import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "rvadev-hiring-bot-store-"));
const statePath = join(dir, "state.json");
process.env.STATE_PATH = statePath;
process.env.STATE_MAX_ENTRIES = "5";
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const store = await import("../store.js");

test("the state file is capped so channel spam can't grow it forever", () => {
  for (let i = 0; i < 50; i++) {
    store.set("C_HIRING", `${i}.0`, { text: `message ${i}` });
  }

  assert.equal(store.size(), 5);
  const onDisk = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(Object.keys(onDisk).length, 5);
});

test("the entries kept are the most recent ones", () => {
  assert.ok(store.get("C_HIRING", "49.0"), "newest survives");
  assert.equal(store.get("C_HIRING", "0.0"), undefined, "oldest is evicted");
});

test("round-tripping a message keeps what the bot needs to clean up", () => {
  store.set("C_HIRING", "100.0", { text: "hi", replyTs: "200.0", starred: false, reviews: 2 });
  const entry = store.get("C_HIRING", "100.0");

  assert.equal(entry.replyTs, "200.0");
  assert.equal(entry.reviews, 2);
  assert.ok(entry.updatedAt > 0, "stamped so it can be pruned by age");

  store.remove("C_HIRING", "100.0");
  assert.equal(store.get("C_HIRING", "100.0"), undefined);
});
