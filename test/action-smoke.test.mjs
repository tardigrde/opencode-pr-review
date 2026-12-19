import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { main } from "../scripts/main.mjs";

const dirs = [];
const savedEnv = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  while (dirs.length > 0)
    fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function fakeOpencode() {
  const dir = tempDir("opencode-pr-review-fake-");
  const file = path.join(dir, "opencode");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  const finding = {path:"f.js",line:2,severity:"high",title:"Bug",problem:"It fails.",fix:"Fix it."};
  const text = JSON.stringify({findings:[finding]});
  process.stdout.write(JSON.stringify({type:"text",part:{text}})+"\\n");
  process.stdout.write(JSON.stringify({type:"step_finish",part:{reason:"stop"}})+"\\n");
});
`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}

/** A fake CLI that runs the given Node code instead of the default reply. */
function fakeOpencodeScript(body) {
  const dir = tempDir("opencode-pr-review-fake-");
  const file = path.join(dir, "opencode");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on("end", () => {\n${body}\n});\n`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function makeRepo() {
  const dir = tempDir("opencode-pr-review-action-");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "f.js"), "const a = 1;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]).trim();
  fs.writeFileSync(path.join(dir, "f.js"), "const a = 1;\nbug();\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "head"]);
  const headSha = git(dir, ["rev-parse", "HEAD"]).trim();
  return { dir, baseSha, headSha };
}

test("fork payload skips before reading the API key", async () => {
  const eventPath = path.join(
    tempDir("opencode-pr-review-event-"),
    "fork.json",
  );
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: {
        number: 2,
        draft: false,
        user: { type: "User" },
        head: { sha: "a".repeat(40), repo: { full_name: "fork/repo" } },
        base: { sha: "b".repeat(40) },
      },
    }),
  );
  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "output");
  fs.writeFileSync(outputPath, "");
  delete process.env.INPUT_OPENCODE_API_KEY;
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: outputPath,
  });
  const code = await main();
  assert.equal(code, 0);
  assert.match(fs.readFileSync(outputPath, "utf8"), /skipped=true/);
});

test("action smoke test posts one inline finding", async () => {
  const { dir, baseSha, headSha } = makeRepo();
  const eventPath = path.join(
    tempDir("opencode-pr-review-event-"),
    "event.json",
  );
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: {
        number: 1,
        draft: false,
        user: { type: "User" },
        head: { sha: headSha, repo: { full_name: "owner/repo" } },
        base: { sha: baseSha },
      },
    }),
  );

  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "output");
  fs.writeFileSync(outputPath, "");

  let posted;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/user") {
      response.end(
        JSON.stringify({ login: "github-actions[bot]", type: "Bot" }),
      );
      return;
    }
    if (
      url.pathname === "/repos/owner/repo/pulls/1" &&
      request.method === "GET"
    ) {
      response.end(JSON.stringify({ head: { sha: headSha } }));
      return;
    }
    if (url.pathname === "/repos/owner/repo/pulls/1/files") {
      response.end(
        JSON.stringify([{ filename: "f.js", patch: "@@ -1,0 +2 @@\n+bug();" }]),
      );
      return;
    }
    if (
      url.pathname === "/repos/owner/repo/pulls/1/reviews" &&
      request.method === "GET"
    ) {
      response.end(JSON.stringify([]));
      return;
    }
    if (
      url.pathname === "/repos/owner/repo/pulls/1/reviews" &&
      request.method === "POST"
    ) {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        posted = JSON.parse(body);
        response.end(JSON.stringify({ id: 42 }));
      });
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ message: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const apiUrl = `http://127.0.0.1:${address.port}`;

  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_WORKSPACE: dir,
    GITHUB_API_URL: apiUrl,
    GITHUB_OUTPUT: outputPath,
    INPUT_OPENCODE_API_KEY: "oc_test_key",
    INPUT_GITHUB_TOKEN: "gh_test_token",
    INPUT_OPENCODE_VERSION: "2.3.2",
    INPUT_DRY_RUN: "false",
    OPENCODE_BIN: fakeOpencodeScript(`
      const finding = {path:"f.js",line:2,severity:"high",title:"Bug",problem:"[new] It fails.",fix:"Fix it.",proof:{command:"node t",output:"failed"}};
      console.log(JSON.stringify({type:"text",part:{text:JSON.stringify({findings:[finding]})}}));
      console.log(JSON.stringify({type:"step_finish",part:{reason:"stop"}}));
    `),
  });

  try {
    const code = await main();
    assert.equal(code, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  assert.ok(posted);
  assert.equal(posted.event, "COMMENT");
  assert.equal(posted.commit_id, headSha);
  assert.equal(posted.comments.length, 1);
  assert.equal(posted.comments[0].path, "f.js");
  assert.equal(posted.comments[0].line, 2);
  assert.equal(posted.comments[0].side, "RIGHT");
  assert.match(posted.body, /1 high\. See inline comments\./);
  assert.match(posted.body, /opencode-pr-review:v2/);

  const output = fs.readFileSync(outputPath, "utf8");
  assert.match(output, /findings=1/);
  assert.match(output, /review_id=42/);
  assert.match(output, /posted=true/);
});

