// Builds the "CI results" pull request comment from downloaded CI artifacts.
//
// Loaded by ci-results/action.yml through actions/github-script. Everything
// except `run` is a pure function so it can be tested with `node --test`.

const fs = require("fs");
const path = require("path");

const COMMENT_LIMIT = 60000; // GitHub rejects comment bodies over 65536 chars.
const BACKTRACE_LINES = 15;
const MAX_FINDINGS = 20;
const SLOWEST_TESTS = 10;
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp"];

// ---------------------------------------------------------------------------
// Files

function filesIn(directory) {
  if (!fs.existsSync(directory)) return [];

  return fs
    .readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? filesIn(file) : [file];
    })
    .sort();
}

// ---------------------------------------------------------------------------
// XML: a small, dependency-free parser that is enough for JUnit reports.

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "amp") return "&";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    try {
      return String.fromCodePoint(code);
    } catch {
      return match;
    }
  });
}

function parseAttributes(source) {
  const attributes = {};
  for (const match of source.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attributes[match[1]] = decodeEntities(match[2] ?? match[3] ?? "");
  }
  return attributes;
}

function parseXml(xml) {
  const root = { name: "#root", attributes: {}, children: [], text: "" };
  const stack = [root];
  const token =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  let last = 0;

  for (const match of xml.matchAll(token)) {
    const current = stack[stack.length - 1];
    current.text += decodeEntities(xml.slice(last, match.index));
    last = match.index + match[0].length;

    const [, cdata, closing, name, attributes, selfClosing] = match;
    if (cdata !== undefined) {
      current.text += cdata;
    } else if (!name) {
      continue; // comment, processing instruction or doctype
    } else if (closing) {
      const index = stack.map((node) => node.name).lastIndexOf(name);
      if (index > 0) stack.length = index;
    } else {
      const node = { name, attributes: parseAttributes(attributes), children: [], text: "" };
      current.children.push(node);
      if (!selfClosing) stack.push(node);
    }
  }

  return root;
}

function descendants(node, name) {
  return node.children.flatMap((child) => [
    ...(child.name === name ? [child] : []),
    ...descendants(child, name),
  ]);
}

// ---------------------------------------------------------------------------
// JUnit

function normalizePath(file) {
  if (!file) return null;
  return file.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/github\/workspace\//, "");
}

// Turns test/models/event_test.rb into "models", test/system/x_test.rb into "system".
function kindFor(file) {
  if (!file) return "other";
  const parts = file.split("/");
  const index = parts.findIndex((part) => part === "test" || part === "spec");
  if (index >= 0 && parts.length > index + 2) return parts[index + 1];
  return parts.length > 1 ? parts[parts.length - 2] : "other";
}

function attachmentsIn(text) {
  return [...(text || "").matchAll(/\[\[ATTACHMENT\|([^\]]+)\]\]/g)].map((match) => match[1].trim());
}

function parseJUnit(xml, source = "") {
  const document = parseXml(xml);
  return descendants(document, "testcase").map((testCase) => {
    const attributes = testCase.attributes;
    const problem = testCase.children.find((child) => child.name === "failure" || child.name === "error");
    const skipped = testCase.children.some((child) => child.name === "skipped");
    const output = testCase.children
      .filter((child) => child.name === "system-out" || child.name === "system-err")
      .map((child) => child.text)
      .join("\n");
    const line = parseInt(attributes.line ?? attributes.lineno, 10);

    return {
      name: attributes.name || "Unnamed test",
      className: attributes.classname || attributes.class || null,
      file: normalizePath(attributes.file),
      line: Number.isFinite(line) ? line : null,
      time: parseFloat(attributes.time) || 0,
      status: problem ? (problem.name === "error" ? "error" : "failure") : skipped ? "skipped" : "passed",
      message: problem ? (problem.attributes.message || "").trim() : null,
      details: problem ? problem.text.trim() : null,
      attachments: attachmentsIn(output),
      source,
    };
  });
}

// Later results for the same test in the same artifact (for example a retried
// run) win. Each artifact keeps its own results, so a matrix leg that fails
// is not hidden by another leg that passes.
function mergeResults(results) {
  const byKey = new Map();
  for (const result of results) {
    const key = [result.artifact, result.file, result.className, result.name].join("::");
    byKey.delete(key);
    byKey.set(key, result);
  }
  return [...byKey.values()];
}

