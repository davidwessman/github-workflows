const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const report = require("../report.js");

const fixture = (name) => fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");
const context = { repo: "davidwessman/skidor", sha: "0123456789abcdef", runUrl: "https://github.com/davidwessman/skidor/actions/runs/1" };

function tempRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ci-results-"));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  return root;
}

test("parses minitest results", () => {
  const results = report.parseJUnit(fixture("minitest.xml"));
  assert.equal(results.length, 6);
  assert.deepEqual(report.countResults(results), { tests: 6, passed: 1, failure: 2, error: 2, skipped: 1, time: results.reduce((sum, r) => sum + r.time, 0) });

  const special = results.find((result) => result.name === "test_fails_with_special_chars");
  assert.equal(special.file, "test/models/sample_test.rb");
  assert.equal(special.line, 8);
  assert.match(special.details, /"a < b & \\"c\\" `x`"/);

  const screenshot = results.find((result) => result.name === "test_screenshot");
  assert.deepEqual(screenshot.attachments, ["tmp/screenshots/failures_test_screenshot.png"]);
});

test("parses self-closing test cases, CDATA and nested suites", () => {
  const results = report.parseJUnit(fixture("junit-generic.xml"));
  assert.deepEqual(results.map((result) => result.status), ["passed", "failure", "skipped"]);
  assert.match(results[1].details, /<with> & stuff/);
  assert.equal(results[1].message, "expected 'a' to equal 'b'");
});

test("keeps '>' inside attribute values", () => {
  const [result] = report.parseJUnit('<testcase name="a > b" time="1"><failure message="1 &gt; 2 > 3"/></testcase>');
  assert.equal(result.name, "a > b");
  assert.equal(result.message, "1 > 2 > 3");
});

test("splits the message from the backtrace", () => {
  const { message, backtrace } = report.splitFailure({
    message: "Expected to see Biathlon",
    details: "Expected to see Biathlon\ntest/system/events_test.rb:15:in 'EventsTest#test_x'\napp/models/event.rb:3",
  });
  assert.equal(message, "Expected to see Biathlon");
  assert.deepEqual(backtrace, ["test/system/events_test.rb:15:in 'EventsTest#test_x'", "app/models/event.rb:3"]);
});

test("groups tests by kind", () => {
  assert.equal(report.kindFor("test/models/event_test.rb"), "models");
  assert.equal(report.kindFor("test/system/events_test.rb"), "system");
  assert.equal(report.kindFor("app/frontend/calendar.test.ts"), "frontend");
  assert.equal(report.kindFor(null), "other");
});

test("later results for the same test in one artifact win", () => {
  const first = { artifact: "junit", file: "a", className: "A", name: "x", status: "failure", time: 1 };
  const retry = { ...first, status: "passed" };
  assert.deepEqual(report.mergeResults([first, retry]), [retry]);
});

