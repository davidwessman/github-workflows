# github-workflows
My custom reusable GitHub Actions workflows.

## Workflows

### `update-tool-versions.yml`

Fetches the latest stable Ruby and Node.js LTS versions from
[endoflife.date](https://endoflife.date) and updates all version files it finds,
then opens a pull request with the changes.

Supported files:
- **`.tool-versions`** (asdf/mise) — `ruby x.y.z` / `nodejs x.y.z` / `node x.y.z`
- **`mise.toml`** — `ruby = "x.y.z"` / `node = "x.y.z"` under `[tools]`
- **`Dockerfile*`** (all, recursive) — `FROM ruby:x.y.z` / `FROM node:x.y.z` (variant suffixes like `-alpine` are preserved) and `ARG RUBY_VERSION=x.y.z` / `ARG NODE_VERSION=x.y.z`, as in the Rails Dockerfile template

A version is only ever moved forward: a pinned preview or release candidate (e.g. `ruby 4.1.0-preview2`, `ruby 4.1.0.preview2` in `Gemfile.lock`) is left alone, and so is a version newer than the one endoflife.date reports.

**Usage** — add this to `.github/workflows/update-tool-versions.yml` in each consuming repo:

```yaml
name: Update tool versions

on:
  schedule:
    - cron: "0 6 * * 1" # Every Monday at 06:00 UTC
  workflow_dispatch:

jobs:
  update:
    uses: davidwessman/github-workflows/.github/workflows/update-tool-versions.yml@main
    permissions:
      contents: write
      pull-requests: write
```

**Inputs** (all optional):

| Input        | Type    | Default | Description                          |
| ------------ | ------- | ------- | ------------------------------------ |
| `ruby`       | boolean | `true`  | Update Ruby to latest stable         |
| `nodejs`     | boolean | `true`  | Update Node.js to latest LTS         |
| `dockerfile` | boolean | `true`  | Update `FROM ruby:x.y.z` / `FROM node:x.y.z` and `ARG RUBY_VERSION=` / `ARG NODE_VERSION=` in all `Dockerfile*` files |

The workflow supports both `nodejs` and `node` as tool names in `.tool-versions`.
Dockerfile image tags with variant suffixes (e.g. `-alpine`, `-slim`) are preserved;
only full `x.y.z` tags are updated.

### `ai-review.yml`

Reviews each pull request with AI models the repository picks per step, then
lets plain code, not a model, set the verdict. It is built after
[Fin's review agent](https://ideas.fin.ai/p/from-ai-code-review-to-pr-approval):
gather everything first, run read-only review steps in parallel, decide in
code, keep the result as JSON.

What it does on each push to a pull request:

1. Gathers the diff (lock files left out), the PR title and description, the
   repository's instruction files (`AGENTS.md`, `CLAUDE.md`), the area rules
   for the touched paths, and each touched file's commits from the last 12
   months, counting fixes and reverts.
2. Sets a risk level in plain code, shown in the comment as a label:
   Routine (only docs), Low risk (small), Medium risk (over `max_lines`, a file
   with many past fixes, or code without tests) or High risk (a path in
   `high_risk`). A model can raise it, never lower it.
3. Runs the review steps in parallel, each on its own harness and model. A
   step with `passes` runs again on the first review to find what the first
   pass missed.
4. Blocks on findings at a `block_on` severity with at least `min_confidence`,
   and creates or updates one comment with the verdict, tier, findings and
   cost per step. Findings on changed lines also get an inline comment, once.
   The full result is kept as an `ai-review-<pr>-<attempt>` artifact.
   The job summary shows each step's cost and tokens, so every run's spend
   stays with its logs.

It never approves a pull request.

**Safety.** The policy, prompts, area rules and instruction files are read
from the pull request's base commit, so a PR cannot loosen its own review,
and a PR that changes any of them needs a human review (tier 2 or higher).
The models run in a step that never gets the GitHub token, can only read
files (Claude Code gets `Read`, `Grep` and `Glob`; Codex runs in its read-only
sandbox), and get no other vendor's key. Chat harnesses get the changed
files in their prompt, regular files only, so a symlink in a PR cannot pull
in a file from outside the repository. Any secret value from the
environment that turns up in a model's answer is replaced before the result
is saved or posted.
Claude Code runs with `--restricted`, so it loads no settings or hooks from
the PR's `.claude/` folder and its file tools stay inside the checkout. Model
text can't mention people or add raw HTML to a comment, and only the bot's
own comments count as earlier reviews.

The review runs on `pull_request`, never `pull_request_target`, so PRs from
forks get no secrets and are skipped. A same-repository PR still runs the
calling workflow from its own branch: protect `.github/` with CODEOWNERS and
a required review if people who can push should not be able to change it,
and pin this workflow to a commit SHA rather than `@main` in repositories you
don't own.

**Models.** Each step names a `harness` and a `model`, so a team can review
with a model family it does not write code with. Harnesses:

- `claude`: Claude Code, with `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`.
  For Bedrock, Vertex or Foundry, use the composite action
  (`davidwessman/github-workflows/ai-review@main`) in your own job after
  signing in to the cloud, with `CLAUDE_CODE_USE_BEDROCK=1` (or `_VERTEX`,
  `_FOUNDRY`) set.
- `codex`: OpenAI's Codex CLI, with `OPENAI_API_KEY`. Leave `model` out to use
  Codex's default.
- `mistral`: Mistral's own API, hosted in the EU, with `MISTRAL_API_KEY`. The
  model defaults to `mistral-large-4-0`. It calls the chat API directly rather
  than running an agent, so it cannot open files: its prompt carries the
  changed files in full (up to about 150,000 characters) next to the diff.
- `chat`: any OpenAI-compatible chat API, set with `base_url` and
  `api_key_env` (the name of the environment variable that holds the key),
  for example a model hosted in your own cloud. Works like `mistral`. Through
  the reusable workflow, pass the key as the `CHAT_API_KEY` secret and set
  `"api_key_env": "CHAT_API_KEY"`.
- `command`: any CLI that reads the prompt on stdin and prints JSON, such as
  OpenCode or a gateway client: `"command": ["opencode", "run", "--model", "provider/model"]`.

A step whose harness has no credentials tries its `fallback` list, and is
skipped if none has any. Pull requests from forks and Dependabot get no
secrets, so their steps are skipped.

**Usage** — add `.github/workflows/ai-review.yml` to the repository:

```yaml
name: AI review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

jobs:
  review:
    uses: davidwessman/github-workflows/.github/workflows/ai-review.yml@main
    permissions:
      contents: read
      pull-requests: write
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      MISTRAL_API_KEY: ${{ secrets.MISTRAL_API_KEY }}
```

**Inputs** (all optional):

| Input              | Type    | Default                  | Description |
| ------------------ | ------- | ------------------------ | ----------- |
| `policy`           | string  | `.github/ai-review.json` | Path to the review policy |
| `fail_on_blocking` | boolean | `false`                  | Fail the check when a finding blocks |
| `timeout_minutes`  | number  | `30`                     | Job timeout. Each step gets `step_timeout_minutes` (10) for all its passes |

Secrets: `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`,
`MISTRAL_API_KEY`, `CHAT_API_KEY`, all optional. Outputs: `verdict` (`passed`, `changes_requested` or `incomplete`)
and `tier`, the risk level as a number: 0 Routine, 1 Low, 2 Medium, 3 High.

**Policy.** `.github/ai-review.json` in the calling repository; every key is
optional and replaces the default in `ai-review/review.js`:

```json
{
  "max_lines": 150,
  "instructions": ["AGENTS.md", "CLAUDE.md"],
  "high_risk": [{ "paths": ["db/migrate/**"], "reason": "Database change" }],
  "rules": [{ "paths": ["app/models/**"], "file": ".github/review-rules/models.md" }],
  "hotspot_fixes": 3,
  "block_on": ["blocker"],
  "min_confidence": 0.7,
  "steps": [
    { "name": "intent", "harness": "claude", "model": "claude-sonnet-5-5" },
    {
      "name": "correctness",
      "harness": "codex",
      "passes": 2,
      "fallback": [{ "harness": "claude", "model": "claude-opus-5-5" }]
    },
    { "name": "rules", "harness": "claude", "model": "claude-sonnet-5-5" }
  ]
}
```

The built-in steps are `intent` (is the why stated, does the diff stay in
scope), `correctness` (bugs) and `rules` (the repository's written rules);
their prompts are in `ai-review/prompts/`. A step uses a prompt file from the
repository instead with `"prompt": "path/in/repo.md"`, or another built-in
prompt with `"uses"`, for example a second bug hunt on another model:
`{ "name": "second-opinion", "uses": "correctness", "harness": "mistral" }`. A
step with any other name needs one of the two.
Steps can also set `max_budget_usd` (Claude only), and `max_severity` to cap
their findings, for example `"minor"` so a step never blocks. Findings from
different steps on the same file and line count as one, at the highest
severity.

**Cost.** Claude reports its own cost. For API harnesses, the review counts
tokens and prices them from a list price in `review.js` (`mistral-large-4-0`
for now). A step or fallback on another model sets its own price in USD per
million tokens, `"price": { "input": 0.7, "output": 2.1 }`; without one, the
comment shows tokens only. Codex reports neither.

**Understand this change.** The comment opens with what a reviewer needs to
understand the change before reading code. The work is split:

- The author writes the parts only they can: **Why**, **Decision** and
  **Unsure about**, in the PR description. Plain code checks they are there,
  scaled by risk with `author_sections`: none for Routine, Why for Low risk,
  all three for Medium and High risk. A section counts when it is a heading
  or a bold label with text after it. Text inside `<!-- -->` doesn't count, so
  a template's hints don't pass for an answer.
- The intent step drafts what changes in the system, where to start reading,
  the earlier decisions the change touches, and up to two questions when the
  why or the decision is unclear. Set `"explains": true` on another step to
  have it draft this instead.

A PR template with those headings helps authors. The skidor repository has
one in `.github/pull_request_template.md`. Missing sections don't block, and
are kept in the hidden decision record as `author_missing`.

**Dependency updates.** A PR that changes only dependency manifests
(`manifests` in the policy, such as `package.json` and `Gemfile`) and lock
files is a dependency update. It needs no test of its own, and the review
reads the lock files (Gemfile.lock and package-lock.json) to list the
versions that moved, direct ones first, both in the comment and for the
models, so they don't have to guess. A PR opened by a bot isn't asked for
Why, Decision or Unsure about, and gets no questions.

Dependabot's pull requests get only Dependabot secrets, not the repository's
Actions secrets. Add the model keys under Settings → Secrets and variables →
Dependabot too, or the comment says that no model could run.

**Human review (advisory).** Each review also decides whether a person
needs to look at the PR. Plain rules set it, and the models can only add to
it, never remove it. A person is needed when any of these is true:

- The risk is Medium or High. That covers risky paths, size, hotspots, changes
  to the review's own config, a model asking for a person, and code changed
  without any test changed (`tests` in the policy lists what counts as a test).
- A finding blocks.
- A step failed, so the review is incomplete.

The decision is shown in the comment, set as the `human_review` output, and
recorded in a hidden `ai-review-decision` line in the comment. Nothing
enforces it yet. To check it against what really happened, run the audit
over merged PRs:

```sh
GITHUB_TOKEN=$(gh auth token) npx -p github:davidwessman/github-workflows ai-review-audit --repo owner/name --limit 50
```

It lists each PR with the decision and what people found afterwards (changes
requested, review comments, commits after the AI review, a later revert or fix
naming the PR), and counts the PRs it would have skipped that needed a
person. Let low-risk PRs skip review only once that count stays at zero.

**On a laptop.** The same review runs before pushing, uncommitted and
untracked files included, with the `claude` and `codex` CLIs you are signed in
to. It prints the comment and exits with 1 when a finding blocks, so it also
works as a `pre-push` hook:

```sh
npx github:davidwessman/github-workflows --base origin/main
npx github:davidwessman/github-workflows --steps correctness --json
```

The tests use a stand-in model: `node --test ai-review/test/*.test.js`.

### `comment-ci-results.yml`

Reports test results on pull requests, as a replacement for Blinka. It downloads
CI artifacts from the same workflow run, writes them to the job summary, and
creates or updates one comment on the pull request. Every input is optional, so
use only the reports a repository has.

The comment shows:

- pass, fail, error and skip counts, with a link to the commit and the run
- each failure grouped by test file, linked to the file and line on the PR's
  head commit, with the failure message and a collapsed backtrace
- a link to the screenshot of each failed system test
- test time per test type (`test/models`, `test/system`, …) and the slowest tests
- Brakeman and i18n-tasks findings

Comments longer than GitHub allows drop failures from the end and say so. Pull
requests from forks and Dependabot get a read-only token, so for those the
results are only in the job summary. On pushes only the job summary is written.

**Usage.** Upload the reports in the test job, then call the workflow after it:

```yaml
jobs:
  test:
    # ...
    steps:
      - name: Run tests
        env:
          JUNIT_PATH: tmp/junit # wherever your test runner writes JUnit XML
        run: bin/rails test test:system

      - uses: actions/upload-artifact@v7.0.2
        if: ${{ !cancelled() }}
        with:
          name: junit-results
          path: tmp/junit
          if-no-files-found: ignore

      - uses: actions/upload-artifact@v7.0.2
        if: failure()
        with:
          name: screenshots
          path: tmp/screenshots
          if-no-files-found: ignore

  report:
    if: ${{ !cancelled() }}
    needs: [test]
    uses: davidwessman/github-workflows/.github/workflows/comment-ci-results.yml@main
    permissions:
      actions: read
      pull-requests: write
    with:
      junit_artifact: junit-results
      screenshots_artifact: screenshots
```

**Inputs** (all optional):

| Input                  | Description |
| ---------------------- | ----------- |
| `junit_artifact`       | Name or glob pattern (e.g. `junit-*` for a matrix) of artifacts with JUnit XML files |
| `screenshots_artifact` | Name or glob pattern of artifacts with failure screenshots (`.png`, `.jpg`, …) |
| `brakeman_artifact`    | Name or glob pattern of artifacts with `brakeman -f json` output |
| `i18n_tasks_artifact`  | Name or glob pattern of artifacts with i18n-tasks JSON output |
| `title`                | Comment heading, `CI results` by default. Calls with different titles get separate comments |

The JUnit parser reads the usual attributes (`classname`, `name`, `file`,
`line` or `lineno`, `time`) and `failure`, `error` and `skipped` elements. A
screenshot is matched to a failure by a `[[ATTACHMENT|path]]` line in the test
case's `system-out` (the GitLab convention), or else by the test name in the
file name. Rails's failure screenshots (`tmp/screenshots/failures_<test>.png`)
match either way.

Minitest 6 has no maintained JUnit reporter: `minitest-junit` needs Minitest 5.
skidor has a small one in `test/support/junit_reporter.rb` to copy.

The steps also exist as a composite action, `davidwessman/github-workflows/ci-results@main`,
for a job that should report without a separate reusable-workflow job. The
parser has tests: `node --test ci-results/test/*.test.js`.
