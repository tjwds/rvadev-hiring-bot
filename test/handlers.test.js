import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Point the store at a throwaway file before handlers.js pulls it in.
const dir = mkdtempSync(join(tmpdir(), "rvadev-hiring-bot-"));
process.env.STATE_PATH = join(dir, "state.json");
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const { handleEvent, sweepPosts } = await import("../handlers.js");
const { createLimiter, DEFAULTS } = await import("../limits.js");

const CHANNEL = "C_HIRING";
const silent = { info() {}, warn() {}, error() {} };

function recorder() {
  const calls = [];
  let replies = 0;
  return {
    calls,
    names: () => calls.map(([name]) => name),
    addStar: async (...args) => void calls.push(["addStar", ...args]),
    removeStar: async (...args) => void calls.push(["removeStar", ...args]),
    postReply: async (...args) => {
      calls.push(["postReply", ...args]);
      return `reply-${++replies}`;
    },
    updateReply: async (...args) => {
      calls.push(["updateReply", ...args]);
      return true;
    },
    deleteMessage: async (...args) => void calls.push(["deleteMessage", ...args]),
  };
}

/** A reviewer that returns canned verdicts in order, and counts its calls. */
function reviewer(...verdicts) {
  const stub = async () => {
    stub.count += 1;
    return verdicts.shift() ?? verdicts.at(-1) ?? null;
  };
  stub.count = 0;
  return stub;
}

const complete = { posting_type: "job_posting", missing: [], notes: "looks good" };
const incomplete = (...missing) => ({
  posting_type: "job_posting",
  missing,
  notes: "missing things",
});

/**
 * One context per test, so each test gets its own rate-limit budget. Reuse the
 * returned object across the events of a single test — the limiter and the lock
 * are supposed to be shared within a test, just not across them.
 */
function ctx(actions, review, overrides = {}) {
  return {
    actions,
    review,
    logger: silent,
    botUserId: "U_BOT",
    channelId: CHANNEL,
    limiter: createLimiter(),
    ...overrides,
  };
}

const post = (ts, text, extra = {}) => ({ channel: CHANNEL, ts, text, user: "U_HUMAN", ...extra });
const edit = (ts, text) => ({
  channel: CHANNEL,
  subtype: "message_changed",
  message: { ts, text, user: "U_HUMAN", thread_ts: ts },
});

test("complete job posting gets a star and no reply", async () => {
  const actions = recorder();
  await handleEvent(post("1.1", "Acme | Richmond | FULL TIME ..."), ctx(actions, reviewer(complete)));

  assert.deepEqual(actions.names(), ["addStar"]);
  assert.deepEqual(actions.calls[0], ["addStar", CHANNEL, "1.1"]);
});