test("dry-run reports only blocking findings as would-post inline comments", async () => {
  const { dir, baseSha, headSha } = makeRepo();
  const github = await fakeGitHub(headSha, [
    { filename: "f.js", patch: "@@ -1,0 +2 @@\n+bug();" },
  ]);
  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "out");
  fs.writeFileSync(outputPath, "");
  const bin = fakeOpencodeScript(`
    const findings = [
      {path:"f.js",line:2,severity:"high",title:"Real bug",problem:"[new] breaks",fix:"Fix it.",proof:{command:"node t",output:"failed"}},
      {path:"f.js",line:2,severity:"medium",title:"Small note",problem:"[new] minor",fix:"Tidy it."}
    ];
    console.log(JSON.stringify({type:"text",part:{text:JSON.stringify({findings})}}));
    console.log(JSON.stringify({type:"step_finish",part:{reason:"stop"}}));
  `);
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: pullEvent(headSha, baseSha),
    GITHUB_WORKSPACE: dir,
    GITHUB_API_URL: github.url,
    GITHUB_OUTPUT: outputPath,
    RUNNER_TEMP: tempDir("opencode-pr-review-temp-"),
    INPUT_OPENCODE_API_KEY: "oc_test_key",
    INPUT_GITHUB_TOKEN: "gh_test_token",
    INPUT_DRY_RUN: "true",
    OPENCODE_BIN: bin,
  });
  try {
    assert.equal(await main(), 0);
  } finally {
    await github.close();
  }
  assert.equal(github.posted, undefined);
  const output = fs.readFileSync(outputPath, "utf8");
  assert.match(output, /findings=1/);
});

test("non-blocking findings go into the summary comment, not inline threads", async () => {
  const { dir, baseSha, headSha } = makeRepo();
  const github = await fakeGitHub(headSha, [
    { filename: "f.js", patch: "@@ -1,0 +2 @@\n+bug();" },
  ]);
  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "out");
  fs.writeFileSync(outputPath, "");
  const bin = fakeOpencodeScript(`
    const findings = [
      {path:"f.js",line:2,severity:"high",title:"Real bug",problem:"[new] breaks",fix:"Fix it.",proof:{command:"node t",output:"failed"}},
      {path:"f.js",line:2,severity:"medium",title:"Small note",problem:"[new] minor",fix:"Tidy it."},
      {path:"f.js",line:2,severity:"low",title:"Style note",problem:"[old] existing",fix:"Later."}
    ];
    console.log(JSON.stringify({type:"text",part:{text:JSON.stringify({findings})}}));
    console.log(JSON.stringify({type:"step_finish",part:{reason:"stop"}}));
  `);
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: pullEvent(headSha, baseSha),
    GITHUB_WORKSPACE: dir,
    GITHUB_API_URL: github.url,
    GITHUB_OUTPUT: outputPath,
    RUNNER_TEMP: tempDir("opencode-pr-review-temp-"),
    INPUT_OPENCODE_API_KEY: "oc_test_key",
    INPUT_GITHUB_TOKEN: "gh_test_token",
    INPUT_SEVERITY_THRESHOLD: "low",
    OPENCODE_BIN: bin,
  });
  try {
    assert.equal(await main(), 0);
  } finally {
    await github.close();
  }
  assert.equal(github.posted.comments.length, 1);
  assert.equal(github.posted.comments[0].line, 2);
  assert.match(
    github.posted.body,
    /Blocking findings are inline; notes are below\./,
  );
  assert.match(github.posted.body, /Small note/);
  assert.match(github.posted.body, /Style note/);
  assert.doesNotMatch(github.posted.body, /Real bug/);
  assert.match(github.posted.body, /opencode-pr-review:v2/);
});

