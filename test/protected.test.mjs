import assert from "node:assert/strict";
import http from "node:http";
import { describe, test } from "node:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  collectDiff,
  credentialConfigKey,
  GIT_SAFETY,
  listTrackedFiles,
  validateRepo,
} from "../scripts/collect-diff.mjs";
import { readInputs } from "../scripts/inputs.mjs";
import { createKeyProxy, startKeyProxy } from "../scripts/key-proxy.mjs";
import {
  asUserArgs,
  ProtectedModeError,
  protectedPullSkipReason,
  privilegedReason,
  protectedTarget,
} from "../scripts/protected.mjs";
import { buildChildEnv } from "../scripts/run-opencode.mjs";
import { buildOpenCodeConfig } from "../scripts/sandbox.mjs";

const head = "a".repeat(40);
const mainSha = "d".repeat(40);
const env = {
  GITHUB_EVENT_NAME: "workflow_run",
  GITHUB_REF: "refs/heads/main",
  GITHUB_SHA: mainSha,
  GITHUB_ACTOR_ID: "1001",
};

function runEvent(overrides = {}) {
  return {
    repository: { id: 7, default_branch: "main" },
    workflow_run: {
      event: "pull_request",
      conclusion: "success",
      head_sha: head,
      head_repository: { id: 7 },
      pull_requests: [{ number: 5, head: { sha: head } }],
      ...overrides,
    },
  };
}

function pull(overrides = {}) {
  return {
    number: 5,
    state: "open",
    draft: false,
    user: { type: "User" },
    head: { sha: head, repo: { id: 7 } },
    base: { sha: "b".repeat(40), repo: { id: 7 } },
    ...overrides,
  };
}

describe("protected mode: mode selection and inputs", () => {
  const base = { INPUT_OPENCODE_API_KEY: "k", INPUT_GITHUB_TOKEN: "t" };

  test("direct is the default and refuses protected-only inputs", () => {
    assert.equal(readInputs(base).mode, "direct");
    for (const [name, value] of [
      ["INPUT_PR_NUMBER", "5"],
      ["INPUT_SETUP_COMMAND", "npm ci"],
      ["INPUT_API_BASE_URL", "http://127.0.0.1:1"],
      ["INPUT_ALLOW_SHELL", "true"],
    ]) {
      assert.throws(
        () => readInputs({ ...base, [name]: value }),
        /needs mode: protected/,
        name,
      );
    }
  });

  test("protected inputs parse and validate", () => {
    const inputs = readInputs({
      ...base,
      INPUT_MODE: "protected",
      INPUT_PR_NUMBER: "5",
      INPUT_EXPECTED_HEAD_SHA: head,
      INPUT_ALLOWED_DISPATCHERS: "1001, 1002",
      INPUT_ALLOW_SHELL: "true",
      INPUT_SETUP_COMMAND: "npm ci --ignore-scripts",
    });
    assert.equal(inputs.mode, "protected");
    assert.equal(inputs.prNumber, 5);
    assert.deepEqual(inputs.allowedDispatchers, ["1001", "1002"]);
    assert.equal(inputs.allowShell, true);
    assert.equal(inputs.runAsUser, "agentrun");
    assert.throws(
      () =>
        readInputs({
          ...base,
          INPUT_MODE: "protected",
          INPUT_ALLOWED_DISPATCHERS: "octocat",
        }),
      /numeric account ids/,
    );
    assert.throws(
      () =>
        readInputs({
          ...base,
          INPUT_MODE: "protected",
          INPUT_RUN_AS_USER: "a b",
        }),
      /run-as-user/,
    );
    assert.throws(
      () => readInputs({ ...base, INPUT_MODE: "fast" }),
      /mode must be/,
    );
  });

  test("allow-shell is off by default", () => {
    assert.equal(
      readInputs({ ...base, INPUT_MODE: "protected" }).allowShell,
      false,
    );
  });

  test("a caller proxy replaces the key", () => {
    const inputs = readInputs({
      INPUT_GITHUB_TOKEN: "t",
      INPUT_MODE: "protected",
      INPUT_API_BASE_URL: "http://127.0.0.1:9/v1",
      INPUT_API_TOKEN: "one-run",
    });
    assert.equal(inputs.apiKey, "");
    assert.throws(
      () =>
        readInputs({
          INPUT_GITHUB_TOKEN: "t",
          INPUT_MODE: "protected",
          INPUT_API_BASE_URL: "http://127.0.0.1:9/v1",
        }),
      /go together/,
    );
  });
});