test("a failing matrix leg is not hidden by a passing one", () => {
  const xml = (status) =>
    `<testsuite><testcase name="test_x" file="test/models/x_test.rb" line="3">${status === "fail" ? '<failure message="no"/>' : ""}</testcase></testsuite>`;
  const root = tempRoot({ "junit/junit-ruby-3.3/a.xml": xml("fail"), "junit/junit-ruby-3.4/a.xml": xml("pass") });
  const { counts, body } = report.buildReport({ root, title: "CI results", context });
  assert.equal(counts.failure, 1);
  assert.match(body, /### ❌ 1 of 2 tests failed/);
});

test("matches Rails failure screenshots by exact name", () => {
  const root = tempRoot({
    "junit/j/a.xml": `<testsuite><testcase name="test_user can't log in" file="test/system/a_test.rb" line="3"><failure message="no"/></testcase><testcase name="test_index" file="test/system/a_test.rb" line="9"><failure message="no"/></testcase></testsuite>`,
    "screenshots/shots/failures_test_user-can-t-log-in.png": "PNG",
    "screenshots/shots/failures_test_index_page.png": "PNG",
  });
  const { body } = report.buildReport({ root, title: "CI results", context, artifactUrls: { shots: "https://x/1" } });
  assert.match(body, /\[failures_test_user-can-t-log-in.png\]/);
  assert.doesNotMatch(body, /failures_test_index_page/);
});

test("links a screenshot from a single artifact extracted straight into the folder", () => {
  const root = tempRoot({
    "junit/j/a.xml": `<testsuite><testcase name="test_x" file="test/system/a_test.rb" line="3"><failure message="no"/></testcase></testsuite>`,
    "screenshots/failures_test_x.png": "PNG",
  });
  const { body } = report.buildReport({ root, title: "CI results", context, artifactUrls: { screenshots: "https://x/9" }, screenshotsArtifact: "screenshots" });
  assert.match(body, /\[failures_test_x.png\]\(https:\/\/x\/9\)/);
});

test("formats durations", () => {
  assert.equal(report.formatDuration(0.25), "250 ms");
  assert.equal(report.formatDuration(3.456), "3.46 s");
  assert.equal(report.formatDuration(119.6), "2 min 0 s");
});

test("keeps host:port lines in the message", () => {
  const { message, backtrace } = report.splitFailure({ message: "", details: "Expected localhost:3000\nid:42\ntest/a_test.rb:3" });
  assert.equal(message, "Expected localhost:3000\nid:42");
  assert.deepEqual(backtrace, ["test/a_test.rb:3"]);
});

test("builds a comment with failures, links, screenshots and statistics", () => {
  const root = tempRoot({
    "junit/junit-results/a.xml": fixture("minitest.xml"),
    "screenshots/screenshots/failures_test_screenshot.png": "PNG",
    "brakeman/brakeman-results/brakeman.json": JSON.stringify({ warnings: [], errors: [] }),
  });
  const { body, counts } = report.buildReport({
    root,
    title: "CI results",
    context,
    artifactUrls: { screenshots: "https://github.com/davidwessman/skidor/actions/runs/1/artifacts/9" },
  });

  assert.equal(counts.failure + counts.error, 4);
  assert.ok(body.startsWith("<!-- ci-results-comment: CI results -->\n\n## CI results"));
  assert.match(body, /### ❌ 4 of 6 tests failed/);
  assert.match(body, /Commit \[0123456\]\(https:\/\/github.com\/davidwessman\/skidor\/commit\/0123456789abcdef\)/);
  assert.match(body, /#### \[test\/models\/sample_test.rb\]\(https:\/\/github.com\/davidwessman\/skidor\/blob\/0123456789abcdef\/test\/models\/sample_test.rb\)/);
  assert.match(body, /❌ `test_screenshot` · \[line 13\]\(https:\/\/github.com\/davidwessman\/skidor\/blob\/0123456789abcdef\/test\/models\/sample_test.rb#L13\)/);
  assert.match(body, /💥 `test_errors`/);
  assert.match(body, /📸 Screenshot: \[failures_test_screenshot.png\]\(https:\/\/github.com\/davidwessman\/skidor\/actions\/runs\/1\/artifacts\/9\)/);
  assert.match(body, /<summary>Statistics<\/summary>/);
  assert.match(body, /### ✅ Brakeman/);
  fs.writeFileSync(path.join(os.tmpdir(), "ci-results-example.md"), body);
});

test("reports a passing run", () => {
  const root = tempRoot({ "junit/x/a.xml": '<testsuite><testcase name="a" file="test/models/a_test.rb" time="0.5"/></testsuite>' });
  const { body } = report.buildReport({ root, title: "CI results", context });
  assert.match(body, /### ✅ All 1 tests passed/);
  assert.doesNotMatch(body, /####/);
});

test("returns nothing without reports", () => {
  assert.equal(report.buildReport({ root: tempRoot({}), title: "CI results", context }), null);
});

test("keeps the comment under GitHub's size limit", () => {
  const cases = Array.from({ length: 400 }, (_, index) =>
    `<testcase name="test_${index}" file="test/models/m${index}_test.rb" line="1"><failure message="x">${"long message ".repeat(30)}</failure></testcase>`,
  ).join("");
  const root = tempRoot({ "junit/x/a.xml": `<testsuite>${cases}</testsuite>` });
  const { body } = report.buildReport({ root, title: "CI results", context });
  assert.ok(body.length <= 60000, `body is ${body.length} chars`);
  assert.match(body, /failures in \d+ more files are left out/);
  assert.match(body, /<summary>Statistics<\/summary>/);
});

test("shortens failures before dropping them when they are all in one file", () => {
  const cases = Array.from({ length: 60 }, (_, index) =>
    `<testcase name="test_${index}" file="test/system/s_test.rb" line="${index}"><failure message="x">${"line of a long message\n".repeat(40)}${"app/models/a.rb:1\n".repeat(15)}</failure></testcase>`,
  ).join("");
  const root = tempRoot({ "junit/x/a.xml": `<testsuite>${cases}</testsuite>` });
  const { body } = report.buildReport({ root, title: "CI results", context });
  assert.ok(body.length <= 60000, `body is ${body.length} chars`);
  assert.match(body, /backtraces are left out/);
  assert.match(body, /`test_59`/);
});

test("titles get their own marker", () => {
  assert.notEqual(report.markerFor("CI results"), report.markerFor("System tests"));
  assert.equal(report.markerFor("a -- b"), "<!-- ci-results-comment: a - b -->");
});

function fakeGitHub(comments, headSha = "0123456789abcdef") {
  const calls = [];
  const github = {
    paginate: async (method) => (method === "listArtifacts" ? [{ name: "screenshots", id: 9 }] : comments),
    rest: {
      actions: { listWorkflowRunArtifacts: "listArtifacts" },
      pulls: { get: async () => ({ data: { head: { sha: headSha } } }) },
      issues: {
        listComments: "listComments",
        updateComment: async (args) => calls.push(["update", args]),
        createComment: async (args) => {
          calls.push(["create", args]);
          return { data: { html_url: "u" } };
        },
      },
    },
  };
  const core = { warning() {}, info() {}, setOutput() {}, summary: { addRaw: () => ({ write: async () => {} }) } };
  const actionContext = {
    repo: { owner: "davidwessman", repo: "skidor" },
    runId: 1,
    serverUrl: "https://github.com",
    sha: "merge",
    payload: { pull_request: { number: 5, head: { sha: "0123456789abcdef" } } },
  };
  return { github, core, actionContext, calls };
}

test("run creates a comment, then updates it", async () => {
  const root = tempRoot({ "junit/x/a.xml": '<testsuite><testcase name="a"/></testsuite>' });
  const first = fakeGitHub([]);
  await report.run({ github: first.github, context: first.actionContext, core: first.core, root, title: "CI results", comment: true });
  assert.equal(first.calls[0][0], "create");
  assert.match(first.calls[0][1].body, /0123456/);

  const second = fakeGitHub([{ id: 3, body: "<!-- ci-results-comment -->\n# CI results" }]);
  await report.run({ github: second.github, context: second.actionContext, core: second.core, root, title: "CI results", comment: true });
  assert.equal(second.calls[0][0], "update");
  assert.equal(second.calls[0][1].comment_id, 3);
});

test("run marks an earlier comment stale when no results were found", async () => {
  const stale = fakeGitHub([{ id: 3, body: `${report.markerFor("CI results")}\n\n## CI results\n\n### ✅ All 1 tests passed` }]);
  await report.run({ github: stale.github, context: stale.actionContext, core: stale.core, root: tempRoot({}), title: "CI results", comment: true });
  assert.equal(stale.calls[0][0], "update");
  assert.match(stale.calls[0][1].body, /No test results were found/);

  const none = fakeGitHub([]);
  await report.run({ github: none.github, context: none.actionContext, core: none.core, root: tempRoot({}), title: "CI results", comment: true });
  assert.deepEqual(none.calls, []);
});

const newSha = "f".repeat(40);
const oldRoot = () => tempRoot({ "junit/x/a.xml": '<testsuite><testcase name="a"/></testsuite>' });

test("run leaves the comment alone when it already shows a newer commit", async () => {
  const body = `${report.markerFor("CI results")}\n\n## CI results\n\nCommit [fffffff](https://github.com/davidwessman/skidor/commit/${newSha})`;
  const old = fakeGitHub([{ id: 3, body }], newSha);
  await report.run({ github: old.github, context: old.actionContext, core: old.core, root: oldRoot(), title: "CI results", comment: true });
  assert.deepEqual(old.calls, []);
});

test("run updates with a note when the newer commit has no results yet", async () => {
  const body = `${report.markerFor("CI results")}\n\n## CI results\n\nCommit [aaaaaaa](https://github.com/davidwessman/skidor/commit/${"a".repeat(40)})`;
  const old = fakeGitHub([{ id: 3, body }], newSha);
  await report.run({ github: old.github, context: old.actionContext, core: old.core, root: oldRoot(), title: "CI results", comment: true });
  assert.equal(old.calls[0][0], "update");
  assert.match(old.calls[0][1].body, /^<!--[^\n]*-->\n\n## CI results\n\n> \[!NOTE\]\n> These results are for 0123456\. The pull request has moved on to fffffff/);
});

test("run still comments when the pull request lookup fails", async () => {
  const failing = fakeGitHub([]);
  failing.github.rest.pulls.get = async () => {
    throw new Error("Resource not accessible");
  };
  await report.run({ github: failing.github, context: failing.actionContext, core: failing.core, root: oldRoot(), title: "CI results", comment: true });
  assert.equal(failing.calls[0][0], "create");
});

test("resolves a glob to the one artifact it matches", () => {
  const urls = { "screenshots-3.4": "u1", "junit-3.4": "u2" };
  assert.equal(report.resolveArtifactName("screenshots-*", urls), "screenshots-3.4");
  assert.equal(report.resolveArtifactName("*-3.4", urls), "*-3.4");
  assert.equal(report.resolveArtifactName("screenshots", urls), "screenshots");
});