async function fakeGitHub(headSha, files) {
  const state = { posted: undefined };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/user") {
      response.end(JSON.stringify({ login: "github-actions[bot]" }));
    } else if (url.pathname === "/repos/owner/repo/pulls/1") {
      response.end(JSON.stringify({ head: { sha: headSha } }));
    } else if (url.pathname === "/repos/owner/repo/pulls/1/files") {
      response.end(JSON.stringify(files));
    } else if (
      url.pathname === "/repos/owner/repo/pulls/1/reviews" &&
      request.method === "GET"
    ) {
      response.end("[]");
    } else if (url.pathname === "/repos/owner/repo/pulls/1/reviews") {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        state.posted = JSON.parse(body);
        response.end(JSON.stringify({ id: 43 }));
      });
    } else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise((resolve) => server.close(resolve));
  return state;
}

function pullEvent(headSha, baseSha) {
  const eventPath = path.join(tempDir("opencode-pr-review-event-"), "e.json");
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: {
        number: 1,
        draft: false,
        user: { type: "User" },
        head: { sha: headSha, repo: { full_name: "owner/repo" } },
        base: { sha: baseSha },
      },
    }),
  );
  return eventPath;
}

test("post none writes the findings file and posts nothing", async () => {
  const { dir, baseSha, headSha } = makeRepo();
  const github = await fakeGitHub(headSha, [
    { filename: "f.js", patch: "@@ -1,0 +2 @@\n+bug();" },
  ]);
  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "out");
  fs.writeFileSync(outputPath, "");
  const runnerTemp = tempDir("opencode-pr-review-temp-");
  const summaryPath = path.join(runnerTemp, "summary.md");
  Object.assign(process.env, {
    GITHUB_STEP_SUMMARY: summaryPath,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: pullEvent(headSha, baseSha),
    GITHUB_WORKSPACE: dir,
    GITHUB_API_URL: github.url,
    GITHUB_OUTPUT: outputPath,
    RUNNER_TEMP: runnerTemp,
    INPUT_OPENCODE_API_KEY: "oc_test_key",
    INPUT_GITHUB_TOKEN: "gh_test_token",
    INPUT_REVIEWER_ID: "security",
    INPUT_FOCUS: "security",
    INPUT_POST: "none",
    OPENCODE_BIN: fakeOpencode(),
  });
  try {
    assert.equal(await main(), 0);
  } finally {
    await github.close();
  }
  assert.equal(github.posted, undefined);
  const output = fs.readFileSync(outputPath, "utf8");
  assert.match(output, /posted=false/);
  assert.match(output, /findings=1/);
  assert.match(output, /model=opencode-go\/deepseek-v4.1-flash/);
  assert.match(output, /duration_seconds=\d+/);
  const file = /findings_file=(.*)/.exec(output)[1];
  assert.equal(
    file,
    path.join(runnerTemp, "opencode-pr-review", "findings-security.json"),
  );
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(record.reviewer, "security");
  assert.equal(record.headSha, headSha);
  assert.equal(record.findings.length, 1);
  assert.deepEqual(
    {
      reviewer: record.findings[0].reviewer,
      path: record.findings[0].path,
      line: record.findings[0].line,
      proven: record.findings[0].proven,
    },
    { reviewer: "security", path: "f.js", line: 2, proven: false },
  );
  assert.equal(JSON.stringify(record).includes("oc_test_key"), false);
  const summary = fs.readFileSync(summaryPath, "utf8");
  assert.match(summary, /## OpenCode review: security/);
  assert.match(summary, /1 high\. Details are in the findings file\./);
});

/** Run main() on the one-file test repo; returns what the tests check. */
async function runPostNone(extraEnv) {
  const { dir, baseSha, headSha } = makeRepo();
  const github = await fakeGitHub(headSha, [
    { filename: "f.js", patch: "@@ -1,0 +2 @@\n+bug();" },
  ]);
  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "out");
  fs.writeFileSync(outputPath, "");
  const runnerTemp = tempDir("opencode-pr-review-temp-");
  const summaryPath = path.join(runnerTemp, "summary.md");
  Object.assign(process.env, {
    GITHUB_STEP_SUMMARY: summaryPath,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: pullEvent(headSha, baseSha),
    GITHUB_WORKSPACE: dir,
    GITHUB_API_URL: github.url,
    GITHUB_OUTPUT: outputPath,
    RUNNER_TEMP: runnerTemp,
    INPUT_OPENCODE_API_KEY: "oc_test_key",
    INPUT_GITHUB_TOKEN: "gh_test_token",
    INPUT_POST: "none",
    ...extraEnv,
  });
  let result;
  try {
    result = await main().then(
      (code) => ({ code }),
      (error) => ({ error }),
    );
  } finally {
    await github.close();
  }
  return {
    ...result,
    output: fs.readFileSync(outputPath, "utf8"),
    summary: fs.existsSync(summaryPath)
      ? fs.readFileSync(summaryPath, "utf8")
      : "",
    file: path.join(runnerTemp, "opencode-pr-review", "findings-default.json"),
  };
}

