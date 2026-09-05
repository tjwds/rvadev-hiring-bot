# rvadev-hiring-bot

A Slackbot that reads job listings in the RVADev `#hiring-looking` channel and checks them
against the channel's [posting format](https://gist.github.com/gaelenkash/aff645736ed4c5831e8a3ef7dbaa42a2).

- A job listing with everything → the bot reacts with ⭐.
- A job listing that's missing something → the bot replies in a thread asking the poster to
  edit it, listing what's absent.
- Anything else (people looking for work, questions, discussion) → the bot does nothing.

When a post is edited the bot re-reviews it: the reply is updated as items get filled in, and
once the listing is complete the reply is deleted and replaced with the ⭐.

## Warn, then flag for removal

For posts made on or after `WARN_DELETE_SINCE` (default `2026-09-01`), the thread reply is a
warning: on top of listing what's missing, it asks the poster to update the post or it will be
removed. A timer sweeps every `WARN_DELETE_SWEEP_MINUTES` (default 60) — and once at startup —
and, `WARN_DELETE_GRACE_DAYS` (default 2) after the first warning, posts a removal notice on any
warned post that is still incomplete: a heads-up that it's going to be removed, inviting the
poster to repost with the guidelines filled out.

**The bot does not delete the post — a human admin does that manually.** The bot only removes
its own messages, exactly as before; deciding a member's post should come down stays with a
person. Both the warning and the removal notice are fixed strings written in `format.js` (the
same file that owns every other word the bot says); neither names a date, since the bot doesn't
control when the admin acts.

The removal clock starts at the first warning, so editing a post without actually fixing it
doesn't push it back. Fixing it (the review comes back complete, or the post stops being a job
posting) clears the warning through the normal edit path — the bot deletes its own warning and
removal notice — and the sweep leaves it alone. An edit the review path couldn't evaluate —
over the size cap, out of review budget, rate limited, or a failed review — is marked unreviewed
and also stays the sweep's hand, since that edit might be the fix and the bot can't tell; the
clock keeps running, so a later review that reconfirms the post is still incomplete flags it on
the original schedule. The notice is posted once and not repeated. Posts made before the cutoff
keep the old gentler reply and are never flagged, so turning this on doesn't retroactively sweep
the channel's history.

The sweep makes no Claude calls — it acts only on what the edit path already recorded — so it
adds no cost. It posts through the same `actions.postReply` as every other reply, so `DRY_RUN`
logs the removal notice instead of posting it.

## Setup

### 1. Create the Slack app

At <https://api.slack.com/apps> → **Create New App** → **From an app manifest**, pick the
workspace, and paste in [`manifest.json`](manifest.json). That sets the scopes, subscribes to
`message.channels`, and turns on Socket Mode:

| Scope | Why |
| --- | --- |
| `channels:history` | read messages in the channel |
| `chat:write` | post and edit the reply |
| `reactions:write` | add and remove the ⭐ |
| `channels:read` | look the channel up by name (droppable if you set `SLACK_CHANNEL_ID`) |

Then three things the manifest can't do for you:

1. **Install to Workspace** (Settings → Install App), and copy the bot token (`xoxb-...`) →
   `SLACK_BOT_TOKEN`.
2. **Generate an app-level token** (Settings → Basic Information → App-Level Tokens) with the
   `connections:write` scope → `SLACK_APP_TOKEN`. Socket Mode needs this, and app tokens are
   never part of a manifest.
3. **Invite the bot to the channel**: `/invite @Hiring Format Bot` in `#hiring-looking`.

If `#hiring-looking` is a private channel, swap the two `channels:*` scopes for `groups:history`
and `groups:read`, subscribe to `message.groups` instead, and change the `types` argument in
`resolveChannelId` (`index.js`) to `private_channel`.

### 2. Configure

```sh
cp .env.example .env
# fill in SLACK_BOT_TOKEN, SLACK_APP_TOKEN, ANTHROPIC_API_KEY
npm install
```

### 3. Try it without Slack

`npm run check` runs a single message through the reviewer and prints what the bot would do.
No Slack tokens needed — just `ANTHROPIC_API_KEY`.

```sh
npm run check -- samples/complete.txt     # → react with :star:
npm run check -- samples/incomplete.txt   # → prints the thread reply
npm run check -- samples/seeking.txt      # → ignore, not a job posting
pbpaste | npm run check                   # → check a real post you copied
```

### 4. Run it

```sh
npm start
```

`.env.example` ships with `DRY_RUN=true`, which logs every reaction and reply the bot would
have posted without touching the channel. Leave it on until the log looks right against real
traffic, then set `DRY_RUN=false`.

## How it decides

`review.js` sends the message text to Claude with the channel rules (`rules.md`, verbatim from
the gist) and gets back a fixed shape: whether the message is a job posting, and which required
items are missing, as codes from a closed list. `format.js` turns those codes into the wording
that actually appears in Slack — the model never writes the reply itself.

The items it checks for: company name, location, employment type, onsite/remote/hybrid, salary
range, company website, a description of the role, and a one-to-two-sentence summary of the
interview process. `INTERNS` and `VISA` are never flagged, since the rules only ask for those
keywords when they apply.

Two of the channel's rules are left to people rather than the bot, and the system prompt names
both as things not to flag:

- **No LinkedIn or job board links.** Checking it means telling someone to take something out
  rather than add something, which is a different kind of message than the one the bot posts.
