import "dotenv/config";
import { readFileSync } from "node:fs";

import { reviewPosting } from "../review.js";
import { formatMissingReply } from "../format.js";

/**
 * Run one message through the reviewer without touching Slack:
 *
 *   npm run check -- samples/incomplete.txt
 *   pbpaste | npm run check
 */
function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

const path = process.argv[2];
const text = path ? readFileSync(path, "utf8") : await readStdin();

if (!text.trim()) {
  console.error("No message text given. Pass a file path or pipe text on stdin.");
  process.exit(1);
}

const review = await reviewPosting(text);

if (!review) {
  console.error("Review failed — the bot would stay quiet.");
  process.exit(1);
}

console.log(`posting_type: ${review.posting_type}`);
console.log(`notes:        ${review.notes}`);
console.log(`missing:      ${review.missing.length ? review.missing.join(", ") : "(nothing)"}`);
console.log("");

if (review.posting_type !== "job_posting") {
  console.log("Action: ignore (not a job posting)");
} else if (review.missing.length === 0) {
  console.log("Action: react with :star:");
} else {
  console.log("Action: reply in thread with —\n");
  console.log(formatMissingReply(review.missing));
}
