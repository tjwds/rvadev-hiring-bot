import { reviewPosting } from "./review.js";
import { formatMissingReply, formatRemovalNotice } from "./format.js";
import { get, set, remove, entries } from "./store.js";
import { createLimiter, DEFAULTS } from "./limits.js";

const defaultLimiter = createLimiter();

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The warn-then-remove lifecycle: an incomplete post is warned once, and if it
 * still isn't fixed `graceMs` later the bot posts a removal notice inviting the
 * poster to repost — the actual deletion is left to a human admin. `since` scopes
 * the whole behaviour to recent posts, so switching it on doesn't retroactively
 * sweep the channel's back-catalogue — only posts created on or after it are ever
 * warned. All configurable in `.env`; passed through ctx so tests can pin it.
 */
export const WARN_DELETE_DEFAULTS = {
  since: Date.parse(process.env.WARN_DELETE_SINCE || "2026-09-01T00:00:00Z"),
  graceMs: (Number(process.env.WARN_DELETE_GRACE_DAYS) || 2) * DAY_MS,
};

/** Slack message ts is `"<seconds>.<counter>"`; the seconds are when it was posted. */
function postedAtMs(ts) {
  return Math.round(Number(ts) * 1000);
}

/**
 * Flatten the shapes a `message` event can arrive in. New messages and edits
 * both become an "upsert" so they run through exactly the same review path.
 */
export function normalize(event) {
  if (!event.subtype) {
    return {
      kind: "upsert",
      channel: event.channel,
      ts: event.ts,
      text: event.text ?? "",
      threadTs: event.thread_ts,
      botId: event.bot_id,
      user: event.user,
    };
  }

  if (event.subtype === "message_changed") {
    const message = event.message ?? {};
    if (message.subtype) return null; // tombstones and other odd edits
    return {
      kind: "upsert",
      channel: event.channel,
      ts: message.ts,
      text: message.text ?? "",
      threadTs: message.thread_ts,
      botId: message.bot_id,
      user: message.user,
    };
  }

  if (event.subtype === "message_deleted") {
    return { kind: "delete", channel: event.channel, ts: event.deleted_ts };
  }

  return null;
}

/** Model output goes to the log, so keep it to one line and a sane length. */
function forLog(text) {
  return String(text).replace(/\s+/g, " ").slice(0, 200);
}

export async function handleUpsert({ channel, ts, text, threadTs, botId, user }, ctx) {
  const {
    actions,
    logger,
    botUserId,
    review: runReview = reviewPosting,
    limiter = defaultLimiter,
    limits = DEFAULTS,
    warnDelete = WARN_DELETE_DEFAULTS,
    now = Date.now(),
  } = ctx;

  if (botId || user === botUserId) return;
  // Only top-level posts. A parent message carries thread_ts === ts once the
  // bot has replied to it, so compare rather than just checking for presence.
  if (threadTs && threadTs !== ts) return;
  if (!text.trim()) return;

  const prior = get(channel, ts);
  // Slack re-sends message_changed for things like link unfurls; only re-review
  // when the text actually changed.
  if (prior && prior.text === text) return;

  // --- Everything below this line costs money, so it is gated. ---

  // A warned post that gets edited into one of the skip paths below has changed
  // text we never got to re-review. Record that so the sweep won't delete it on
  // the strength of a warning that predates an edit we couldn't evaluate — the
  // edit might be the fix. warnedAt (the deletion clock) is left untouched, so a
  // later review that reconfirms the post is still incomplete deletes on the
  // original schedule rather than a reset one.
  const markUnreviewedEdit = () => {
    if (prior?.warnedAt) set(channel, ts, { unreviewedEdit: true });
  };

  if (text.length > limits.maxMessageChars) {
    logger.warn(`Skipping ${ts}: ${text.length} chars is over the review limit`);
    markUnreviewedEdit();
    return;
  }

  const reviews = (prior?.reviews ?? 0) + 1;
  if (reviews > limits.maxReviewsPerMessage) {
    logger.warn(`Skipping ${ts}: already reviewed ${prior.reviews} times`);
    markUnreviewedEdit();
    return;
  }

  const claim = limiter.tryConsume(user);
  if (!claim.ok) {
    logger.warn(`Skipping ${ts}: rate limited (${claim.reason})`);
    markUnreviewedEdit();
    return;
  }

  const review = await runReview(text, { logger });
  if (!review) {
    // The call was made and paid for, so it counts against this message's budget.
    set(channel, ts, { reviews });
    markUnreviewedEdit();
    return; // Something went wrong upstream — stay quiet.
  }

  logger.info(
    `Reviewed ${ts}: ${review.posting_type}, missing [${review.missing.join(", ")}] — ${forLog(review.notes)}`,
  );

  if (review.posting_type !== "job_posting") {
    // An edit can turn a job post into something else; clean up after ourselves.
    if (prior?.replyTs) await actions.deleteMessage(channel, prior.replyTs);
    if (prior?.noticeTs) await actions.deleteMessage(channel, prior.noticeTs);
    if (prior?.starred) await actions.removeStar(channel, ts);
    set(channel, ts, {
      text,
      reviews,
      postingType: review.posting_type,
      replyTs: undefined,
      noticeTs: undefined,
      starred: false,
      warnedAt: undefined,
      removalNoticed: false,
      unreviewedEdit: false,
    });
    return;
  }

  if (review.missing.length === 0) {
    if (prior?.replyTs) await actions.deleteMessage(channel, prior.replyTs);
    if (prior?.noticeTs) await actions.deleteMessage(channel, prior.noticeTs);
    await actions.addStar(channel, ts);
    set(channel, ts, {
      text,
      reviews,
      postingType: review.posting_type,
      replyTs: undefined,
      noticeTs: undefined,
      starred: true,
      warnedAt: undefined,
      removalNoticed: false,
      unreviewedEdit: false,
    });
    return;
  }

  // Only recent posts get the warn-then-remove treatment; older ones keep the
  // gentler "please edit" reply and are never flagged for removal. The removal
  // clock runs from the first warning, so an edit that leaves the post still
  // incomplete can't keep pushing the deadline out.
  const inScope = postedAtMs(ts) >= warnDelete.since;
  const warnedAt = inScope ? (prior?.warnedAt ?? now) : undefined;
  const body = formatMissingReply(review.missing, { deletionWarning: Boolean(warnedAt) });
  if (!body) {
    // Nothing recognizable to ask for — say nothing rather than something odd.
    logger.warn(`Skipping ${ts}: no usable items in [${review.missing.join(", ")}]`);
    if (prior?.noticeTs) await actions.deleteMessage(channel, prior.noticeTs);
    set(channel, ts, {
      text,
      reviews,
      postingType: review.posting_type,
      noticeTs: undefined,
      warnedAt: undefined,
      removalNoticed: false,
      unreviewedEdit: false,
    });
    return;
  }

  if (prior?.starred) await actions.removeStar(channel, ts);

  let replyTs = prior?.replyTs;

  if (replyTs) {
    const updated = await actions.updateReply(channel, replyTs, body);
    if (!updated) replyTs = undefined; // someone deleted our reply
  }
  if (!replyTs) {
    replyTs = await actions.postReply(channel, ts, body);
  }

  set(channel, ts, {
    text,
    reviews,
    postingType: review.posting_type,
    replyTs,
    starred: false,
    warnedAt,
    // This review is of the current text, so any prior "edited but not reviewed"
    // mark is now resolved.
    unreviewedEdit: false,
  });
}

