import { test } from "node:test";
import assert from "node:assert/strict";

import { createLimiter } from "../limits.js";
import { formatMissingReply, labelFor } from "../format.js";

test("per-user budget is enforced, and is per user", () => {
  const limiter = createLimiter({ maxPerUserPerHour: 3, maxPerHour: 100 });

  assert.deepEqual(
    [1, 2, 3, 4].map(() => limiter.tryConsume("U_A").ok),
    [true, true, true, false],
  );
  assert.equal(limiter.tryConsume("U_B").ok, true, "one loud user doesn't block everyone");
});

test("the overall ceiling stops a crowd", () => {
  const limiter = createLimiter({ maxPerUserPerHour: 100, maxPerHour: 3 });

  const results = ["U_A", "U_B", "U_C", "U_D"].map((u) => limiter.tryConsume(u).ok);
  assert.deepEqual(results, [true, true, true, false]);
});

test("a rejected attempt consumes nothing", () => {
  const limiter = createLimiter({ maxPerUserPerHour: 1, maxPerHour: 100 });

  limiter.tryConsume("U_A");
  limiter.tryConsume("U_A"); // rejected
  limiter.tryConsume("U_A"); // rejected
  assert.equal(limiter.stats().inWindow, 1, "rejections aren't counted against the channel");
});

test("budget refills as the window slides", () => {
  let clock = 1_000_000;
  const limiter = createLimiter({
    maxPerUserPerHour: 2,
    maxPerHour: 100,
    windowMs: 1000,
    now: () => clock,
  });

  assert.equal(limiter.tryConsume("U_A").ok, true);
  assert.equal(limiter.tryConsume("U_A").ok, true);
  assert.equal(limiter.tryConsume("U_A").ok, false);

  clock += 1001;
  assert.equal(limiter.tryConsume("U_A").ok, true, "old attempts age out");
});

test("the formatter refuses codes it doesn't recognize", () => {
  assert.equal(labelFor("salary_range"), "A salary range for the position");
  assert.equal(labelFor("<https://evil.example|click me>"), undefined);
  assert.equal(labelFor("constructor"), undefined, "no prototype-chain lookups");
  assert.equal(labelFor("__proto__"), undefined);
});

test("a reply is only built from recognized codes", () => {
  const body = formatMissingReply(["salary_range", "constructor", "totally_made_up"]);
  assert.equal(body.split("•").length - 1, 1);
  assert.match(body, /A salary range for the position/);

  assert.equal(formatMissingReply(["nothing_real"]), null, "nothing usable means no message");
  assert.equal(formatMissingReply([]), null);
  assert.equal(formatMissingReply(undefined), null);
});
