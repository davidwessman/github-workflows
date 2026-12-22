#!/usr/bin/env node
// Compares the AI review's advisory human-review decisions with what
// happened to each pull request, so a team can see whether the rules fit
// before letting low-risk PRs skip human review.
//
//   GITHUB_TOKEN=... node ai-review/audit.js --repo owner/name [--limit 50]
//
// For each merged pull request with an AI review, it reads the decision the
// review recorded in its comment, then looks for signs that a person found
// something: a human review that requested changes, review comments from
// people, commits pushed after the AI review, or a later revert or fix that
// names the pull request.

"use strict";

const { parseDecision } = require("./review.js");

const API = process.env.GITHUB_API_URL || "https://api.github.com";

function parseArgs(argv) {
  const options = { limit: 50 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--repo") options.repo = argv[++i];
    else if (argv[i] === "--limit") options.limit = Number(argv[++i]);
    else if (argv[i] === "--json") options.json = true;
    else if (argv[i] === "--help" || argv[i] === "-h") options.help = true;
  }
  return options;
}

function client(token, fetchImpl = fetch) {
  return async function get(path) {
    const response = await fetchImpl(`${API}/${path}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}: ${(await response.text()).slice(0, 200)}`);
    return response.json();
  };
}

async function all(get, path, max = 1000) {
  const items = [];
  for (let page = 1; items.length < max; page++) {
    const batch = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items.slice(0, max);
}

const isBot = (user) => !user || user.type === "Bot";

// What happened to one pull request after the AI review, from plain facts.
function outcome({ pull, decision, reviews, reviewComments, commits, laterCommits }) {
  const signals = [];
  const changesRequested = reviews.filter((review) => !isBot(review.user) && review.state === "CHANGES_REQUESTED");
  if (changesRequested.length > 0) signals.push("a person requested changes");
  const humanComments = reviewComments.filter((comment) => !isBot(comment.user));
  if (humanComments.length > 0) signals.push(`${humanComments.length} review comment${humanComments.length === 1 ? "" : "s"} from people`);
  const reviewed = commits.findIndex((commit) => commit.sha === decision.sha);
  const after = reviewed >= 0 ? commits.length - reviewed - 1 : 0;
  if (after > 0) signals.push(`${after} commit${after === 1 ? "" : "s"} after the AI review`);
  const title = pull.title.replace(/"/g, "");
  const followUp = laterCommits.find((commit) => {
    const message = commit.commit.message;
    return message.includes(`Revert "${title}`) || (new RegExp(`#${pull.number}\\b`).test(message) && /\b(fix|revert|hotfix)/i.test(message));
  });
  if (followUp) signals.push(`later fixed or reverted in ${followUp.sha.slice(0, 7)}`);

  const humanApproved = reviews.some((review) => !isBot(review.user) && review.state === "APPROVED");
  let verdict;
  if (decision.human_review) verdict = signals.length > 0 ? "needed, and people found something" : "needed, nothing found";
  else verdict = signals.length > 0 ? "MISSED: skipped, but people found something" : "skip was right";
  return { number: pull.number, title: pull.title, human_review: decision.human_review, tier: decision.tier, verdict, signals, human_approved: humanApproved, cost_usd: decision.cost_usd };
}

async function audit({ repo, limit, get }) {
  const pulls = (await all(get, `repos/${repo}/pulls?state=closed&sort=updated&direction=desc`, limit)).filter((pull) => pull.merged_at);
  const rows = [];
  for (const pull of pulls) {
    const comments = await all(get, `repos/${repo}/issues/${pull.number}/comments`);
    const record = comments.filter((comment) => isBot(comment.user)).map((comment) => parseDecision(comment.body)).find(Boolean);
    if (!record) continue;
    const [reviews, reviewComments, commits, laterCommits] = await Promise.all([
      all(get, `repos/${repo}/pulls/${pull.number}/reviews`),
      all(get, `repos/${repo}/pulls/${pull.number}/comments`),
      all(get, `repos/${repo}/pulls/${pull.number}/commits`, 250),
      all(get, `repos/${repo}/commits?sha=${pull.base.ref}&since=${pull.merged_at}`, 200),
    ]);
    rows.push(outcome({ pull, decision: record, reviews, reviewComments, commits, laterCommits }));
  }
  return rows;
}

function report(rows) {
  const count = (test) => rows.filter(test).length;
  const lines = [
    `| PR | AI decision | Tier | Outcome | Signals |`,
    `| --- | --- | --- | --- | --- |`,
    ...rows.map((row) => `| #${row.number} ${row.title.replace(/\|/g, "\\|")} | ${row.human_review ? "human" : "skip"} | ${row.tier} | ${row.verdict} | ${row.signals.join("; ") || "none"} |`),
    "",
    `${rows.length} reviewed PRs: ${count((row) => !row.human_review)} would have skipped human review, ` +
      `${count((row) => row.verdict.startsWith("MISSED"))} of those had something found later; ` +
      `${count((row) => row.human_review)} needed a person, ${count((row) => row.verdict === "needed, and people found something")} of those had findings.`,
  ];
  return lines.join("\n");
}

async function main(argv) {
  const options = parseArgs(argv);
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (options.help || !options.repo || !token) {
    console.log("Usage: GITHUB_TOKEN=... node ai-review/audit.js --repo owner/name [--limit 50] [--json]");
    return options.help ? 0 : 2;
  }
  const rows = await audit({ repo: options.repo, limit: options.limit, get: client(token) });
  console.log(options.json ? JSON.stringify(rows, null, 2) : report(rows));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error.message);
      process.exit(2);
    },
  );
}

module.exports = { audit, outcome, report, parseArgs };
