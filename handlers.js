import { reviewPosting } from "./review.js";
import { formatMissingReply } from "./format.js";
import { get, set, remove } from "./store.js";
import { createLimiter, DEFAULTS } from "./limits.js";

const defaultLimiter = createLimiter();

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

  if (text.length > limits.maxMessageChars) {
    logger.warn(`Skipping ${ts}: ${text.length} chars is over the review limit`);
    return;
  }

  const reviews = (prior?.reviews ?? 0) + 1;
  if (reviews > limits.maxReviewsPerMessage) {
    logger.warn(`Skipping ${ts}: already reviewed ${prior.reviews} times`);
    return;
  }

  const claim = limiter.tryConsume(user);
  if (!claim.ok) {
    logger.warn(`Skipping ${ts}: rate limited (${claim.reason})`);
    return;
  }

  const review = await runReview(text, { logger });
  if (!review) {
    // The call was made and paid for, so it counts against this message's budget.
    set(channel, ts, { reviews });
    return; // Something went wrong upstream — stay quiet.
  }

  logger.info(
    `Reviewed ${ts}: ${review.posting_type}, missing [${review.missing.join(", ")}] — ${forLog(review.notes)}`,
  );

  if (review.posting_type !== "job_posting") {
    // An edit can turn a job post into something else; clean up after ourselves.
    if (prior?.replyTs) await actions.deleteMessage(channel, prior.replyTs);
    if (prior?.starred) await actions.removeStar(channel, ts);
    set(channel, ts, {
      text,
      reviews,
      postingType: review.posting_type,
      replyTs: undefined,
      starred: false,
    });
    return;
  }

  if (review.missing.length === 0) {
    if (prior?.replyTs) await actions.deleteMessage(channel, prior.replyTs);
    await actions.addStar(channel, ts);
    set(channel, ts, {
      text,
      reviews,
      postingType: review.posting_type,
      replyTs: undefined,
      starred: true,
    });
    return;
  }

  const body = formatMissingReply(review.missing);
  if (!body) {
    // Nothing recognizable to ask for — say nothing rather than something odd.
    logger.warn(`Skipping ${ts}: no usable items in [${review.missing.join(", ")}]`);
    set(channel, ts, { text, reviews, postingType: review.posting_type });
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
  });
}

export async function handleDelete({ channel, ts }, { actions }) {
  const prior = get(channel, ts);
  if (!prior) return;
  if (prior.replyTs) await actions.deleteMessage(channel, prior.replyTs);
  remove(channel, ts);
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
