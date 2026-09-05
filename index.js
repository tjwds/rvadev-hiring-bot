import "dotenv/config";
import { App, LogLevel } from "@slack/bolt";

import { handleEvent, sweepPosts } from "./handlers.js";

const STAR = "star";

const {
  SLACK_BOT_TOKEN,
  SLACK_APP_TOKEN,
  SLACK_CHANNEL_ID,
  SLACK_CHANNEL_NAME = "hiring-looking",
  LOG_LEVEL = "info",
} = process.env;

// How often to look for warned posts whose grace period has run out, so the bot
// can post the removal notice (a human admin does the actual deletion).
const SWEEP_MS = (Number(process.env.WARN_DELETE_SWEEP_MINUTES) || 60) * 60 * 1000;

const DRY_RUN = String(process.env.DRY_RUN).toLowerCase() === "true";

for (const name of ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "ANTHROPIC_API_KEY"]) {
  if (!process.env[name]) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
}

const app = new App({
  token: SLACK_BOT_TOKEN,
  appToken: SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel[LOG_LEVEL.toUpperCase()] ?? LogLevel.INFO,
});

/** Resolve the channel to watch, by ID if given and by name otherwise. */
async function resolveChannelId(client) {
  if (SLACK_CHANNEL_ID) return SLACK_CHANNEL_ID;

  let cursor;
  do {
    const result = await client.conversations.list({
      types: "public_channel",
      exclude_archived: true,
      limit: 1000,
      cursor,
    });
    const match = result.channels.find((c) => c.name === SLACK_CHANNEL_NAME);
    if (match) return match.id;
    cursor = result.response_metadata?.next_cursor || undefined;
  } while (cursor);

  throw new Error(
    `Could not find #${SLACK_CHANNEL_NAME}. Set SLACK_CHANNEL_ID directly, or check that the app has the channels:read scope.`,
  );
}

/**
 * Every write to Slack goes through here, so DRY_RUN can log an action instead
 * of taking it, and so expected "already done" errors don't crash a handler.
 */
function makeActions(client, logger) {
  const skip = (description) => {
    logger.info(`[dry run] would ${description}`);
  };

  const tolerate = async (fn, ...ignorable) => {
    try {
      return await fn();
    } catch (error) {
      if (ignorable.includes(error?.data?.error)) return undefined;
      throw error;
    }
  };

  return {
    async addStar(channel, ts) {
      if (DRY_RUN) return skip(`react :${STAR}: on ${ts}`);
      await tolerate(
        () => client.reactions.add({ channel, timestamp: ts, name: STAR }),
        "already_reacted",
      );
    },

    async removeStar(channel, ts) {
      if (DRY_RUN) return skip(`remove :${STAR}: from ${ts}`);
      await tolerate(
        () => client.reactions.remove({ channel, timestamp: ts, name: STAR }),
        "no_reaction",
        "message_not_found",
      );
    },

    async postReply(channel, threadTs, text) {
      if (DRY_RUN) {
        skip(`reply in thread on ${threadTs}:\n${text}`);
        return undefined;
      }
      const result = await client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text,
        unfurl_links: false,
      });
      return result.ts;
    },

    async updateReply(channel, ts, text) {
      if (DRY_RUN) {
        skip(`update reply ${ts}:\n${text}`);
        return true;
      }
      const result = await tolerate(
        () => client.chat.update({ channel, ts, text }),
        "message_not_found",
      );
      return Boolean(result);
    },

    async deleteMessage(channel, ts) {
      if (DRY_RUN) return skip(`delete message ${ts}`);
      await tolerate(
        () => client.chat.delete({ channel, ts }),
        "message_not_found",
      );
    },
  };
}

const start = async () => {
  const channelId = await resolveChannelId(app.client);
  const { user_id: botUserId } = await app.client.auth.test();

  app.event("message", async ({ event, client, logger }) => {
    await handleEvent(event, {
      actions: makeActions(client, logger),
      logger,
      botUserId,
      channelId,
    });
  });

  // The removal notice happens on a clock, not a Slack event: sweep at startup
  // (to catch posts that came due while the bot was down) and then on an interval.
  const sweep = () =>
    sweepPosts({
      actions: makeActions(app.client, app.logger),
      logger: app.logger,
      channelId,
    }).catch((error) => app.logger.error("Sweep failed:", error));

  await sweep();
  setInterval(sweep, SWEEP_MS).unref();

  await app.start();
  console.log(
    `Watching ${SLACK_CHANNEL_ID ? channelId : `#${SLACK_CHANNEL_NAME} (${channelId})`}${
      DRY_RUN ? " — DRY RUN, no messages or reactions will be posted" : ""
    }`,
  );
};

start().catch((error) => {
  console.error(error);
  process.exit(1);
});