function countResults(results) {
  const counts = { tests: results.length, passed: 0, failure: 0, error: 0, skipped: 0, time: 0 };
  for (const result of results) {
    counts[result.status] += 1;
    counts.time += result.time;
  }
  return counts;
}

function statistics(results) {
  const total = results.reduce((sum, result) => sum + result.time, 0);
  const byKind = new Map();
  for (const result of results) {
    const kind = kindFor(result.file);
    const row = byKind.get(kind) || { kind, count: 0, time: 0 };
    row.count += 1;
    row.time += result.time;
    byKind.set(kind, row);
  }
  return {
    total,
    rows: [...byKind.values()].sort((a, b) => b.time - a.time),
  };
}

// ---------------------------------------------------------------------------
// Markdown

function formatDuration(seconds) {
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  if (seconds < 60) return `${seconds.toFixed(2)} s`;
  const rounded = Math.round(seconds);
  return `${Math.floor(rounded / 60)} min ${rounded % 60} s`;
}

function inlineCode(text) {
  const clean = String(text).replace(/\s+/g, " ").trim();
  const longest = Math.max(0, ...(clean.match(/`+/g) || []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = clean.startsWith("`") || clean.endsWith("`") ? " " : "";
  return `${fence}${pad}${clean}${pad}${fence}`;
}

function tableCell(text) {
  return String(text).replace(/\|/g, "\\|");
}

function codeBlock(text) {
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

function details(summary, body) {
  return `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`;
}

function fileUrl(server, repo, sha, file, line) {
  if (!repo || !sha || !file) return null;
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return `${server || "https://github.com"}/${repo}/blob/${sha}/${encoded}${line ? `#L${line}` : ""}`;
}

// Separates the failure message from the backtrace minitest puts in the body.
function splitFailure(result) {
  const lines = (result.details || "").split("\n");
  const isFrame = (line) =>
    /^\s*(?:\[?(?:[\w.-]+\/)*[\w-]+(?:\.[\w-]+)+:\d+(?::in\b.*|\]?)?|at .+:\d+.*)\s*$/.test(line) &&
    !/^\s*(?:localhost|[\d.]+):\d+/.test(line);
  const backtrace = lines.filter(isFrame).map((line) => line.trim());
  const body = lines.filter((line) => !isFrame(line)).join("\n").trim();
  const message = result.message && body.includes(result.message) ? body : [result.message, body].filter(Boolean).join("\n\n");
  return { message: message.trim(), backtrace };
}

function screenshotFor(result, screenshots) {
  if (!screenshots.length) return null;
  for (const attachment of result.attachments) {
    const name = path.basename(attachment);
    const match = screenshots.find((screenshot) => screenshot.name === name);
    if (match) return match;
  }
  // Rails names failure screenshots failures_<test name with non-word runs as "-">.
  const railsName = `failures_${result.name.replace(/[^A-Za-z0-9_]+/g, "-")}`.slice(0, 225);
  const candidates = screenshots.filter((screenshot) => path.parse(screenshot.name).name === railsName);
  return candidates.find((screenshot) => screenshot.artifact === result.artifact) || candidates[0] || null;
}

function formatFailure(result, { repo, sha, screenshots, server }, compact = false) {
  const url = fileUrl(server, repo, sha, result.file, result.line);
  const where = result.line ? `line ${result.line}` : result.file || result.className;
  const label = result.status === "error" ? "💥" : "❌";
  const parts = [`${label} ${inlineCode(result.name)}${where ? ` · ${url ? `[${where}](${url})` : where}` : ""}`];

  const { message, backtrace } = splitFailure(result);
  const messageLines = message.split("\n");
  const shownLines = compact ? 5 : 40;
  if (message) {
    const shown = messageLines.slice(0, shownLines);
    if (messageLines.length > shown.length) shown.push(`… ${messageLines.length - shown.length} more lines`);
    parts.push(codeBlock(shown.join("\n")));
  }

  const screenshot = screenshotFor(result, screenshots);
  if (screenshot) {
    parts.push(
      screenshot.url
        ? `📸 Screenshot: [${screenshot.name}](${screenshot.url}) (in the ${inlineCode(screenshot.artifact)} artifact)`
        : `📸 Screenshot: ${inlineCode(screenshot.name)}`,
    );
  }

  if (backtrace.length && !compact) {
    const shown = backtrace.slice(0, BACKTRACE_LINES);
    if (backtrace.length > shown.length) shown.push(`… ${backtrace.length - shown.length} more lines`);
    parts.push(details("Backtrace", codeBlock(shown.join("\n"))));
  }

  return parts.join("\n\n");
}

function testsSection(results, context) {
  const counts = countResults(results);
  const failed = counts.failure + counts.error;
  const heading = failed
    ? `### ❌ ${failed} of ${counts.tests} tests failed`
    : `### ✅ All ${counts.passed} tests passed`;

  const summary = [
    `**${counts.passed}** passed`,
    `**${counts.failure}** failed`,
    counts.error ? `**${counts.error}** errors` : null,
    counts.skipped ? `**${counts.skipped}** skipped` : null,
    `${formatDuration(counts.time)} test time`,
  ]
    .filter(Boolean)
    .join(" · ");

  const blocks = [heading, summary];

  const failures = results.filter((result) => result.status === "failure" || result.status === "error");
  const byFile = new Map();
  for (const result of failures) {
    const file = result.file || result.className || "Unknown file";
    byFile.set(file, [...(byFile.get(file) || []), result]);
  }

  const blocksFor = (compact) =>
    [...byFile.keys()].sort().map((file) => {
      const url = fileUrl(context.server, context.repo, context.sha, byFile.get(file)[0].file);
      const title = `#### ${url ? `[${file}](${url})` : file}`;
      return [title, ...byFile.get(file).map((result) => formatFailure(result, context, compact))].join("\n\n");
    });
  const failureBlocks = blocksFor(false);
  const compactFailureBlocks = blocksFor(true);

  const stats = statistics(results);
  const table = [
    "| Type | Tests | Time | Share |",
    "| --- | ---: | ---: | ---: |",
    ...stats.rows.map(
      (row) =>
        `| ${tableCell(row.kind)} | ${row.count} | ${formatDuration(row.time)} | ${stats.total ? Math.round((row.time / stats.total) * 100) : 0}% |`,
    ),
    `| **Total** | **${counts.tests}** | **${formatDuration(stats.total)}** | **100%** |`,
  ].join("\n");

  const slowest = [...results]
    .sort((a, b) => b.time - a.time)
    .slice(0, SLOWEST_TESTS)
    .map((result) => `| ${tableCell(inlineCode(result.name))} | ${tableCell(result.file || result.className || "")} | ${formatDuration(result.time)} |`);
  const slowTable = ["| Test | File | Time |", "| --- | --- | ---: |", ...slowest].join("\n");

  const footer = [
    details("Statistics", table),
    results.length ? details(`Slowest ${slowest.length} tests`, slowTable) : null,
  ].filter(Boolean);

  return { failed, blocks, failureBlocks, compactFailureBlocks, footer };
}

function brakemanSection(reports) {
  if (!reports.length) return null;
  const warnings = reports.flatMap((report) => report.warnings || []);
  const errors = reports.flatMap((report) => report.errors || []);
  const findings = [...errors, ...warnings].slice(0, MAX_FINDINGS).map((finding) => {
    const location = [finding.file, finding.line].filter(Boolean).join(":");
    return `- ${finding.warning_type || "Error"}${location ? ` (${location})` : ""}: ${finding.message || finding.error || finding.warning_code || "No details"}`;
  });
  if (warnings.length + errors.length > MAX_FINDINGS) findings.push(`- … and ${warnings.length + errors.length - MAX_FINDINGS} more`);

  const icon = warnings.length || errors.length ? "⚠️" : "✅";
  return [`### ${icon} Brakeman`, `**${warnings.length}** warnings · **${errors.length}** errors`, findings.join("\n")]
    .filter(Boolean)
    .join("\n\n");
}

function i18nSection(reports) {
  if (!reports.length) return null;
  const entries = reports.flatMap((report) => Object.entries(report).filter(([, value]) => Array.isArray(value)));
  const total = entries.reduce((count, [, value]) => count + value.length, 0);
  const findings = entries
    .flatMap(([type, value]) => value.map((item) => `- ${type}: ${typeof item === "string" ? item : JSON.stringify(item)}`))
    .slice(0, MAX_FINDINGS);
  if (total > MAX_FINDINGS) findings.push(`- … and ${total - MAX_FINDINGS} more`);

  return [`### ${total ? "⚠️" : "✅"} i18n-tasks`, `**${total}** findings`, findings.join("\n")].filter(Boolean).join("\n\n");
}

function markerFor(title) {
  return `<!-- ci-results-comment: ${title.replace(/--/g, "-")} -->`;
}

// Puts the sections together, dropping failures from the end when the body
// would get too long for a GitHub comment.
function buildBody({ title, tests, extras, context }) {
  const header = [markerFor(title), `## ${title}`];
  const meta = [];
  if (context.sha) {
    const short = context.sha.slice(0, 7);
    meta.push(context.repo ? `Commit [${short}](${context.server || "https://github.com"}/${context.repo}/commit/${context.sha})` : `Commit ${short}`);
  }
  if (context.runUrl) meta.push(`[Workflow run](${context.runUrl})`);
  if (meta.length) header.push(meta.join(" · "));

  const tail = [...(tests ? tests.footer : []), ...extras];
  const assemble = (failureBlocks, note) =>
    [...header, ...(tests ? tests.blocks : []), ...failureBlocks, ...(note ? [note] : []), ...tail].join("\n\n");

  let body = assemble(tests ? tests.failureBlocks : []);
  if (body.length <= COMMENT_LIMIT) return body;

  // Too long: leave out backtraces and shorten messages, then drop files from the end.
  const failureBlocks = tests ? [...tests.compactFailureBlocks] : [];
  body = assemble(
    failureBlocks,
    "> [!NOTE]\n> The comment got too long, so backtraces are left out and messages are shortened. See the workflow run for all of them.",
  );
  let dropped = 0;
  while (body.length > COMMENT_LIMIT && failureBlocks.length) {
    failureBlocks.pop();
    dropped += 1;
    body = assemble(
      failureBlocks,
      `> [!NOTE]\n> The comment got too long, so failures in ${dropped} more ${dropped === 1 ? "file are" : "files are"} left out. See the workflow run for all of them.`,
    );
  }
  if (body.length > COMMENT_LIMIT) {
    body = `${assemble([], "> [!NOTE]\n> The comment got too long, so failures are left out. See the workflow run for all of them.")}`;
    if (body.length > COMMENT_LIMIT) body = [...header, ...(tests ? tests.blocks : []), "The results are too long for a comment. See the workflow run."].join("\n\n");
  }
  return body;
}

function readJsonReports(directory, core) {
  return filesIn(directory)
    .filter((file) => file.endsWith(".json"))
    .flatMap((file) => {
      try {
        return [JSON.parse(fs.readFileSync(file, "utf8"))];
      } catch (error) {
        core?.warning(`${file} could not be parsed as JSON: ${error.message}`);
        return [];
      }
    });
}

// Turns an input that may be a glob ("screenshots-*") into the one artifact it
// matches in this run, so a single matched artifact can still be linked.
function resolveArtifactName(pattern, artifactUrls) {
  if (!pattern || artifactUrls[pattern] || !/[*?[]/.test(pattern)) return pattern;
  const regex = new RegExp(
    `^${pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
  );
  const matches = Object.keys(artifactUrls).filter((name) => regex.test(name));
  return matches.length === 1 ? matches[0] : pattern;
}

// Screenshots from several artifacts are downloaded to <root>/<artifact name>/...,
// so each file can link to the artifact it came from. A single matching
// artifact is extracted straight into <root>, so fall back to the input's name.
function collectScreenshots(root, artifactUrls, artifactName) {
  return filesIn(root)
    .filter((file) => IMAGE_EXTENSIONS.includes(path.extname(file).toLowerCase()))
    .map((file) => {
      const parts = path.relative(root, file).split(path.sep);
      const artifact = parts.length > 1 && artifactUrls[parts[0]] ? parts[0] : resolveArtifactName(artifactName, artifactUrls) || parts[0];
      return { name: path.basename(file), artifact, url: artifactUrls[artifact] || null };
    });
}

function buildReport({ root, title, context, artifactUrls = {}, screenshotsArtifact, core }) {
  const junitFiles = filesIn(path.join(root, "junit")).filter((file) => file.endsWith(".xml"));
  const results = mergeResults(
    junitFiles.flatMap((file) => {
      try {
        const artifact = path.relative(path.join(root, "junit"), file).split(path.sep)[0];
        return parseJUnit(fs.readFileSync(file, "utf8"), file).map((result) => ({ ...result, artifact }));
      } catch (error) {
        core?.warning(`${file} could not be parsed as JUnit XML: ${error.message}`);
        return [];
      }
    }),
  );
  const screenshots = collectScreenshots(path.join(root, "screenshots"), artifactUrls, screenshotsArtifact);

  const tests = junitFiles.length ? testsSection(results, { ...context, screenshots }) : null;
  const extras = [
    brakemanSection(readJsonReports(path.join(root, "brakeman"), core)),
    i18nSection(readJsonReports(path.join(root, "i18n-tasks"), core)),
  ].filter(Boolean);

  if (!tests && !extras.length) return null;

  return {
    body: buildBody({ title, tests, extras, context }),
    counts: tests ? countResults(results) : null,
  };
}

// ---------------------------------------------------------------------------
// Entry point for actions/github-script

async function artifactUrlsFor({ github, context, core }) {
  try {
    const { owner, repo } = context.repo;
    const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
      owner,
      repo,
      run_id: context.runId,
      per_page: 100,
    });
    return Object.fromEntries(
      artifacts.map((artifact) => [
        artifact.name,
        `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}/artifacts/${artifact.id}`,
      ]),
    );
  } catch (error) {
    core.warning(`Could not list the run's artifacts, so screenshots are not linked: ${error.message}`);
    return {};
  }
}

async function run({ github, context, core, root, title, comment, screenshotsArtifact }) {
  const pullRequest = context.payload.pull_request;
  const { owner, repo } = context.repo;
  const sha = pullRequest?.head?.sha || context.sha;
  const runUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;
  const artifactUrls = await artifactUrlsFor({ github, context, core });

  const report = buildReport({
    root,
    title,
    context: { server: context.serverUrl, repo: `${owner}/${repo}`, sha, runUrl },
    artifactUrls,
    screenshotsArtifact,
    core,
  });

  let body = report?.body;
  if (!report) {
    core.warning("No configured CI result artifacts were found.");
    body = [
      markerFor(title),
      `## ${title}`,
      `> [!WARNING]\n> No test results were found for commit ${sha.slice(0, 7)}. The tests may not have run: see the [workflow run](${runUrl}).`,
    ].join("\n\n");
  }

  if (report?.counts) {
    core.setOutput("tests", report.counts.tests);
    core.setOutput("passed", report.counts.passed);
    core.setOutput("failed", report.counts.failure + report.counts.error);
    core.setOutput("skipped", report.counts.skipped);
  }

  await core.summary.addRaw(body.replace(/^<!--.*-->\n\n/, "")).write();

  if (!comment || !pullRequest) return;

  const marker = markerFor(title);
  const legacyMarker = "<!-- ci-results-comment -->";
  // Look up the pull request's current head, so an older run that finishes
  // after a newer push does not overwrite the newer results. If the lookup
  // fails, comment anyway rather than drop the results.
  let headSha = sha;
  try {
    const { data: current } = await github.rest.pulls.get({ owner, repo, pull_number: pullRequest.number });
    headSha = current.head.sha;
  } catch (error) {
    core.warning(`Could not look up the pull request's head commit (${error.message}). Commenting anyway.`);
  }

  try {
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner,
      repo,
      issue_number: pullRequest.number,
      per_page: 100,
    });
    const existing =
      comments.find((item) => item.body?.startsWith(marker)) ||
      (title === "CI results" ? comments.find((item) => item.body?.startsWith(legacyMarker)) : null);

    if (headSha !== sha) {
      const shownSha = existing?.body?.match(/\/commit\/([0-9a-f]{40})\)/)?.[1];
      if (shownSha === headSha) {
        core.info(`Not commenting: the comment already shows results for ${headSha.slice(0, 7)}, newer than ${sha.slice(0, 7)}.`);
        return;
      }
      // The newer commit has no results yet (still running, skipped or cancelled),
      // so these are the newest results there are. Say they are for an older commit.
      const note = `> [!NOTE]\n> These results are for ${sha.slice(0, 7)}. The pull request has moved on to ${headSha.slice(0, 7)}, which has no results yet.`;
      body = body.replace(/^(<!--[^\n]*-->\n\n## [^\n]*\n\n)/, (heading) => `${heading}${note}\n\n`);
    }

    if (existing) {
      await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
      core.info(`Updated ${existing.html_url}`);
    } else if (!report) {
      // Nothing to replace, and an empty report on a new comment is just noise.
    } else {
      const { data } = await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: pullRequest.number,
        body,
      });
      core.info(`Created ${data.html_url}`);
    }
  } catch (error) {
    // Pull requests from forks and Dependabot get a read-only token.
    core.warning(`Could not comment on the pull request (${error.message}). The results are in the job summary.`);
  }
}

module.exports = {
  buildBody,
  buildReport,
  countResults,
  decodeEntities,
  formatDuration,
  kindFor,
  markerFor,
  mergeResults,
  parseJUnit,
  parseXml,
  run,
  resolveArtifactName,
  splitFailure,
};