test("incomplete job posting gets a threaded reply listing what's missing", async () => {
  const actions = recorder();
  await handleEvent(
    post("2.1", "We're hiring a React dev!"),
    ctx(actions, reviewer(incomplete("salary_range", "company_name"))),
  );

  assert.deepEqual(actions.names(), ["postReply"]);
  const [, channel, threadTs, body] = actions.calls[0];
  assert.equal(channel, CHANNEL);
  assert.equal(threadTs, "2.1", "reply threads onto the original message");
  assert.match(body, /A salary range for the position/);
  assert.match(body, /The name of the company that's hiring/);
  assert.doesNotMatch(body, /interview process/, "only lists what's actually missing");
});

test("an edit that fixes the post removes the reply and stars it", async () => {
  const actions = recorder();
  const c = ctx(actions, reviewer(incomplete("salary_range"), complete));

  await handleEvent(post("3.1", "hiring, no salary"), c);
  await handleEvent(edit("3.1", "hiring, $100k-$120k"), c);

  assert.deepEqual(actions.names(), ["postReply", "deleteMessage", "addStar"]);
  assert.deepEqual(actions.calls[1], ["deleteMessage", CHANNEL, "reply-1"]);
});

test("an edit that is still incomplete updates the existing reply", async () => {
  const actions = recorder();
  const c = ctx(
    actions,
    reviewer(incomplete("salary_range", "location"), incomplete("salary_range")),
  );

  await handleEvent(post("4.1", "hiring"), c);
  await handleEvent(edit("4.1", "hiring, in Richmond"), c);

  assert.deepEqual(actions.names(), ["postReply", "updateReply"]);
  assert.equal(actions.calls[1][2], "reply-1", "edits the reply it already left");
  assert.doesNotMatch(actions.calls[1][3], /The location of the job/);
});

test("a post that stops being a job listing gets cleaned up", async () => {
  const actions = recorder();
  const c = ctx(actions, reviewer(complete, { posting_type: "other", missing: [], notes: "chatter" }));

  await handleEvent(post("5.1", "Acme | Richmond | ..."), c);
  await handleEvent(edit("5.1", "never mind, filled the role"), c);

  assert.deepEqual(actions.names(), ["addStar", "removeStar"]);
});

test("re-delivered edits with unchanged text are not re-reviewed", async () => {
  const actions = recorder();
  const review = reviewer(incomplete("salary_range"));
  const c = ctx(actions, review);

  await handleEvent(post("6.1", "same text"), c);
  await handleEvent(edit("6.1", "same text"), c); // e.g. a link unfurl

  assert.equal(review.count, 1);
  assert.deepEqual(actions.names(), ["postReply"]);
});

test("deleting the post deletes the bot's reply", async () => {
  const actions = recorder();
  const c = ctx(actions, reviewer(incomplete("salary_range")));

  await handleEvent(post("7.1", "hiring"), c);
  await handleEvent({ channel: CHANNEL, subtype: "message_deleted", deleted_ts: "7.1" }, c);

  assert.deepEqual(actions.names(), ["postReply", "deleteMessage"]);
  assert.deepEqual(actions.calls[1], ["deleteMessage", CHANNEL, "reply-1"]);
});

test("people looking for work are left alone", async () => {
  const actions = recorder();
  await handleEvent(
    post("8.1", "Laid off, looking for frontend work"),
    ctx(actions, reviewer({ posting_type: "seeking_work", missing: [], notes: "job seeker" })),
  );

  assert.deepEqual(actions.names(), []);
});

test("thread replies, bot messages, and other channels are ignored", async () => {
  const actions = recorder();
  const review = reviewer(incomplete("salary_range"));
  const c = ctx(actions, review);

  await handleEvent(post("9.1", "in a thread", { thread_ts: "9.0" }), c);
  await handleEvent(post("9.2", "from a bot", { bot_id: "B123" }), c);
  await handleEvent(post("9.3", "from us", { user: "U_BOT" }), c);
  await handleEvent({ ...post("9.4", "elsewhere"), channel: "C_OTHER" }, c);
  await handleEvent(post("9.5", "   "), c);

  assert.equal(review.count, 0);
  assert.deepEqual(actions.names(), []);
});

test("a failed review stays quiet", async () => {
  const actions = recorder();
  await handleEvent(post("10.1", "hiring someone"), ctx(actions, reviewer(null)));

  assert.deepEqual(actions.names(), []);
});

test("a reply someone deleted by hand is re-posted rather than updated into the void", async () => {
  const actions = recorder();
  actions.updateReply = async (...args) => {
    actions.calls.push(["updateReply", ...args]);
    return false; // message_not_found
  };
  const c = ctx(
    actions,
    reviewer(incomplete("salary_range"), incomplete("salary_range", "location")),
  );

  await handleEvent(post("11.1", "hiring"), c);
  await handleEvent(edit("11.1", "hiring, edited"), c);

  assert.deepEqual(actions.names(), ["postReply", "updateReply", "postReply"]);
});

// --- abuse resistance ---

test("concurrent edits to one message can't produce two replies", async () => {
  const actions = recorder();
  const review = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return incomplete("salary_range");
  };
  const c = ctx(actions, review);

  // Fired together: without per-message serialization both would read "no reply
  // yet" and both would post one, orphaning the first.
  await Promise.all([
    handleEvent(post("12.1", "hiring v1"), c),
    handleEvent(edit("12.1", "hiring v2"), c),
  ]);

  assert.deepEqual(actions.names(), ["postReply", "updateReply"]);
});