export async function handleDelete({ channel, ts }, { actions }) {
  const prior = get(channel, ts);
  if (!prior) return;
  if (prior.replyTs) await actions.deleteMessage(channel, prior.replyTs);
  if (prior.noticeTs) await actions.deleteMessage(channel, prior.noticeTs);
  remove(channel, ts);
}

/** Is a warned post past its grace period, still unfixed, and not yet noticed? */
function isDueForRemovalNotice(entry, graceMs, now) {
  if (!entry?.warnedAt) return false; // never warned, or resolved since
  if (entry.starred || !entry.replyTs) return false; // fixed, or no warning standing
  if (entry.unreviewedEdit) return false; // edited since the warning, not yet re-reviewed — don't act on stale info
  if (entry.removalNoticed) return false; // already told them; don't repeat it every sweep
  return now - entry.warnedAt >= graceMs;
}

/**
 * Post the removal notice on posts that were warned and never fixed.
 *
 * Runs on a timer rather than off an event, since "two days after the warning"
 * has no Slack event to hang off of. It does not delete the offending post —
 * that is left to a human admin — it only posts a heads-up inviting the poster
 * to repost, and marks the entry so it isn't repeated on the next sweep. It only
 * ever touches posts the bot itself warned (`warnedAt` set) and that are still
 * incomplete, and it re-reads each entry under the per-message lock before
 * acting, so a fix that lands between the snapshot and the notice is honoured. It
 * makes no model calls — a reviewed edit that fixes a post clears `warnedAt`, and
 * an edit we couldn't re-review (over the size cap, out of review budget, rate
 * limited, or a failed review) sets `unreviewedEdit`, which also stays its hand.
 * So a post the sweep notices is one whose current text we reviewed and found
 * still incomplete.
 */
export async function sweepPosts(ctx) {
  const { actions, logger, warnDelete = WARN_DELETE_DEFAULTS, now = Date.now() } = ctx;

  for (const { channel, ts } of entries()) {
    if (ctx.channelId && channel !== ctx.channelId) continue;

    await withLock(`${channel}:${ts}`, async () => {
      const entry = get(channel, ts);
      if (!isDueForRemovalNotice(entry, warnDelete.graceMs, now)) return;

      logger.info(`Flagging ${ts} for removal: warned ${new Date(entry.warnedAt).toISOString()}, still incomplete`);
      const noticeTs = await actions.postReply(channel, ts, formatRemovalNotice());
      set(channel, ts, { removalNoticed: true, noticeTs });
    }).catch((error) => {
      logger.error(`Failed flagging warned post ${ts} for removal:`, error);
    });
  }
}

/**
 * Serialize work per message.
 *
 * Bolt runs listeners concurrently, so two quick edits to the same post used to
 * be able to interleave between reading the stored reply and writing it back —
 * both would see "no reply yet" and both would post one, leaving an orphaned
 * message the bot could no longer find or clean up. Chaining per message key
 * also makes the duplicate-delivery check upstream actually hold.
 */
const inFlight = new Map();

function withLock(key, fn) {
  const previous = inFlight.get(key) ?? Promise.resolve();
  const result = previous.then(fn, fn);
  const settled = result.catch(() => {});
  inFlight.set(key, settled);
  settled.then(() => {
    if (inFlight.get(key) === settled) inFlight.delete(key);
  });
  return result;
}

/** Entry point: normalize a raw Slack event and dispatch it. */
export async function handleEvent(event, ctx) {
  const normalized = normalize(event);
  if (!normalized) return;
  if (ctx.channelId && normalized.channel !== ctx.channelId) return;

  return withLock(`${normalized.channel}:${normalized.ts}`, async () => {
    try {
      if (normalized.kind === "upsert") await handleUpsert(normalized, ctx);
      else await handleDelete(normalized, ctx);
    } catch (error) {
      ctx.logger.error(`Failed handling message ${normalized.ts}:`, error);
    }
  });
}
