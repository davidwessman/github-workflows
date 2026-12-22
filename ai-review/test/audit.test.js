"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const audit = require("../audit.js");
const review = require("../review.js");

const person = { login: "dave", type: "User" };
const bot = { login: "github-actions[bot]", type: "Bot" };

function decisionComment(humanReview, sha = "b") {
  const body = review.buildComment({
    change: { head: sha },
    verdict: "passed",
    tier: humanReview ? 2 : 1,
    reasons: [],
    findings: [],
    blocking: [],
    steps: [],
    human_review: humanReview,
    human_review_reasons: humanReview ? ["Tier 2: see the reasons above."] : [],
    cost_usd: 0.02,
  });
  return { user: bot, body };
}

test("classifies each merged PR by the recorded decision and what people found later", async () => {
  const data = {
    "repos/o/r/pulls?state=closed&sort=updated&direction=desc": [
      { number: 1, title: "Skip and fine", merged_at: "2026-12-01T00:00:00Z", base: { ref: "main" } },
      { number: 2, title: "Skip but fixed later", merged_at: "2026-12-02T00:00:00Z", base: { ref: "main" } },
      { number: 3, title: "Needed and found", merged_at: "2026-12-03T00:00:00Z", base: { ref: "main" } },
      { number: 4, title: "Closed unmerged", merged_at: null, base: { ref: "main" } },
      { number: 5, title: "No AI review", merged_at: "2026-12-04T00:00:00Z", base: { ref: "main" } },
    ],
    "repos/o/r/issues/1/comments": [decisionComment(false)],
    "repos/o/r/issues/2/comments": [{ user: person, body: "<!-- ai-review-decision {\"human_review\":true} -->" }, decisionComment(false)],
    "repos/o/r/issues/3/comments": [decisionComment(true)],
    "repos/o/r/issues/5/comments": [],
    "repos/o/r/pulls/3/reviews": [{ user: person, state: "CHANGES_REQUESTED" }],
    "repos/o/r/pulls/3/comments": [{ user: person }, { user: bot }],
    "repos/o/r/pulls/3/commits": [{ sha: "a" }, { sha: "b" }, { sha: "c" }],
    "repos/o/r/commits?sha=main&since=2026-12-02T00:00:00Z": [{ sha: "f".repeat(40), commit: { message: "Fix the season boundary from #2" } }],
  };
  const get = async (path) => data[path.replace(/[?&]per_page=100&page=\d+$/, "")] || [];
  const rows = await audit.audit({ repo: "o/r", limit: 50, get });

  assert.deepEqual(rows.map((row) => [row.number, row.human_review, row.verdict]), [
    [1, false, "skip was right"],
    [2, false, "MISSED: skipped, but people found something"],
    [3, true, "needed, and people found something"],
  ]);
  assert.deepEqual(rows[2].signals, ["a person requested changes", "1 review comment from people", "1 commit after the AI review"]);
  assert.match(rows[1].signals[0], /later fixed or reverted in fffffff/);
  assert.match(audit.report(rows), /3 reviewed PRs: 2 would have skipped human review, 1 of those had something found later/);
});