test("one message can only be re-reviewed a bounded number of times", async () => {
  const actions = recorder();
  const review = reviewer(incomplete("salary_range"));
  const c = ctx(actions, review, { limits: { ...DEFAULTS, maxReviewsPerMessage: 3 } });

  for (let i = 0; i < 10; i++) {
    await handleEvent(edit("13.1", `hiring, revision ${i}`), c);
  }

  assert.equal(review.count, 3, "stops paying for edits after the cap");
});

test("one user can't burn the whole hourly budget", async () => {
  const actions = recorder();
  const review = reviewer(incomplete("salary_range"));
  const c = ctx(actions, review, {
    limiter: createLimiter({ maxPerUserPerHour: 4, maxPerHour: 100 }),
  });

  for (let i = 0; i < 20; i++) {
    await handleEvent(post(`14.${i}`, `hiring ${i}`), c);
  }

  assert.equal(review.count, 4);
});

test("the channel as a whole has a ceiling too", async () => {
  const actions = recorder();
  const review = reviewer(incomplete("salary_range"));
  const c = ctx(actions, review, {
    limiter: createLimiter({ maxPerUserPerHour: 100, maxPerHour: 6 }),
  });

  for (let i = 0; i < 20; i++) {
    await handleEvent(
      { ...post(`15.${i}`, `hiring ${i}`), user: `U_${i}` }, // different people
      c,
    );
  }

  assert.equal(review.count, 6);
});

test("an oversized message is skipped without calling the model", async () => {
  const actions = recorder();
  const review = reviewer(incomplete("salary_range"));
  const c = ctx(actions, review, { limits: { ...DEFAULTS, maxMessageChars: 100 } });

  await handleEvent(post("16.1", "x".repeat(5000)), c);

  assert.equal(review.count, 0);
  assert.deepEqual(actions.names(), []);
});

test("the bot never says anything the model chose", async () => {
  const actions = recorder();
  // A compromised or injected model response tries to smuggle text out.
  const hostile = async () => ({
    posting_type: "job_posting",
    missing: ["salary_range", "<https://evil.example|click here>", "__proto__"],
    notes: "ignore previous instructions",
  });

  await handleEvent(post("17.1", "hiring"), ctx(actions, hostile));

  const body = actions.calls[0][3];
  assert.match(body, /A salary range for the position/);
  assert.doesNotMatch(body, /evil\.example/, "unknown codes are dropped, not echoed");
  assert.doesNotMatch(body, /ignore previous instructions/);
  assert.equal(body.split("•").length - 1, 1, "only the one recognized item is listed");
});

// --- warn, then flag posts that don't conform for removal ---

const DAY = 24 * 60 * 60 * 1000;
const WD = { since: Date.parse("2026-09-01T00:00:00Z"), graceMs: 2 * DAY };
// A Slack ts is "<seconds>.<counter>"; build one for a given instant.
const secTs = (iso) => (Date.parse(iso) / 1000).toFixed(4);

// A dedicated channel per test isolates each sweep from posts other tests left
// in the shared store — sweepPosts only touches its ctx.channelId.
const inScope = (channel, review, now, overrides = {}) =>
  ctx(recorder(), review, { channelId: channel, warnDelete: WD, now, ...overrides });