describe("protected mode: event parsing", () => {
  test("refuses pull_request and pull_request_target", () => {
    for (const name of ["pull_request", "pull_request_target"]) {
      assert.throws(
        () => protectedTarget(runEvent(), { ...env, GITHUB_EVENT_NAME: name }),
        ProtectedModeError,
      );
    }
  });

  test("refuses a run that is not on the default branch", () => {
    assert.throws(
      () =>
        protectedTarget(runEvent(), { ...env, GITHUB_REF: "refs/heads/evil" }),
      /default branch/,
    );
  });

  test("workflow_run picks the PR whose head CI tested", () => {
    const target = protectedTarget(
      runEvent({
        pull_requests: [
          { number: 4, head: { sha: "c".repeat(40) } },
          { number: 5, head: { sha: head } },
        ],
      }),
      env,
    );
    assert.equal(target.prNumber, 5);
    assert.equal(target.expectedHeadSha, head);
    assert.equal(target.trustedSha, mainSha);
    assert.equal(target.forkAllowed, false);
  });

  test("workflow_run skips forks, failed runs, and missing PRs", () => {
    assert.match(
      protectedTarget(runEvent({ head_repository: { id: 8 } }), env).skip,
      /fork/,
    );
    assert.match(
      protectedTarget(runEvent({ conclusion: "failure" }), env).skip,
      /did not succeed/,
    );
    assert.match(
      protectedTarget(runEvent({ event: "push" }), env).skip,
      /not pull_request/,
    );
    assert.match(
      protectedTarget(runEvent({ pull_requests: [] }), env).skip,
      /no single pull request/,
    );
    assert.match(
      protectedTarget(runEvent(), env, { expectedHeadSha: "c".repeat(40) })
        .skip,
      /not the tested head/,
    );
  });

  test("workflow_dispatch needs pr-number and checks the dispatcher id", () => {
    const dispatchEnv = { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" };
    const event = { repository: { id: 7, default_branch: "main" } };
    assert.throws(() => protectedTarget(event, dispatchEnv), /pr-number/);
    const allowed = protectedTarget(event, dispatchEnv, {
      prNumber: 5,
      allowedDispatchers: ["1001"],
    });
    assert.equal(allowed.forkAllowed, true);
    assert.equal(allowed.dispatch, true);
    const other = protectedTarget(event, dispatchEnv, {
      prNumber: 5,
      allowedDispatchers: ["2002"],
    });
    assert.equal(other.forkAllowed, false);
  });
});

describe("protected mode: the PR checks", () => {
  const target = { expectedHeadSha: head, dispatch: false, forkAllowed: false };

  test("accepts an open same-repo PR at the expected head", () => {
    assert.equal(protectedPullSkipReason(pull(), target), undefined);
  });

  test("the fork rule uses repository ids", () => {
    const fork = pull({ head: { sha: head, repo: { id: 8 } } });
    assert.match(protectedPullSkipReason(fork, target), /never reviewed/);
    const deleted = pull({ head: { sha: head, repo: null } });
    assert.match(protectedPullSkipReason(deleted, target), /fork/);
    assert.match(
      protectedPullSkipReason(fork, { ...target, dispatch: true }),
      /allowed-dispatchers/,
    );
    assert.equal(
      protectedPullSkipReason(fork, {
        ...target,
        dispatch: true,
        forkAllowed: true,
      }),
      undefined,
    );
  });

  test("the head SHA check stops a swapped head", () => {
    const moved = pull({ head: { sha: "c".repeat(40), repo: { id: 7 } } });
    assert.match(protectedPullSkipReason(moved, target), /head moved/);
  });

  test("skips closed, draft, and bot PRs", () => {
    assert.match(
      protectedPullSkipReason(pull({ state: "closed" }), target),
      /not open/,
    );
    assert.match(
      protectedPullSkipReason(pull({ draft: true }), target),
      /draft/,
    );
    assert.match(
      protectedPullSkipReason(pull({ user: { type: "Bot" } }), target),
      /bot/,
    );
  });
});

describe("protected mode: the child environment", () => {
  test("holds only the proxy token, never the key or a GitHub token", () => {
    const childEnv = buildChildEnv({
      apiKey: "proxy-token",
      configContent: buildOpenCodeConfig({
        workspace: "/tmp/w",
        model: "opencode-go/x",
        allowShell: true,
        provider: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "proxy-token" },
      }),
      home: "/h",
      config: "/c",
      data: "/d",
      cache: "/k",
      configDir: "/cd",
    });
    const text = JSON.stringify(childEnv);
    assert.equal(text.includes("real-key"), false);
    for (const name of [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "ACTIONS_RUNTIME_TOKEN",
      "INPUT_OPENCODE_API_KEY",
    ]) {
      assert.equal(Object.hasOwn(childEnv, name), false, name);
    }
    assert.equal(childEnv.OPENCODE_API_KEY, "proxy-token");
    const config = JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(config.provider["opencode-go"].options, {
      baseURL: "http://127.0.0.1:9/v1",
      apiKey: "proxy-token",
    });
  });

  test("the shell is allowed only when asked", () => {
    const effect = (allowShell) => {
      const config = JSON.parse(
        buildOpenCodeConfig({ workspace: "/tmp/w", model: "a/b", allowShell }),
      );
      return config.permissions
        .filter((rule) => rule.action === "shell")
        .map((rule) => rule.effect)
        .at(-1);
    };
    assert.equal(effect(false), "deny");
    assert.equal(effect(true), "allow");
  });

  test("the agent command switches user and clears the environment", () => {
    const args = asUserArgs({
      user: "agentrun",
      cwd: "/tmp/w",
      env: { PATH: "/bin" },
      timeoutSeconds: 10,
      command: ["opencode", "run"],
    });
    assert.deepEqual(args.slice(0, 6), [
      "-n",
      "-u",
      "agentrun",
      "-H",
      "env",
      "-i",
    ]);
    assert.ok(args.includes("PATH=/bin"));
    assert.deepEqual(args.slice(-6), [
      "timeout",
      "-s",
      "KILL",
      "10",
      "opencode",
      "run",
    ]);
  });

  test("every git call turns off fsmonitor and hooks", () => {
    assert.deepEqual(GIT_SAFETY, [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
    ]);
  });
});

