/**
 * Throttles how often the bot is willing to call Claude.
 *
 * Every message and every *edit* in the channel is a paid API call, and anyone
 * in the workspace can edit a message as fast as they can script it. Without a
 * ceiling, one person can run up an arbitrary bill. These limits cap the damage
 * at a known number; the failure mode when they trip is that the bot stays
 * quiet, which is the same way it fails everywhere else.
 */

const HOUR_MS = 60 * 60 * 1000;

function number(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const DEFAULTS = {
  // Longest message worth reviewing. Real job posts run well under this; the
  // Slack ceiling is 40,000 characters, which is ~11k tokens of input per call.
  maxMessageChars: number(process.env.MAX_MESSAGE_CHARS, 10000),
  // How many times a single message will be re-reviewed as it is edited.
  maxReviewsPerMessage: number(process.env.MAX_REVIEWS_PER_MESSAGE, 5),
  // Sliding-window ceilings.
  maxPerUserPerHour: number(process.env.MAX_REVIEWS_PER_USER_PER_HOUR, 12),
  maxPerHour: number(process.env.MAX_REVIEWS_PER_HOUR, 60),
};

export function createLimiter(options = {}) {
  const { maxPerUserPerHour, maxPerHour } = { ...DEFAULTS, ...options };
  const windowMs = options.windowMs ?? HOUR_MS;
  const now = options.now ?? (() => Date.now());

  const perUser = new Map();
  const overall = [];

  const sweep = (stamps, cutoff) => {
    while (stamps.length && stamps[0] <= cutoff) stamps.shift();
  };

  return {
    /**
     * Claim one review for this user. Returns `{ ok: false, reason }` when a
     * ceiling is hit; nothing is consumed in that case.
     */
    tryConsume(user = "unknown") {
      const at = now();
      const cutoff = at - windowMs;

      sweep(overall, cutoff);
      if (overall.length >= maxPerHour) return { ok: false, reason: "hourly total" };

      const mine = perUser.get(user) ?? [];
      sweep(mine, cutoff);
      if (mine.length >= maxPerUserPerHour) return { ok: false, reason: `hourly limit for ${user}` };

      overall.push(at);
      mine.push(at);
      perUser.set(user, mine);

      // Keep the per-user map from growing without bound in a busy workspace.
      if (perUser.size > 500) {
        for (const [key, stamps] of perUser) {
          sweep(stamps, cutoff);
          if (stamps.length === 0) perUser.delete(key);
        }
      }

      return { ok: true };
    },

    /** For logging/tests: how many reviews are in the current window. */
    stats() {
      sweep(overall, now() - windowMs);
      return { inWindow: overall.length, users: perUser.size };
    },
  };
}