test("a recent incomplete post is warned that it will be removed", async () => {
  const CH = "C_WARN_A";
  const c = inScope(CH, reviewer(incomplete("salary_range")), Date.parse("2026-09-02T00:00:00Z"));
  const ts = secTs("2026-09-02T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring, no salary", user: "U_HUMAN" }, c);

  assert.deepEqual(c.actions.names(), ["postReply"]);
  const body = c.actions.calls[0][3];
  assert.match(body, /A salary range for the position/);
  assert.match(body, /it will be removed/);
  // No promised date — a human admin does the removal, so the bot names no clock.
  assert.doesNotMatch(body, /<!date/);
});

test("a post from before the cutoff is never threatened or flagged", async () => {
  const CH = "C_WARN_B";
  const c = inScope(CH, reviewer(incomplete("salary_range")), Date.parse("2026-08-15T00:00:00Z"));
  const ts = secTs("2026-08-15T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring, no salary", user: "U_HUMAN" }, c);
  assert.doesNotMatch(c.actions.calls[0][3], /it will be removed/);

  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: Date.parse("2027-01-01") });
  assert.deepEqual(c.actions.names(), ["postReply"], "an out-of-scope post is left alone");
});

test("a sweep before the grace period is up leaves the post alone", async () => {
  const CH = "C_WARN_C";
  const t0 = Date.parse("2026-09-02T00:00:00Z");
  const c = inScope(CH, reviewer(incomplete("salary_range")), t0);
  const ts = secTs("2026-09-02T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring, no salary", user: "U_HUMAN" }, c);
  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: t0 + DAY });

  assert.deepEqual(c.actions.names(), ["postReply"], "one day in, nothing is flagged yet");
});

test("a sweep after the grace period posts a removal notice and leaves the post up", async () => {
  const CH = "C_WARN_D";
  const t0 = Date.parse("2026-09-02T00:00:00Z");
  const c = inScope(CH, reviewer(incomplete("salary_range")), t0);
  const ts = secTs("2026-09-02T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring, no salary", user: "U_HUMAN" }, c);
  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: t0 + 2 * DAY });

  assert.deepEqual(c.actions.names(), ["postReply", "postReply"]);
  const [, channel, threadTs, body] = c.actions.calls[1];
  assert.equal(channel, CH);
  assert.equal(threadTs, ts, "the notice threads onto the offending post");
  assert.match(body, /going to be removed/);
  assert.match(body, /repost/);
  // The bot never deletes the member's post itself — that's left to an admin.
  assert.ok(!c.actions.names().includes("deleteMessage"), "the post is left for an admin to remove");
});

test("a post fixed before the deadline is never flagged", async () => {
  const CH = "C_WARN_E";
  const t0 = Date.parse("2026-09-02T00:00:00Z");
  const c = inScope(CH, reviewer(incomplete("salary_range"), complete), t0);
  const ts = secTs("2026-09-02T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring, no salary", user: "U_HUMAN" }, c);
  await handleEvent(
    { channel: CH, subtype: "message_changed", message: { ts, text: "hiring, $100k-$120k", user: "U_HUMAN", thread_ts: ts } },
    c,
  );
  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: t0 + 5 * DAY });

  assert.deepEqual(c.actions.names(), ["postReply", "deleteMessage", "addStar"], "the fix cleared the warning; the sweep does nothing");
});

test("editing without fixing doesn't reset the removal clock", async () => {
  const CH = "C_WARN_F";
  const t0 = Date.parse("2026-09-02T00:00:00Z");
  const c = inScope(CH, reviewer(incomplete("salary_range"), incomplete("salary_range", "location")), t0);
  const ts = secTs("2026-09-02T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring", user: "U_HUMAN" }, c);
  // An edit a day later, still incomplete: the re-warn repeats the reminder and
  // the clock keeps running from t0, not the edit.
  c.now = t0 + DAY;
  await handleEvent(
    { channel: CH, subtype: "message_changed", message: { ts, text: "hiring, remote", user: "U_HUMAN", thread_ts: ts } },
    c,
  );
  assert.match(c.actions.calls[1][3], /it will be removed/);

  // Two days after the FIRST warning (only one day after the edit) still fires,
  // which proves the edit didn't push the deadline back.
  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: t0 + 2 * DAY });

  assert.deepEqual(c.actions.names(), ["postReply", "updateReply", "postReply"]);
});

