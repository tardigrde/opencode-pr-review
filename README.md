# OpenCode PR Review

[![test](https://github.com/tardigrde/opencode-pr-review/actions/workflows/test.yml/badge.svg)](https://github.com/tardigrde/opencode-pr-review/actions/workflows/test.yml)
[![license](https://img.shields.io/github/license/tardigrde/opencode-pr-review)](LICENSE)
[![release](https://img.shields.io/github/v/release/tardigrde/opencode-pr-review)](https://github.com/tardigrde/opencode-pr-review/releases)

Review a pull request with OpenCode Go and post one `COMMENT` review with inline
findings for blocking bugs and one summary comment for the rest. The review is
advisory. It does not approve, request changes, merge, label, or assign.

## What it does

- Checks out the PR head and collects the diff against the base.
- Runs a read-only OpenCode review agent in a sanitized copy of the repository.
- Validates each finding against the local diff and GitHub's PR patch.
- Posts one GitHub review whose summary carries the non-blocking notes, with
  inline threads only for blocking findings (up to 20).
- Skips fork PRs, drafts, bot PRs, and duplicate runs at the same head.

A finding blocks when it is high, proven and not marked `[old]`, or when it
makes an approval, token, secret or vault write more permissive. Blocking
findings stay inline threads; every other finding goes into the one summary
comment with its path and line, never into a review thread. Each comment has
a severity, a short title, the concrete problem, and a short fix. The action
does not post a walkthrough, file table, poem, or long summary.

## Quick start

```yaml
name: OpenCode review
on:
  pull_request:
    types: [opened, synchronize, ready_for_review, reopened]

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: opencode-pr-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    if: >
      github.event.pull_request.head.repo.full_name == github.repository &&
      github.event.pull_request.draft == false &&
      github.event.pull_request.user.type != 'Bot'
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38
        with:
          node-version: "24"
      - uses: tardigrde/opencode-pr-review@v1
        with:
          model: opencode-go/deepseek-v4.1-flash
          opencode-api-key: ${{ secrets.OPENCODE_API_KEY }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          max-findings: 20
          severity-threshold: medium
```

The built-in prompt works without extra files. Add `prompt` or `prompt-file`
only when you want custom focus. A missing `prompt-file` fails the job.

`@v1` is a convenience tag. Pin the action to a full release SHA for production
and supply-chain safety. Find the SHA on the release page:

```bash
git ls-remote https://github.com/tardigrde/opencode-pr-review refs/tags/v1.0.0
```

The action requires Node.js 24. The example runs `actions/setup-node` first.

## Required secrets and permissions

| Name               | Purpose                                                                   |
| ------------------ | ------------------------------------------------------------------------- |
| `OPENCODE_API_KEY` | OpenCode Go or Console API key, passed to the model process               |
| `GITHUB_TOKEN`     | Posts the review; the default token with `pull-requests: write` is enough |

The workflow needs:

```yaml
permissions:
  contents: read
  pull-requests: write
```

The action never gives `GITHUB_TOKEN` to the OpenCode process. It runs OpenCode
with a small environment allowlist and disables project config and plugins.

## Inputs

| Input                 | Default                           | Meaning                                            |
| --------------------- | --------------------------------- | -------------------------------------------------- |
| `model`               | `opencode-go/deepseek-v4.1-flash` | OpenCode model                                     |
| `opencode-api-key`    | required                          | Go or Console API key (not with `api-base-url`)    |
| `github-token`        | empty                             | Posting token; required unless `dry-run` is true   |
| `prompt`              | empty                             | Inline review instructions                         |
| `prompt-file`         | empty                             | Repo-relative path read from the base commit       |
| `max-findings`        | `20`                              | Integer `1..100`                                   |
| `severity-threshold`  | `medium`                          | `high`, `medium`, or `low`                         |
| `max-diff-bytes`      | `300000`                          | Maximum UTF-8 diff size. A larger diff is skipped  |
| `timeout-seconds`     | `1800`                            | OpenCode child timeout, from 60 to 3600            |
| `max-steps`           | none                              | Optional step limit for the model, from 1 to 1000  |
| `dry-run`             | `false`                           | Print the payload and do not post                  |
| `force`               | `false`                           | Post even when a review marker exists at this head |
| `opencode-version`    | `2.5.1`                           | Exact OpenCode CLI version                         |
| `reviewer-id`         | `default`                         | Reviewer name; markers and `force` work per id     |
| `focus`               | empty                             | Extra focus for this reviewer                      |
| `post`                | `review`                          | `review` posts; `none` writes only the JSON file   |
| `since-sha`           | empty                             | Review only the commits after this SHA             |
| `mode`                | `direct`                          | `direct` or `protected` (see Protected mode)       |
| `pr-number`           | empty                             | Protected: PR to review                            |
| `expected-head-sha`   | empty                             | Protected: head to review; default from the event  |
| `allowed-dispatchers` | empty                             | Protected: numeric ids that may review a fork      |
| `run-as-user`         | `agentrun`                        | Protected: unix user for the model                 |
| `allow-shell`         | `false`                           | Protected: let the model run commands              |
| `setup-command`       | empty                             | Protected: run as that user before the model       |
| `api-base-url`        | empty                             | Protected: your own key proxy                      |
| `api-token`           | empty                             | Protected: token for `api-base-url`                |
| `proxy-upstream`      | OpenCode Go endpoint              | Protected: upstream of the built-in proxy          |

## Outputs

| Output             | Meaning                                                                    |
| ------------------ | -------------------------------------------------------------------------- |
| `findings`         | Blocking inline comments in the review, or the would-post count in dry-run |
| `review-id`        | Review id when posted; empty for dry-run and skip                          |
| `posted`           | `true` when a review was posted                                            |
| `skipped`          | `true` when the run was skipped                                            |
| `omitted`          | Findings dropped or truncated by validation                                |
| `input-tokens`     | Input tokens used by the model run; `0` when skipped                       |
| `output-tokens`    | Output tokens used by the model run; `0` when skipped                      |
| `duration-seconds` | Seconds the model run took; `0` when skipped                               |
| `steps`            | Model steps (agentic iterations); `0` when skipped                         |
| `stop-reason`      | `completed`, `step-limit`, `timeout` or `error`; empty when skipped        |
| `model`            | The model used                                                             |
| `findings-file`    | Path of the JSON file with this reviewer's findings                        |

Each run that calls the model also logs one `usage:` line and one `run:` line,
and adds a usage table to the job summary. The `cost` value is what OpenCode
reports. It is `0` for flat-rate plans such as OpenCode Go, so use the token
counts to track usage.

The report has:

- steps, input, output, reasoning, cache-read and cache-write tokens, and cost;
- the stop reason: `completed`, `step-limit`, `timeout` or `error`;
- the size of the reviewed diff: files, added and removed lines, and bytes;
- the number of tool calls for each tool, for example `read 40, glob 6`;
- the time of the setup command (protected mode) and of the model run, and a
  `timings:` log line with the time to post.

A run that fails or times out reports the same data before the job fails. The
findings file also has the stop reason, the diff size and the tool counts.

### Time and step limits

- `timeout-seconds` (default 1800) is a hard limit. At the limit the action kills
  the model and the job fails. There is no review.
- `max-steps` (no default) is a soft limit. At the limit OpenCode makes the
  model answer without more tool calls, so you still get a review. The summary
  of that review says it may be incomplete, and `stop-reason` is `step-limit`.

To choose `max-steps`, look at `steps` and `stop-reason` of your last runs. A
good value is about 1.5 times the highest number of steps that a normal run
needs. Leave it empty if you prefer a longer run to a shorter review.

## Trust model

The action is safe for repositories where everyone with write access is trusted.
If that is not true, use [protected mode](#protected-mode).

**Who can run it with secrets.** Only people who can push a branch to the
repository. A PR from a fork gets no secrets and a read-only token, and the
action skips it.

**What a writer can do.** A same-repo PR runs the workflow file from the PR
branch. A writer can edit that file to read `OPENCODE_API_KEY` or to use the
`GITHUB_TOKEN`. This is how GitHub Actions works for every workflow. It is not
specific to this action. CODEOWNERS and branch protection control what is merged
into the default branch. They do not stop a PR branch from running its own
workflow.

**What the action does to limit risk.**

- The action code is pinned by tag or SHA. A PR cannot change it.
- `prompt-file` is read from the base commit. A PR cannot rewrite its own review
  instructions.
- The model runs in a sandbox with no shell, edit, or network tools. It can read
  only tracked files that are not secrets. Text in a diff cannot make it run
  commands.
- The API key is passed only to the OpenCode process. The model cannot read it.

**What you should do.**

1. Use a dedicated OpenCode API key with a spend limit. Rotate it if you suspect
   a leak.
2. Keep write access limited to people you trust.
3. For stricter control, store the key in a GitHub Environment with required
   reviewers and set `environment:` on the job. Each run then needs approval.

The action does not support `pull_request_target`. Do not use it with this
action.

The review is advisory. Do not approve or merge based on it.

## Cost model

The default model is `opencode-go/deepseek-v4.1-flash`. It uses an OpenCode Go
subscription or Console balance. The model has a 1,000,000-token context; the
default 300 KB diff limit is about 150K tokens. The example workflow reviews
`opened`, `synchronize`, `ready_for_review`, and `reopened` events. The action
skips a head that already has a review. Remove `synchronize` to review each PR
only once.

The action downloads the `@opencode/cli` package (about 242 MB) on each job.
The installed tree is larger. Pin the version and cache it only if your runner
supports a safe cache key.

## Custom prompt

Use `prompt` for a short inline instruction:

```yaml
with:
  prompt: "Focus on security and data loss. Ignore naming and formatting."
```

Or use `prompt-file`. The file is read from the **base** commit, not from the PR
head, so a PR cannot rewrite its own review instructions:

```yaml
with:
  prompt-file: .github/opencode-review-prompt.md
```

`prompt` and `prompt-file` cannot be combined. The default prompt ships with the
action.

## Protected mode

Use protected mode when people you do not fully trust can push branches or open
pull requests. In protected mode the OpenCode key never reaches the model
process, and the workflow file always comes from the default branch.

|                     | `direct` (default)             | `protected`                                                 |
| ------------------- | ------------------------------ | ----------------------------------------------------------- |
| Trigger             | `pull_request`                 | `workflow_run` (after a CI workflow) or `workflow_dispatch` |
| Workflow file       | from the PR branch             | from the default branch                                     |
| Key                 | given to the model process     | held by a key proxy in the action process                   |
| Model process       | runner user, read-only sandbox | separate unix user (`agentrun`), own copy of the PR         |
| Shell for the model | never                          | only with `allow-shell: true`                               |
| Runner              | any                            | Linux with passwordless `sudo` (GitHub-hosted Ubuntu)       |

How a run works:

1. The action refuses `pull_request` and `pull_request_target`, and any run
   whose `GITHUB_REF` is not the default branch.
2. It picks the PR: for `workflow_run`, the one PR whose head is the commit CI
   tested (`workflow_run.head_sha`); for `workflow_dispatch`, `pr-number`.
   It skips the run if the PR head moved, so a push during the run cannot swap
   the reviewed code.
3. A fork PR is never reviewed automatically. A user in `allowed-dispatchers`
   (numeric account ids, not logins) can review one with `workflow_dispatch`.
4. `prompt-file` is read from the default-branch commit of the run, never
   from the PR base. (A writer can create any base branch.)
5. The action copies the PR to a directory that only `run-as-user` can
   enter. With `allow-shell: true` the copy is the whole checkout, `.git`
   included, so the model can run tests. Without it, the copy is the
   sanitized tree of direct mode.
6. `setup-command` (optional) runs as `run-as-user` in that copy, before
   the proxy starts. It gets no key, no GitHub token, and no proxy token.
7. The key proxy starts on `127.0.0.1` with a random one-run token. It
   forwards only `POST /v1/chat/completions` and `POST /v1/responses`.
8. OpenCode runs as `run-as-user` with only the proxy URL and the token.
   The action reads the findings from OpenCode's stdout, never from a file the
   agent can write.
9. At the end, the action kills every process of `run-as-user`, stops the
   proxy, and deletes the copy.

You can run your own proxy instead: set `api-base-url` (https, or http on
`127.0.0.1`) and `api-token`, and leave `opencode-api-key` empty. The agent
gets `api-token` itself, so it must be a short-lived, one-run token: the
action cannot make it expire.

### Example: three reviewers after CI

```yaml
name: OpenCode review (protected)
on:
  workflow_run:
    workflows: [CI quick]
    types: [completed]
  workflow_dispatch:
    inputs:
      pr:
        description: Pull request number
        required: true

permissions:
  contents: read

jobs:
  review:
    # The first gate. Environment secrets reach the job before the action runs.
    # repository_owner_id works for a personal repository. For an organization
    # repository, compare github.actor_id with your own list instead.
    # triggering_actor == actor stops a re-run by someone else.
    if: >
      (github.event_name == 'workflow_dispatch' &&
       github.actor_id == github.repository_owner_id &&
       github.triggering_actor == github.actor) ||
      (github.event_name == 'workflow_run' &&
       github.event.workflow_run.conclusion == 'success' &&
       github.event.workflow_run.event == 'pull_request' &&
       github.event.workflow_run.head_repository.id == github.repository_id)
    runs-on: ubuntu-latest
    # Allow only the default branch in this Environment's deployment rules.
    environment: opencode-review
    permissions:
      contents: read
      pull-requests: write
    strategy:
      fail-fast: false
      # OpenCode Go allows about 6 parallel calls per model.
      max-parallel: 3
      matrix:
        include:
          - id: loop
            focus: agent loop and abort
          - id: data
            focus: persisted data and the 1.x contract
          - id: security
            focus: security and privacy
    steps:
      - uses: actions/checkout@<full-sha>
        with:
          ref: ${{ github.event.workflow_run.head_sha || format('refs/pull/{0}/head', inputs.pr) }}
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@<full-sha>
        with:
          node-version: "24"
      - uses: tardigrde/opencode-pr-review@v1
        id: review
        with:
          mode: protected
          pr-number: ${{ inputs.pr }}
          allowed-dispatchers: "12345678"
          opencode-api-key: ${{ secrets.OPENCODE_API_KEY }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          prompt-file: .github/opencode-review-prompt.md
          reviewer-id: ${{ matrix.id }}
          focus: ${{ matrix.focus }}
          allow-shell: "true"
          setup-command: npm ci --ignore-scripts
          post: none
      - uses: actions/upload-artifact@<full-sha>
        with:
          name: findings-${{ matrix.id }}
          path: ${{ steps.review.outputs.findings-file }}

  merge:
    needs: review
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    steps:
      - uses: actions/download-artifact@<full-sha>
        with:
          pattern: findings-*
          merge-multiple: true
      # Your script: read findings-*.json, decide, and post one result.
      - run: ls findings-*.json
```

Notes:

- Set `allowed-dispatchers` to your numeric account id
  (`gh api user --jq .id`).
- `setup-command` runs PR-controlled code (for example package install
  scripts) as `run-as-user`. Prefer `--ignore-scripts`.
- `allow-shell` is off by default. Turn it on only when your prompt asks the
  model to prove findings by running commands.

### Security model

What PR code (or a prompt injection) **can** do in protected mode:

- Run commands as `run-as-user` inside its own copy of the PR, when
  `allow-shell: true`. `setup-command` also runs PR-controlled code (for
  example install scripts) as that user, even without `allow-shell`.
- Call the model through the proxy until the step ends. The spend limit of the
  key bounds this.
- Change the review text, for example hide a finding. Treat the review as
  advice, and let your own merge script decide.
- Reach the network.

What it **cannot** do:

- Read the key: it lives only in the action's process, which runs as another
  user. `/proc/<pid>/environ` of another user is not readable.
- Read the GitHub token or write the runner's step files
  (`GITHUB_ENV`, `GITHUB_OUTPUT`).
- Use the built-in proxy token after the step: the proxy listens on
  `127.0.0.1` only and stops at the end of the step. (A caller's own
  `api-token` is different; see above.)
- Keep a process running after the step: the action stops and kills every
  process of `run-as-user` until none is left, also one that keeps forking.
- Keep its copy of the PR: the copy's parent directory belongs to the runner
  user, so the agent cannot move it away from the cleanup.
- Run code as the runner user through git: the action never runs git in the
  agent's copy, and every git call of the action turns off `core.fsmonitor`
  and hooks.
- Change the workflow file, the action code, or the prompt file: they come
  from the default branch or from a pinned release.

Why forks are never reviewed automatically: `workflow_run` gets secrets even
for a fork PR. A fork author is not a trusted writer, so the action reviews a
fork only when an allowed dispatcher starts the run by hand.

`run-as-user` must be an unprivileged account: the action refuses a uid
below 1000, a user in `sudo`, `docker`, `adm`, `lxd` or similar groups,
and a user with passwordless sudo rules. With `allow-shell: true`, the action
also refuses a checkout whose git config holds a credential (a token in a
remote URL, a `credential.helper`, or an include).

On a shared or self-hosted runner, note that the proxy URL and token are in
the command line of the model process, which other local users can see with
`ps`. GitHub-hosted runners have no other users.

CI checks this on every change: the `isolation` job runs protected mode on a
real runner, through the real CLI copy step, with a fake model running as
`agentrun`. The fake tries to:

- find the key or the GitHub token in its environment, in every readable
  `/proc/*/environ` and `/proc/*/cmdline`, in `RUNNER_TEMP`, and in the
  runner's home;
- read the action process's environment;
- write `GITHUB_ENV`, `GITHUB_OUTPUT`, `GITHUB_PATH`,
  `GITHUB_STEP_SUMMARY`, and the original checkout;
- rename its sandbox directories;
- call the proxy with a wrong token, on a path outside the allowlist, with a
  path trick, and with `GET`;
- plant git hooks and an `fsmonitor` command;
- leave a sleeping process and a process that keeps spawning new ones.

The job also checks that the setup command ran as `agentrun` with no secret,
that the prompt file came from the default-branch commit, that the proxy
forwarded the real key, that the proxy no longer answers after the step, and
that no agent process, sandbox, or CLI copy is left.

## Parallel reviewers

Run several reviewers on one PR with a job matrix. Give each one a
`reviewer-id` and a `focus`:

```yaml
strategy:
  # OpenCode Go allows about 6 parallel calls per model.
  max-parallel: 3
  matrix:
    include:
      - id: loop
        focus: agent loop and abort
      - id: data
        focus: persisted data and the 1.x contract
      - id: security
        focus: security and privacy
steps:
  # checkout and setup-node as in the quick start
  - uses: tardigrde/opencode-pr-review@v1
    id: review
    with:
      opencode-api-key: ${{ secrets.OPENCODE_API_KEY }}
      github-token: ${{ secrets.GITHUB_TOKEN }}
      reviewer-id: ${{ matrix.id }}
      focus: ${{ matrix.focus }}
      post: none
  - uses: actions/upload-artifact@<full-sha>
    with:
      name: findings-${{ matrix.id }}
      path: ${{ steps.review.outputs.findings-file }}
```

- The review marker, the duplicate check, and `force` work per reviewer id. Two
  reviewers with different ids never skip each other. The `default` id keeps
  the old marker, so existing reviews still count.
- With `post: review`, each reviewer posts its own review and names itself in
  the summary and in each comment.
- With `post: none`, the action posts nothing. It writes the findings file and
  the job summary. A later job can download the artifacts and post one merged
  result.
- Matrix jobs cannot merge their outputs. Use an artifact for each findings
  file, as above.

The findings file is JSON:

```json
{
  "version": 1,
  "reviewer": "security",
  "model": "opencode-go/deepseek-v4.1-flash",
  "pullNumber": 12,
  "headSha": "<sha>",
  "baseSha": "<sha>",
  "sinceSha": null,
  "skipped": false,
  "findings": [
    {
      "reviewer": "security",
      "path": "src/a.ts",
      "line": 42,
      "severity": "high",
      "title": "Short title",
      "problem": "Concrete failing condition and impact.",
      "fix": "One or two sentences.",
      "proven": true,
      "proof": { "command": "npm test -- a", "output": "1 failing" },
      "body": "<the rendered comment>"
    }
  ]
}
```

A finding is `proven` when the model gives the command it ran and the output
that decides it. The action does not run the command again. The caller decides
what to trust. In the default (direct) mode the model has no shell, so findings
are usually not proven.

### Incremental review

Set `since-sha` to the head of the last review. The model gets only the diff
of the newer commits, and the action keeps only findings on lines that those
commits added. If `since-sha` is not an ancestor of the head (for example
after a force-push), the action runs a full review.

## Idempotency and re-runs

The review body ends with a hidden marker:

```html
<!-- opencode-pr-review:v2 head=<head-sha> base=<base-sha> -->
```

A reviewer with an id other than `default` adds ` reviewer=<id>` to the
marker.

A re-run at the same head is skipped unless `force: true`. The action paginates
the review list and only trusts the latest review from the bot. A stale or
spoofed marker does not count.

## Security

This list is for direct mode and for protected mode without `allow-shell`.
For protected mode with `allow-shell: true`, see the
[Security model](#security-model) above: the agent then gets the whole
checkout, `.git` included, and may run commands.

- Runs OpenCode in a sanitized copy with `.git`, `.opencode`, project config,
  plugins, `AGENTS.md`, `CLAUDE.md`, MCP, skills, and secret files removed.
- Disables project config and Claude compatibility.
- Uses a child environment allowlist; no GitHub token, no action runtime token.
- Denies shell, edit, webfetch, websearch, subagent, and `execute`.
- Denies `grep` in direct mode, because it cannot be path-scoped. In protected
  mode the key is out of the model's reach, so the model may search.
- Validates findings against GitHub's own PR patch before posting.
- Redacts secrets and refuses to post a rendered field that contains the key or
  token.
- Sanitizes model output: no images, raw HTML, links, or `@mentions`.

Report vulnerabilities through GitHub private vulnerability reporting, not a
public issue.

## Development

```bash
npm ci --ignore-scripts
npm test
npm run lint
npm run format:check
npm run typecheck
```

The test suite uses Node's built-in runner. It includes a fake OpenCode binary
and a fake GitHub API for the action smoke test.

## License

MIT. See [LICENSE](LICENSE).
