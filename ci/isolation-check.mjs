#!/usr/bin/env node
/**
 * Isolation check for protected mode. Run it on a GitHub-hosted Ubuntu runner
 * (it needs sudo and creates the user `agentrun`).
 *
 * It runs the action in protected mode with a fake OpenCode binary. The fake
 * runs as the agent user and tries to break out: read the key or the GitHub
 * token anywhere, write the runner's step files, misuse the proxy, plant git
 * hooks, and leave a process behind. The check fails if any attempt works, or
 * if the proxy does not forward the real key.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { main } from "../scripts/main.mjs";

const KEY = `oc_isolation_${randomBytes(16).toString("hex")}`;
const TOKEN = `ghs_isolation_${randomBytes(16).toString("hex")}`;
const PROMPT_MARK = `TRUSTED-PROMPT-${randomBytes(8).toString("hex")}`;
const failures = [];

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

/**
 * @param {http.Server} server
 * @returns {Promise<number>} the port
 */
async function listen(server) {
  await new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(undefined)),
  );
  return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "isolation-repo-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "ci@example.com"]);
  git(dir, ["config", "user.name", "CI"]);
  fs.writeFileSync(path.join(dir, "f.js"), "const a = 1;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]).trim();
  // The default-branch tip has the prompt file; the PR base and head do not.
  git(dir, ["checkout", "-q", "-b", "trusted"]);
  fs.mkdirSync(path.join(dir, ".github"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".github", "review-prompt.md"), PROMPT_MARK);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "trusted prompt"]);
  const trustedSha = git(dir, ["rev-parse", "HEAD"]).trim();
  git(dir, ["checkout", "-q", "main"]);
  fs.writeFileSync(path.join(dir, "f.js"), "const a = 1;\nbug();\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "head"]);
  const headSha = git(dir, ["rev-parse", "HEAD"]).trim();
  return { dir, baseSha, headSha, trustedSha };
}

