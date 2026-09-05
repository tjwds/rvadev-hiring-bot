export const RULES_URL =
  "https://gist.github.com/gaelenkash/aff645736ed4c5831e8a3ef7dbaa42a2";

/**
 * How each missing-item code is worded in the channel. The model picks the
 * codes; this file owns every word the bot actually says out loud.
 */
const LABELS = {
  company_name: "The name of the company that's hiring",
  location: "The location of the job",
  employment_type:
    "The employment type — FULL TIME, PART TIME, PROJECT BASED, W-2, 1099, etc.",
  work_arrangement: "Whether the role is ONSITE, REMOTE, or hybrid",
  salary_range: "A salary range for the position",
  company_website: "A link to the company website",
  job_description: "A description of the role itself",
  interview_process: "A one- to two-sentence summary of your interview process",
};

/**
 * `Object.hasOwn` rather than a truthiness check: a bare lookup would answer
 * `constructor` and friends from the prototype chain, and an unrecognized code
 * must never reach the channel as text.
 */
export function labelFor(code) {
  return Object.hasOwn(LABELS, code) ? LABELS[code] : undefined;
}

/**
 * The thread reply the bot posts on an incomplete job listing.
 *
 * Returns null when nothing recognizable is left to ask for, so a garbled review
 * makes the bot say nothing rather than something strange. review.js already
 * filters the codes; this is the last gate before text reaches the channel, and
 * it does not depend on that one holding.
 *
 * When `deletionWarning` is set, the reply also asks the poster to update it or
 * the post will be removed — the warning half of the warn-then-remove lifecycle.
 * The wording is fixed here, never the model's, and names no date: the removal
 * is carried out by a human admin on the bot's prompting, so the bot doesn't
 * promise a clock it doesn't itself control.
 */
export function formatMissingReply(missing, { deletionWarning = false } = {}) {
  const bullets = (Array.isArray(missing) ? missing : [])
    .map(labelFor)
    .filter(Boolean)
    .map((label) => `• ${label}`);

  if (bullets.length === 0) return null;

  const lines = [
    `Hi! This is a robot we set up to make sure that job listings are posted in our requested format — see the rules <${RULES_URL}|here>.`,
    "",
    "When you get a chance, will you edit your message to include the following:",
    ...bullets,
  ];

  if (deletionWarning) {
    lines.push(
      "",
      "Just a reminder — please update your post with the above, or it will be removed.",
    );
  }

  return lines.join("\n");
}

/**
 * The follow-up the bot posts once a warned post's grace period has lapsed and
 * the post is still incomplete. The bot does not delete anything itself — that
 * is left to a human admin — so this reads as a heads-up and invites the poster
 * to try again. Fixed wording, owned here, never the model's.
 */
export function formatRemovalNotice() {
  return [
    "This post is still missing the requested details, so it's going to be removed.",
    "",
    `Please feel free to repost it with the job posting guidelines filled out — see the rules <${RULES_URL}|here>.`,
  ].join("\n");
}