const STEP =
  'JSON.stringify({type:"step_finish",part:{reason:"tool-calls",tokens:{input:5,output:1}}})';

test("a run that used all its steps says so", async () => {
  const bin = fakeOpencodeScript(`
    const finding = {path:"f.js",line:2,severity:"high",title:"Bug",problem:"It fails.",fix:"Fix it."};
    console.log(JSON.stringify({type:"tool_use",part:{tool:"read"}}));
    console.log(${STEP});
    console.log(${STEP});
    console.log(JSON.stringify({type:"text",part:{text:JSON.stringify({findings:[finding]})}}));
  `);
  const run = await runPostNone({ OPENCODE_BIN: bin, INPUT_MAX_STEPS: "2" });
  assert.equal(run.code, 0);
  assert.match(run.output, /steps=2/);
  assert.match(run.output, /stop_reason=step-limit/);
  assert.match(run.summary, /\| Steps \| 2 of 2 \|/);
  assert.match(run.summary, /\| Stop reason \| step-limit \|/);
  assert.match(run.summary, /\| Tool calls \| read 1 \|/);
  assert.match(run.summary, /\| Diff \| 1 files, \+1 -0, \d+ bytes \|/);
  assert.match(run.summary, /limit of 2 steps/);
  const record = JSON.parse(fs.readFileSync(run.file, "utf8"));
  assert.equal(record.stopReason, "step-limit");
  assert.equal(record.diff.files, 1);
  assert.equal(record.usage.steps, 2);
  assert.deepEqual(record.usage.tools, { read: 1 });
});

test("a run under its step limit is completed", async () => {
  const run = await runPostNone({
    OPENCODE_BIN: fakeOpencode(),
    INPUT_MAX_STEPS: "5",
  });
  assert.equal(run.code, 0);
  assert.match(run.output, /stop_reason=completed/);
  assert.doesNotMatch(run.summary, /limit of/);
});

test("a failed model run still reports its usage", async () => {
  const bin = fakeOpencodeScript(`
    console.log(${STEP});
    process.exit(3);
  `);
  const run = await runPostNone({ OPENCODE_BIN: bin });
  assert.match(String(run.error?.message), /exited with code 3/);
  assert.match(run.output, /steps=1/);
  assert.match(run.output, /input_tokens=5/);
  assert.match(run.output, /stop_reason=error/);
  assert.match(run.summary, /\| Stop reason \| error \|/);
});

test("a skip record names the PR and the SHAs", async () => {
  const { dir, baseSha, headSha } = makeRepo();
  const github = await fakeGitHub(headSha, []);
  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "out");
  fs.writeFileSync(outputPath, "");
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: pullEvent(headSha, baseSha),
    GITHUB_WORKSPACE: dir,
    GITHUB_API_URL: github.url,
    GITHUB_OUTPUT: outputPath,
    RUNNER_TEMP: tempDir("opencode-pr-review-temp-"),
    INPUT_OPENCODE_API_KEY: "oc_test_key",
    INPUT_GITHUB_TOKEN: "gh_test_token",
    INPUT_SINCE_SHA: headSha,
    INPUT_POST: "none",
    OPENCODE_BIN: fakeOpencode(),
  });
  try {
    assert.equal(await main(), 0);
  } finally {
    await github.close();
  }
  const output = fs.readFileSync(outputPath, "utf8");
  assert.match(output, /skipped=true/);
  const record = JSON.parse(
    fs.readFileSync(/findings_file=(.*)/.exec(output)[1], "utf8"),
  );
  assert.equal(record.skipped, true);
  assert.equal(record.pullNumber, 1);
  assert.equal(record.headSha, headSha);
  assert.equal(record.baseSha, baseSha);
  assert.equal(record.sinceSha, headSha);
});

