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
  assert.equal(results.length, 5);
  assert.deepEqual(report.countResults(results), { tests: 5, passed: 1, failure: 2, error: 1, skipped: 1, time: results.reduce((sum, r) => sum + r.time, 0) });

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

test("later results for the same test win", () => {
  const first = { file: "a", className: "A", name: "x", status: "failure", time: 1 };
  const retry = { ...first, status: "passed" };
  assert.deepEqual(report.mergeResults([first, retry]), [retry]);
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

  assert.equal(counts.failure + counts.error, 3);
  assert.ok(body.startsWith("<!-- ci-results-comment: CI results -->\n\n## CI results"));
  assert.match(body, /### ❌ 3 of 5 tests failed/);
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

test("titles get their own marker", () => {
  assert.notEqual(report.markerFor("CI results"), report.markerFor("System tests"));
  assert.equal(report.markerFor("a -- b"), "<!-- ci-results-comment: a - b -->");
});