- **Who may submit a posting** (current employees and internal recruiters). Whether a poster
  qualifies isn't something the message text reliably shows, and it isn't fixable by editing.
  A third-party recruiter's post is still reviewed against the format like anyone else's.

Two judgment calls worth knowing about, both in the system prompt in `review.js`:

- **"Competitive" is not a salary range.** Vague pay language (`DOE`, `market rate`,
  `negotiable`) counts as missing, since the rules ask for a good-faith range or wage on every
  posting.
- **The bot errs toward silence.** It's told to flag an item only when it's clearly absent,
  because publicly nagging someone over a fine post is worse than letting an incomplete one
  through. If any part of the review fails — API error, refusal, unparseable output — the bot
  stays quiet rather than guessing.

To change what it looks for, edit the item list in the system prompt in `review.js`, the code
list in `MISSING_CODES`, and the matching wording in `format.js`. To change the rules the model
reads, edit `rules.md`.

## Files

| | |
| --- | --- |
| `index.js` | Slack wiring: connection, channel lookup, and the Slack API calls |
| `handlers.js` | what to do about each message event, including edits and deletes |
| `review.js` | the Claude call — system prompt, schema, fail-open handling |
| `format.js` | every word the bot says in the channel |
| `limits.js` | rate limits and size caps — the bound on what abuse can cost |
| `store.js` | JSON file mapping a message to the reply/⭐ the bot left on it |
| `rules.md` | the channel rules, verbatim from the gist |
| `manifest.json` | Slack app manifest — scopes, `message.channels`, Socket Mode |
| `scripts/check-text.js` | CLI for reviewing one message without Slack |
| `test/handlers.test.js` | `npm test` — covers the event handling with a stubbed reviewer |

`npm test` uses the built-in Node test runner and stubs out both Claude and Slack, so it needs
no credentials and costs nothing to run.

## Notes

- The bot only looks at top-level messages in the one channel. Thread replies, bot messages,
  and its own posts are skipped.
- `state.json` tracks what the bot has done to each message so an edit updates the existing
  reply instead of adding another one. Deleting it costs at most a duplicate reply on the next
  edit of a post the bot has already answered.
- Model is `claude-sonnet-5` at `low` effort (`review.js`), which is plenty for this and keeps
  the per-message cost near nothing — about 0.8¢ a review, at ~2,000 input and ~100 output tokens.
- Secrets live in `.env`, which is gitignored, as are `state.json` and `node_modules/`. Nothing
  the bot needs is stored in the repo.

## Security

The source is public and the bot runs in a real workspace, so assume an attacker has read all
of this and can post, edit, and delete messages in the channel.

**Spending is the main exposure.** Every message *and every edit* is a paid API call, so an
unthrottled bot can be billed arbitrarily by anyone willing to edit a message in a loop. Four
ceilings bound it, all configurable in `.env` (`limits.js`):

| Limit | Default | Stops |
| --- | --- | --- |
| `MAX_MESSAGE_CHARS` | 10,000 | one huge post costing ~11k tokens of input |
| `MAX_REVIEWS_PER_MESSAGE` | 5 | edit-in-a-loop on a single post |
| `MAX_REVIEWS_PER_USER_PER_HOUR` | 12 | one person flooding the channel |
| `MAX_REVIEWS_PER_HOUR` | 60 | several accounts doing it together |

At the defaults the channel cannot cost more than 60 reviews an hour no matter what anyone
does. Tune them up if real traffic trips them — the symptom is a `Skipping … rate limited` line
in the log and a post that never gets reviewed.

**The bot can't be made to say anything.** Claude only returns codes from a fixed list; the
wording lives in `format.js` and unrecognized codes are dropped rather than printed. So the
worst a successful prompt injection achieves is a wrongly-awarded ⭐ or a suppressed reply on
the attacker's own post — not arbitrary text in the channel. The system prompt also tells the
model that message content is data rather than instructions, and a `</slack_message>` inside a
post is escaped so it can't break out of its own delimiters.

**Blast radius if the bot token leaks:** it can post, edit, react, and delete *its own* messages
in channels it has been invited to. `chat.delete` on a bot token cannot touch anyone else's
messages. Rotate it in Slack under **OAuth & Permissions**; the Anthropic key is rotated in the
Console. Neither is in the repo — see the `.gitignore`.

The warn-then-flag lifecycle (above) deliberately keeps that blast radius unchanged: the bot
warns, and then posts a removal notice, but it never deletes a member's post — a human admin
does that by hand. Removing a member's message would need an admin user token with `chat:write`,
which widens this blast radius to "any message in the channel"; keeping the deletion decision
with a person avoids granting the bot that reach at all.

**⭐ means well-formatted, not vetted.** The bot checks that a listing has the required fields;
it has no idea whether the company or the role is real. Worth saying out loud in-channel if the
star starts reading as an endorsement.

Two things deliberately *not* defended, because the cost outweighs the risk: a determined
attacker can still get the bot to ignore their post (post over the length limit, or exhaust
their own hourly budget), and the review is not reproducible — the same post can in principle
be judged differently twice. Both fail toward silence, which is the safe direction.

## License

MIT — see [LICENSE](LICENSE).

`rules.md` is the `#hiring-looking` posting guidelines, reproduced verbatim from the channel's
[gist](https://gist.github.com/gaelenkash/aff645736ed4c5831e8a3ef7dbaa42a2). It is included as
reference material for the bot to read, and is not covered by the license above.