test("since-sha reviews only the new commits", async () => {
  const { dir, baseSha, headSha: firstHead } = makeRepo();
  fs.writeFileSync(path.join(dir, "g.js"), "later();\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "second"]);
  const headSha = git(dir, ["rev-parse", "HEAD"]).trim();
  const github = await fakeGitHub(headSha, [
    { filename: "f.js", patch: "@@ -1,0 +2 @@\n+bug();" },
    { filename: "g.js", patch: "@@ -0,0 +1 @@\n+later();" },
  ]);
  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "out");
  fs.writeFileSync(outputPath, "");
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: pullEvent(headSha, baseSha),
    GITHUB_WORKSPACE: dir,
    GITHUB_API_URL: github.url,
    GITHUB_OUTPUT: outputPath,
    RUNNER_TEMP: tempDir("opencode-pr-review-temp-"),
    INPUT_OPENCODE_API_KEY: "oc_test_key",
    INPUT_GITHUB_TOKEN: "gh_test_token",
    INPUT_SINCE_SHA: firstHead,
    OPENCODE_BIN: fakeOpencode(),
  });
  try {
    assert.equal(await main(), 0);
  } finally {
    await github.close();
  }
  // The fake model reports f.js:2, which is older than since-sha: it is dropped.
  assert.ok(github.posted);
  assert.equal(github.posted.comments.length, 0);
  assert.match(github.posted.body, /Incremental review of changes since/);
  assert.match(github.posted.body, /1 finding omitted \(1 invalid anchor\)/);
});

test("an early skip record names the PR from the event", async () => {
  const eventPath = path.join(tempDir("opencode-pr-review-event-"), "e.json");
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: {
        number: 3,
        draft: true,
        user: { type: "User" },
        head: { sha: "a".repeat(40), repo: { full_name: "owner/repo" } },
        base: { sha: "b".repeat(40) },
      },
    }),
  );
  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "out");
  fs.writeFileSync(outputPath, "");
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: outputPath,
    RUNNER_TEMP: tempDir("opencode-pr-review-temp-"),
    INPUT_REVIEWER_ID: "data",
  });
  assert.equal(await main(), 0);
  const output = fs.readFileSync(outputPath, "utf8");
  const record = JSON.parse(
    fs.readFileSync(/findings_file=(.*)/.exec(output)[1], "utf8"),
  );
  assert.equal(record.reviewer, "data");
  assert.equal(record.skipped, true);
  assert.equal(record.pullNumber, 3);
  assert.equal(record.headSha, "a".repeat(40));
  assert.equal(record.baseSha, "b".repeat(40));
});

test("a protected skip record names the PR", async () => {
  const { dir, baseSha, headSha } = makeRepo();
  const eventPath = path.join(tempDir("opencode-pr-review-event-"), "e.json");
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      repository: { id: 7, default_branch: "main" },
      workflow_run: {
        event: "pull_request",
        conclusion: "success",
        head_sha: headSha,
        head_repository: { id: 7 },
        pull_requests: [{ number: 1, head: { sha: headSha } }],
      },
    }),
  );
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        number: 1,
        state: "open",
        draft: true,
        user: { type: "User" },
        head: { sha: headSha, repo: { id: 7 } },
        base: { sha: baseSha, repo: { id: 7 } },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const outputPath = path.join(tempDir("opencode-pr-review-output-"), "out");
  fs.writeFileSync(outputPath, "");
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "workflow_run",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: baseSha,
    GITHUB_WORKSPACE: dir,
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
    GITHUB_OUTPUT: outputPath,
    RUNNER_TEMP: tempDir("opencode-pr-review-temp-"),
    INPUT_MODE: "protected",
    INPUT_OPENCODE_API_KEY: "oc_test_key",
    INPUT_GITHUB_TOKEN: "gh_test_token",
    INPUT_POST: "none",
  });
  try {
    assert.equal(await main(), 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const output = fs.readFileSync(outputPath, "utf8");
  assert.match(output, /skipped=true/);
  const record = JSON.parse(
    fs.readFileSync(/findings_file=(.*)/.exec(output)[1], "utf8"),
  );
  assert.match(record.reason, /draft/);
  assert.equal(record.pullNumber, 1);
  assert.equal(record.headSha, headSha);
  assert.equal(record.baseSha, baseSha);
});

test("a wrong mode value fails instead of skipping", async () => {
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "workflow_run",
    GITHUB_REPOSITORY: "owner/repo",
    INPUT_MODE: "Protected",
  });
  await assert.rejects(() => main(), /mode must be direct or protected/);
});
