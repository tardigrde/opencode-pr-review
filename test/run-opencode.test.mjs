import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  buildChildEnv,
  OpenCodeError,
  parseOpencodeEvents,
  runOpencode,
} from "../scripts/run-opencode.mjs";

const dirs = [];

afterEach(() => {
  while (dirs.length > 0)
    fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function fakeBin(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-pr-review-bin-"));
  dirs.push(dir);
  const file = path.join(dir, "fake-opencode");
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function options(bin) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "opencode-pr-review-run-"),
  );
  dirs.push(root);
  return {
    bin,
    model: "m/x",
    prompt: "prompt",
    configContent: "{}",
    apiKey: "oc_test",
    runDir: root,
    home: root,
    config: root,
    data: root,
    cache: root,
    configDir: root,
    timeoutSeconds: 5,
  };
}

describe("parseOpencodeEvents", () => {
  test("joins text deltas and ignores noise", () => {
    const text = parseOpencodeEvents(
      [
        "not json",
        '{"type":"text","part":{"text":"{\\"findings\\":"}}',
        '{"type":"text","part":{"text":"[]}"}}',
        '{"type":"step_finish","part":{"reason":"stop"}}',
      ].join("\n"),
    );
    assert.equal(text, '{"findings":[]}');
  });

  test("fails on an error event", () => {
    assert.throws(
      () =>
        parseOpencodeEvents(
          '{"type":"error","error":{"message":"overloaded"}}',
        ),
      /overloaded/,
    );
  });

  test("fails on a truncated finish reason", () => {
    assert.throws(
      () =>
        parseOpencodeEvents(
          '{"type":"text","part":{"text":"x"}}\n{"type":"step_finish","part":{"reason":"length"}}',
        ),
      /length/,
    );
  });
});

describe("child env", () => {
  test("contains only the allowlist", () => {
    const env = buildChildEnv({
      apiKey: "oc_test",
      configContent: "{}",
      home: "/tmp/home",
      config: "/tmp/config",
      data: "/tmp/data",
      cache: "/tmp/cache",
      configDir: "/tmp/config-dir",
    });
    assert.equal(env.OPENCODE_API_KEY, "oc_test");
    assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
    for (const key of [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "ACTIONS_RUNTIME_TOKEN",
      "INPUT_X",
      "NPM_TOKEN",
    ]) {
      assert.equal(Object.hasOwn(env, key), false, key);
    }
  });
});

describe("runOpencode", () => {
  test("reads text from a fake binary", async () => {
    const bin = fakeBin(`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({type:"text",part:{text:"{\\"findings\\":[]}"}}) + "\\n");
  process.stdout.write(JSON.stringify({type:"step_finish",part:{reason:"stop"}}) + "\\n");
});
`);
    const { text, usage } = await runOpencode(options(bin));
    assert.equal(text, '{"findings":[]}');
    assert.equal(usage.steps, 1);
  });

  test("fails on a non-zero exit", async () => {
    const bin = fakeBin(`process.stderr.write("broken"); process.exit(2);`);
    await assert.rejects(() => runOpencode(options(bin)), /code 2/);
  });

  test("a timeout keeps the usage of the partial run", async () => {
    const bin = fakeBin(`
      console.log(JSON.stringify({type:"tool_use",part:{tool:"read"}}));
      console.log(JSON.stringify({type:"step_finish",part:{reason:"tool-calls",tokens:{input:7,output:2}}}));
      setTimeout(() => {}, 60000);
    `);
    await assert.rejects(
      () => runOpencode({ ...options(bin), timeoutSeconds: 1 }),
      (error) => {
        assert.ok(error instanceof OpenCodeError);
        assert.equal(error.kind, "timeout");
        assert.equal(error.usage.steps, 1);
        assert.equal(error.usage.input, 7);
        assert.deepEqual(error.usage.tools, { read: 1 });
        return true;
      },
    );
  });

  test("a failed exit keeps the usage and is an error", async () => {
    const bin = fakeBin(`
      console.log(JSON.stringify({type:"step_finish",part:{reason:"stop",tokens:{input:3}}}));
      process.exit(3);
    `);
    await assert.rejects(
      () => runOpencode(options(bin)),
      (error) => {
        assert.equal(error.kind, "error");
        assert.equal(error.usage.steps, 1);
        return true;
      },
    );
  });

  test("an answer error keeps the usage", async () => {
    const bin = fakeBin(`
      console.log(JSON.stringify({type:"step_finish",part:{reason:"length",tokens:{input:3}}}));
    `);
    await assert.rejects(
      () => runOpencode(options(bin)),
      (error) => {
        assert.match(error.message, /stopped early/);
        assert.equal(error.usage.input, 3);
        return true;
      },
    );
  });
});
