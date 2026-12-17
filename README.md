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