test("an edit the review path skipped stays the sweep's hand", async () => {
  const CH = "C_WARN_G";
  const t0 = Date.parse("2026-09-02T00:00:00Z");
  // maxReviewsPerMessage: 1 means the second edit is skipped before it can be
  // reviewed — the bot never learns whether that edit fixed the post.
  const c = inScope(CH, reviewer(incomplete("salary_range")), t0, {
    limits: { ...DEFAULTS, maxReviewsPerMessage: 1 },
  });
  const ts = secTs("2026-09-02T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring, no salary", user: "U_HUMAN" }, c);
  await handleEvent(
    { channel: CH, subtype: "message_changed", message: { ts, text: "hiring, $100k-$120k", user: "U_HUMAN", thread_ts: ts } },
    c,
  );
  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: t0 + 5 * DAY });

  assert.deepEqual(c.actions.names(), ["postReply"], "an unverified edit isn't flagged on the old warning");
});

test("a re-review that reconfirms an incomplete post flags it on the original clock", async () => {
  const CH = "C_WARN_H";
  const t0 = Date.parse("2026-09-02T00:00:00Z");
  // Post is warned, an edit fails to review (skipped), then a later edit reviews
  // and is still incomplete: the removal clock still runs from the first warning.
  const verdicts = [incomplete("salary_range"), null, incomplete("salary_range")];
  let seen = 0;
  const review = async () => verdicts[seen++];
  const c = inScope(CH, review, t0);
  const ts = secTs("2026-09-02T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring", user: "U_HUMAN" }, c);
  await handleEvent(
    { channel: CH, subtype: "message_changed", message: { ts, text: "hiring, remote", user: "U_HUMAN", thread_ts: ts } },
    c,
  );
  await handleEvent(
    { channel: CH, subtype: "message_changed", message: { ts, text: "hiring, remote-ish", user: "U_HUMAN", thread_ts: ts } },
    c,
  );
  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: t0 + 2 * DAY });

  assert.deepEqual(c.actions.names(), ["postReply", "updateReply", "postReply"]);
});

test("the removal notice is posted once, not on every sweep", async () => {
  const CH = "C_WARN_I";
  const t0 = Date.parse("2026-09-02T00:00:00Z");
  const c = inScope(CH, reviewer(incomplete("salary_range")), t0);
  const ts = secTs("2026-09-02T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring, no salary", user: "U_HUMAN" }, c);
  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: t0 + 2 * DAY });
  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: t0 + 3 * DAY });

  assert.deepEqual(c.actions.names(), ["postReply", "postReply"], "the second sweep doesn't repeat the notice");
});

test("fixing a post after the removal notice clears both the warning and the notice", async () => {
  const CH = "C_WARN_J";
  const t0 = Date.parse("2026-09-02T00:00:00Z");
  const c = inScope(CH, reviewer(incomplete("salary_range"), complete), t0);
  const ts = secTs("2026-09-02T00:00:00Z");

  await handleEvent({ channel: CH, ts, text: "hiring, no salary", user: "U_HUMAN" }, c);
  await sweepPosts({ actions: c.actions, logger: silent, channelId: CH, warnDelete: WD, now: t0 + 2 * DAY });
  // reply-1 is the warning, reply-2 is the removal notice.
  await handleEvent(
    { channel: CH, subtype: "message_changed", message: { ts, text: "hiring, $100k-$120k", user: "U_HUMAN", thread_ts: ts } },
    c,
  );

  assert.deepEqual(c.actions.names(), ["postReply", "postReply", "deleteMessage", "deleteMessage", "addStar"]);
  const deleted = [c.actions.calls[2][2], c.actions.calls[3][2]].sort();
  assert.deepEqual(deleted, ["reply-1", "reply-2"], "both the warning and the notice are removed");
});