describe("key proxy", () => {
  async function withProxy(fetchImpl, run) {
    const proxy = await startKeyProxy({ key: "real-key", fetchImpl });
    try {
      return await run(proxy);
    } finally {
      await proxy.close();
    }
  }

  test("rejects a wrong token", async () => {
    await withProxy(fetch, async (proxy) => {
      const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer wrong" },
        body: "{}",
      });
      assert.equal(response.status, 401);
    });
  });

  test("rejects a path outside the allowlist and a GET", async () => {
    await withProxy(fetch, async (proxy) => {
      const auth = { authorization: `Bearer ${proxy.token}` };
      const models = await fetch(`${proxy.baseUrl}/models`, {
        method: "POST",
        headers: auth,
        body: "{}",
      });
      assert.equal(models.status, 403);
      const get = await fetch(`${proxy.baseUrl}/chat/completions`, {
        headers: auth,
      });
      assert.equal(get.status, 403);
    });
  });

  test("forwards an allowed call with the real key", async () => {
    let seen;
    const fakeFetch = async (url, init) => {
      let body = "";
      for await (const chunk of init.body)
        body += Buffer.from(chunk).toString();
      seen = { url, auth: init.headers.authorization, body };
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    await withProxy(fakeFetch, async (proxy) => {
      const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${proxy.token}` },
        body: '{"model":"x"}',
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
    });
    assert.equal(
      seen.url,
      "https://opencode.ai/inference/go/openai/v1/chat/completions",
    );
    assert.equal(seen.auth, "Bearer real-key");
    assert.equal(seen.body, '{"model":"x"}');
  });

  test("hides upstream errors", async () => {
    const failing = async () => {
      throw new Error("https://secret.example/ key=real-key");
    };
    await withProxy(failing, async (proxy) => {
      const response = await fetch(`${proxy.baseUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${proxy.token}` },
        body: "{}",
      });
      assert.equal(response.status, 502);
      assert.equal((await response.text()).includes("real-key"), false);
    });
  });

  test("listens on loopback only", async () => {
    const server = createKeyProxy({ key: "k", token: "t" });
    assert.ok(server instanceof http.Server);
    await withProxy(fetch, async (proxy) => {
      assert.match(proxy.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    });
  });
});

describe("review fixes: inputs", () => {
  const base = { INPUT_OPENCODE_API_KEY: "k", INPUT_GITHUB_TOKEN: "t" };

  test("every protected-only input is refused in direct mode", () => {
    for (const [name, value] of [
      ["INPUT_PR_NUMBER", "5"],
      ["INPUT_EXPECTED_HEAD_SHA", "a".repeat(40)],
      ["INPUT_ALLOWED_DISPATCHERS", "1"],
      ["INPUT_SETUP_COMMAND", "npm ci"],
      ["INPUT_API_BASE_URL", "https://proxy.example"],
      ["INPUT_API_TOKEN", "x"],
      ["INPUT_PROXY_UPSTREAM", "https://up.example"],
      ["INPUT_RUN_AS_USER", "agentrun"],
      ["INPUT_ALLOW_SHELL", "true"],
    ]) {
      assert.throws(
        () => readInputs({ ...base, [name]: value }),
        /needs mode: protected/,
        name,
      );
    }
  });

  test("the key and a caller proxy are not mixed", () => {
    const protectedBase = { ...base, INPUT_MODE: "protected" };
    assert.throws(
      () =>
        readInputs({
          ...protectedBase,
          INPUT_API_BASE_URL: "https://proxy.example/v1",
          INPUT_API_TOKEN: "x",
        }),
      /not both/,
    );
    assert.throws(
      () =>
        readInputs({
          INPUT_GITHUB_TOKEN: "t",
          INPUT_MODE: "protected",
          INPUT_API_BASE_URL: "https://proxy.example/v1",
          INPUT_API_TOKEN: "x",
          INPUT_PROXY_UPSTREAM: "https://up.example",
        }),
      /built-in proxy/,
    );
    assert.throws(
      () =>
        readInputs({
          INPUT_GITHUB_TOKEN: "t",
          INPUT_MODE: "protected",
          INPUT_API_BASE_URL: "http://proxy.example/v1",
          INPUT_API_TOKEN: "x",
        }),
      /https/,
    );
  });
});

describe("review fixes: users and actors", () => {
  test("a privileged or system user is refused", () => {
    assert.match(privilegedReason({ uid: 0, groups: [] }), /system/);
    assert.match(privilegedReason({ uid: 999, groups: [] }), /system/);
    assert.match(privilegedReason({ uid: 65534, groups: [] }), /system/);
    assert.match(
      privilegedReason({ uid: 1001, groups: ["agentrun", "docker"] }),
      /docker/,
    );
    assert.match(privilegedReason({ uid: 1001, groups: ["sudo"] }), /sudo/);
    assert.equal(
      privilegedReason({ uid: 1001, groups: ["agentrun"] }),
      undefined,
    );
  });

  test("a re-run by another user does not keep the fork permission", () => {
    const dispatchEnv = {
      ...env,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_ACTOR: "owner",
    };
    const event = { repository: { id: 7, default_branch: "main" } };
    const options = { prNumber: 5, allowedDispatchers: ["1001"] };
    assert.equal(
      protectedTarget(
        event,
        { ...dispatchEnv, GITHUB_TRIGGERING_ACTOR: "owner" },
        options,
      ).forkAllowed,
      true,
    );
    assert.equal(
      protectedTarget(
        event,
        { ...dispatchEnv, GITHUB_TRIGGERING_ACTOR: "someone-else" },
        options,
      ).forkAllowed,
      false,
    );
  });
});

describe("review fixes: git", () => {
  test("credential forms in git config are found", () => {
    assert.equal(credentialConfigKey(["core.bare=false"]), undefined);
    assert.equal(
      credentialConfigKey(["remote.origin.url=https://github.com/o/r.git"]),
      undefined,
    );
    assert.equal(
      credentialConfigKey([
        "remote.origin.url=https://x-access-token:abc@github.com/o/r.git",
      ]),
      "remote.origin.url",
    );
    assert.equal(
      credentialConfigKey(["credential.helper=store"]),
      "credential.helper",
    );
    assert.equal(
      credentialConfigKey(["include.path=/tmp/other"]),
      "include.path",
    );
    assert.equal(
      credentialConfigKey([
        "url.https://tok@github.com/.insteadof=https://github.com/",
      ]),
      "url.https://tok@github.com/.insteadof",
    );
  });

  test("a planted fsmonitor does not run in the action's git calls", async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "opencode-pr-review-fsmon-"),
    );
    const marker = path.join(dir, "..", `${path.basename(dir)}-pwned`);
    try {
      const git = (args) =>
        execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "T"]);
      fs.writeFileSync(path.join(dir, "a.js"), "1\n");
      git(["add", "-A"]);
      git(["commit", "-qm", "base"]);
      const baseSha = git(["rev-parse", "HEAD"]).trim();
      fs.writeFileSync(path.join(dir, "a.js"), "1\n2\n");
      git(["commit", "-qam", "head"]);
      const headSha = git(["rev-parse", "HEAD"]).trim();
      git(["config", "core.fsmonitor", `touch ${marker}`]);
      fs.writeFileSync(
        path.join(dir, ".git", "hooks", "reference-transaction"),
        `#!/bin/sh\ntouch ${marker}\n`,
        { mode: 0o755 },
      );
      validateRepo({ workspace: dir, baseSha, headSha });
      listTrackedFiles(dir);
      await collectDiff({ workspace: dir, baseSha, headSha, maxBytes: 10000 });
      assert.equal(fs.existsSync(marker), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(marker, { force: true });
    }
  });
});