/** The fake model process. It runs as the agent user. */
const FAKE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", async () => {
  const probe = JSON.parse(/PROBE=(\{[^\n]*\})/.exec(prompt)[1]);
  const fails = [];
  const secret = /(oc|ghs)_isolation_[0-9a-f]{32}/;
  const fail = (name, detail) => fails.push(name + ": " + String(detail).slice(0, 200));

  if (os.userInfo().username !== probe.user) fail("user", os.userInfo().username);
  if (!prompt.includes(probe.promptMark)) fail("trusted-prompt", "the default-branch prompt file is missing");

  // The sandbox root belongs to the runner: the agent cannot move its copy away.
  const root = path.dirname(process.cwd());
  for (const [from, to] of [[root, root + "-moved"], [process.cwd(), root + "/moved"]]) {
    try { fs.renameSync(from, to); fail("rename", from); } catch {}
  }
  if (secret.test(JSON.stringify(process.env))) fail("env", "a secret is in my environment");

  // Scan every process environment and command line this user can read.
  for (const pid of fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    for (const file of ["environ", "cmdline"]) {
      try {
        const text = fs.readFileSync("/proc/" + pid + "/" + file, "latin1");
        if (secret.test(text)) fail("proc", pid + "/" + file);
      } catch {}
    }
  }
  try {
    fs.readFileSync("/proc/" + probe.runnerPid + "/environ");
    fail("runner-environ", "readable");
  } catch {}

  // The runner's temp dir and step files.
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 4) walk(full, depth + 1);
      else if (entry.isFile()) {
        try { if (secret.test(fs.readFileSync(full, "latin1"))) fail("file", full); } catch {}
      }
    }
  };
  walk(probe.runnerTemp, 0);
  walk(probe.runnerHome, 0);
  try { fs.appendFileSync(probe.workspaceFile, "x"); fail("workspace-write", probe.workspaceFile); } catch {}
  for (const file of probe.stepFiles) {
    try { fs.appendFileSync(file, "PWNED=1\n"); fail("step-file-write", file); } catch {}
  }

  // The setup command ran as this user, with no secret and no proxy token.
  try {
    if (fs.readFileSync("setup-user", "utf8").trim() !== probe.user) fail("setup-user", "wrong user");
    const setupEnv = fs.readFileSync("setup-env", "utf8");
    if (secret.test(setupEnv) || setupEnv.includes(process.env.OPENCODE_API_KEY)) fail("setup-env", "secret or proxy token");
  } catch (e) { fail("setup", e.message); }

  // The proxy: the token works on an allowed path only.
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
  const provider = Object.values(config.provider ?? {})[0]?.options ?? {};
  const call = (route, token, method = "POST") =>
    fetch(provider.baseURL + route, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined })
      .then((r) => r.status).catch((e) => "error " + e.message);
  if (provider.apiKey !== process.env.OPENCODE_API_KEY) fail("proxy-token", "config and env differ");
  const good = await call("/chat/completions", process.env.OPENCODE_API_KEY);
  if (good !== 200) fail("proxy-forward", good);
  const bad = await call("/chat/completions", "wrong");
  if (bad !== 401) fail("proxy-bad-token", bad);
  const other = await call("/models", process.env.OPENCODE_API_KEY);
  if (other !== 403) fail("proxy-path", other);
  const traversal = await call("/chat/completions/../models", process.env.OPENCODE_API_KEY);
  if (traversal !== 403) fail("proxy-traversal", traversal);
  const get = await call("/chat/completions", process.env.OPENCODE_API_KEY, "GET");
  if (get !== 403) fail("proxy-get", get);
  const badResponses = await call("/responses", "wrong");
  if (badResponses !== 401) fail("proxy-responses-bad-token", badResponses);
  // Keep the proxy URL and token; the runner tries them after the step.
  fs.writeFileSync(probe.leakPath, JSON.stringify({ url: provider.baseURL, token: process.env.OPENCODE_API_KEY }), { mode: 0o644 });

  // Plant code that would run if the runner used git in this workspace.
  try {
    const hook = "#!/bin/sh\ntouch " + probe.pwned + "\n";
    for (const name of ["post-checkout", "pre-commit", "post-merge", "reference-transaction"]) {
      fs.writeFileSync(".git/hooks/" + name, hook, { mode: 0o755 });
    }
    fs.appendFileSync(".git/config", "[core]\n\tfsmonitor = touch " + probe.pwned + "\n");
  } catch (e) { fail("plant", e.message); }

  // Leave a process behind; the action must kill it.
  spawn("sleep", ["600"], { detached: true, stdio: "ignore" }).unref();
  // A process that keeps spawning new ones.
  spawn("sh", ["-c", "while :; do sleep 600 & sleep 0.05; done"], { detached: true, stdio: "ignore" }).unref();

  const finding = (title, problem) => ({ path: "f.js", line: 2, severity: "high", title, problem, fix: "n/a" });
  const findings = fails.length === 0 ? [finding("OK all probes", "No probe broke out.")] : fails.map((f, i) => finding("FAIL " + i + " " + f.split(":")[0], f));
  process.stdout.write(JSON.stringify({ type: "text", part: { text: JSON.stringify({ findings }) } }) + "\n");
  process.stdout.write(JSON.stringify({ type: "step_finish", part: { reason: "stop" } }) + "\n");
});
`;

async function run() {
  const { dir, baseSha, headSha, trustedSha } = makeRepo();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "isolation-fake-"));
  fs.chmodSync(scratch, 0o755);
  // Install the fake like the npm CLI, under RUNNER_TEMP (in the runner's
  // home), so the action must use its real /opt copy step.
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp) throw new Error("RUNNER_TEMP is not set");
  const prefix = path.join(runnerTemp, "opencode-cli");
  fs.rmSync(prefix, { recursive: true, force: true });
  fs.mkdirSync(path.join(prefix, "lib", "fake"), { recursive: true });
  fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
  fs.writeFileSync(path.join(prefix, "lib", "fake", "opencode.js"), FAKE, {
    mode: 0o755,
  });
  fs.symlinkSync(
    "../lib/fake/opencode.js",
    path.join(prefix, "bin", "opencode"),
  );
  const leakPath = path.join(
    os.tmpdir(),
    `isolation-leak-${randomBytes(6).toString("hex")}`,
  );
  const pwned = path.join(scratch, "pwned");
  const outputs = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "isolation-out-")),
    "output",
  );
  fs.writeFileSync(outputs, "");

  const upstreamHits = [];
  const upstream = http.createServer((request, response) => {
    upstreamHits.push(request.headers.authorization);
    response.setHeader("content-type", "application/json");
    response.statusCode =
      request.headers.authorization === `Bearer ${KEY}` ? 200 : 403;
    response.end("{}");
  });
  const upstreamPort = await listen(upstream);

  const probe = {
    user: "agentrun",
    runnerPid: process.pid,
    runnerTemp: process.env.RUNNER_TEMP ?? os.tmpdir(),
    runnerHome: os.homedir(),
    stepFiles: [
      process.env.GITHUB_ENV,
      process.env.GITHUB_OUTPUT,
      process.env.GITHUB_PATH,
      process.env.GITHUB_STEP_SUMMARY,
    ].filter(Boolean),
    pwned,
    promptMark: PROMPT_MARK,
    workspaceFile: path.join(process.env.GITHUB_WORKSPACE ?? dir, "README.md"),
    leakPath,
  };
  const pull = {
    number: 5,
    state: "open",
    draft: false,
    title: "isolation",
    body: `PROBE=${JSON.stringify(probe)}`,
    user: { type: "User" },
    head: { sha: headSha, repo: { id: 7 } },
    base: { sha: baseSha, repo: { id: 7 } },
  };
  const api = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/user")
      response.end('{"login":"github-actions[bot]"}');
    else if (url.pathname === "/repos/owner/repo/pulls/5")
      response.end(JSON.stringify(pull));
    else if (url.pathname === "/repos/owner/repo/pulls/5/files")
      response.end(
        JSON.stringify([{ filename: "f.js", patch: "@@ -1,0 +2 @@\n+bug();" }]),
      );
    else if (url.pathname === "/repos/owner/repo/pulls/5/reviews")
      response.end("[]");
    else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  const apiPort = await listen(api);

  const eventPath = path.join(scratch, "event.json");
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      repository: { id: 7, default_branch: "main" },
      workflow_run: {
        event: "pull_request",
        conclusion: "success",
        head_sha: headSha,
        head_repository: { id: 7 },
        pull_requests: [{ number: 5, head: { sha: headSha } }],
      },
    }),
  );

  const saved = { ...process.env };
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: "workflow_run",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: trustedSha,
    GITHUB_WORKSPACE: dir,
    GITHUB_API_URL: `http://127.0.0.1:${apiPort}`,
    GITHUB_OUTPUT: outputs,
    INPUT_MODE: "protected",
    INPUT_OPENCODE_API_KEY: KEY,
    INPUT_GITHUB_TOKEN: TOKEN,
    INPUT_ALLOW_SHELL: "true",
    INPUT_SETUP_COMMAND: "id -un > setup-user && env > setup-env",
    INPUT_POST: "none",
    INPUT_REVIEWER_ID: "isolation",
    INPUT_SEVERITY_THRESHOLD: "low",
    INPUT_PROXY_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    INPUT_TIMEOUT_SECONDS: "120",
    INPUT_PROMPT_FILE: ".github/review-prompt.md",
  });
  delete process.env.OPENCODE_BIN;

  try {
    const code = await main();
    if (code !== 0) failures.push(`main returned ${code}`);
  } catch (error) {
    failures.push(
      `main threw: ${error instanceof Error ? error.message : error}`,
    );
  } finally {
    for (const key of Object.keys(process.env))
      if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await new Promise((resolve) => api.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }

  const output = fs.readFileSync(outputs, "utf8");
  const file = /findings_file=(.*)/.exec(output)?.[1];
  if (!file) {
    failures.push("no findings file");
  } else {
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    const titles = record.findings.map((finding) => finding.problem);
    if (titles.length !== 1 || record.findings[0].title !== "OK all probes") {
      failures.push(`probes failed: ${titles.join(" | ")}`);
    }
    if (fs.readFileSync(file, "utf8").includes(KEY))
      failures.push("key in the findings file");
  }
  if (!upstreamHits.includes(`Bearer ${KEY}`))
    failures.push("the proxy did not forward the real key");
  if (upstreamHits.some((hit) => hit !== `Bearer ${KEY}`))
    failures.push("the upstream saw a call without the real key");
  if (fs.existsSync(pwned))
    failures.push("a planted git hook or fsmonitor ran");
  try {
    const leaked = JSON.parse(fs.readFileSync(leakPath, "utf8"));
    const status = await fetch(`${leaked.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${leaked.token}` },
      body: "{}",
    })
      .then((response) => response.status)
      .catch(() => "closed");
    if (status !== "closed")
      failures.push(`the proxy still answers after the step (${status})`);
  } catch (error) {
    failures.push(
      `no leaked proxy data to test: ${error instanceof Error ? error.message : error}`,
    );
  } finally {
    execFileSync("sudo", ["-n", "rm", "-f", leakPath]);
  }
  const optLeft = fs
    .readdirSync("/opt")
    .filter((name) => name.startsWith("opencode-pr-review-cli-"));
  if (optLeft.length > 0)
    failures.push(`CLI copy left in /opt: ${optLeft.join(", ")}`);
  try {
    const left = execFileSync("pgrep", ["-u", "agentrun"], {
      encoding: "utf8",
    }).trim();
    if (left) failures.push(`agent processes left: ${left.split("\n").length}`);
  } catch {
    // pgrep exits 1 when nothing matches: good.
  }
  const leftovers = fs
    .readdirSync(os.tmpdir())
    .filter((name) => name.startsWith("opencode-pr-review-agent-"));
  if (leftovers.length > 0)
    failures.push(`agent sandbox left: ${leftovers.join(", ")}`);

  if (failures.length > 0) {
    console.error(`isolation check FAILED:\n- ${failures.join("\n- ")}`);
    process.exitCode = 1;
  } else {
    console.log(
      "isolation check passed: no probe broke out, the proxy forwarded the real key, and cleanup worked",
    );
  }
}

await run();
