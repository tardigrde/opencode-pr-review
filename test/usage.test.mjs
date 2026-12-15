import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  emptyUsage,
  formatRunLine,
  formatUsageLine,
  parseUsage,
  renderUsageSummary,
  stopReason,
} from "../scripts/usage.mjs";

const finish = (tokens, cost) =>
  JSON.stringify({
    type: "step_finish",
    part: { type: "step-finish", reason: "stop", cost, tokens },
  });

describe("parseUsage", () => {
  test("sums every step_finish event", () => {
    const usage = parseUsage(
      [
        "not json",
        '{"type":"text","part":{"text":"x"}}',
        finish(
          {
            input: 100,
            output: 5,
            reasoning: 2,
            cache: { read: 10, write: 1 },
          },
          0.5,
        ),
        finish({ input: 40, output: 3, reasoning: 0, cache: { read: 4 } }, 0),
      ].join("\n"),
    );
    assert.deepEqual(usage, {
      steps: 2,
      input: 140,
      output: 8,
      reasoning: 2,
      cacheRead: 14,
      cacheWrite: 1,
      cost: 0.5,
      tools: {},
    });
  });

  test("counts tools named like Object.prototype members", () => {
    const tool = (name) =>
      JSON.stringify({ type: "tool_use", part: { tool: name } });
    const usage = parseUsage(
      [
        tool("constructor"),
        tool("constructor"),
        tool("__proto__"),
        tool("toString"),
      ].join("\n"),
    );
    assert.equal(Object.keys(usage.tools).length, 3);
    assert.equal(
      Object.getOwnPropertyDescriptor(usage.tools, "constructor")?.value,
      2,
    );
    assert.equal(
      Object.getOwnPropertyDescriptor(usage.tools, "__proto__")?.value,
      1,
    );
    assert.equal(
      Object.getOwnPropertyDescriptor(usage.tools, "toString")?.value,
      1,
    );
    assert.equal(
      formatRunLine({ usage, stopReason: "completed" }),
      "opencode-pr-review: run: stop reason completed, tools constructor 2, __proto__ 1, toString 1",
    );
  });

  test("counts tool calls by tool name", () => {
    const tool = (name) =>
      JSON.stringify({ type: "tool_use", part: { tool: name } });
    const usage = parseUsage(
      [
        tool("read"),
        tool("read"),
        tool("glob"),
        tool("bad name!"),
        tool(1),
      ].join("\n"),
    );
    assert.deepEqual(usage.tools, { read: 2, glob: 1 });
    assert.equal(usage.steps, 0);
  });

  test("ignores missing or invalid fields", () => {
    const usage = parseUsage(
      [
        '{"type":"step_finish","part":{"reason":"stop"}}',
        finish({ input: "x", output: -3, cache: null }, "free"),
      ].join("\n"),
    );
    assert.deepEqual(usage, { ...emptyUsage(), steps: 2 });
  });

  test("returns zeros for empty output", () => {
    assert.deepEqual(parseUsage(""), emptyUsage());
  });
});

describe("usage text", () => {
  const usage = { ...emptyUsage(), steps: 1, input: 10328, output: 3 };

  test("formats one log line", () => {
    assert.equal(
      formatUsageLine(usage, 41),
      "opencode-pr-review: usage: 1 steps, 10328 input tokens, 3 output tokens, 0 reasoning tokens, 0 cache read, 0 cache write, 41s",
    );
  });

  test("renders a step summary table", () => {
    const text = renderUsageSummary({
      model: "p/m",
      usage,
      durationSeconds: 41,
    });
    assert.match(text, /^### OpenCode review usage/);
    assert.match(text, /\| Model \| p\/m \|/);
    assert.match(text, /\| Input tokens \| 10328 \|/);
    assert.match(text, /\| Duration \(seconds\) \| 41 \|/);
    assert.match(text, /\| Tool calls \| none \|/);
    assert.doesNotMatch(text, /Stop reason/);
  });

  test("renders stop reason, diff, tools, steps limit and setup time", () => {
    const text = renderUsageSummary({
      model: "p/m",
      usage: { ...emptyUsage(), steps: 20, tools: { read: 12, glob: 3 } },
      durationSeconds: 90,
      stopReason: "step-limit",
      diff: { files: 4, added: 30, removed: 7, bytes: 2048 },
      setupSeconds: 12,
      maxSteps: 20,
    });
    assert.match(text, /\| Steps \| 20 of 20 \|/);
    assert.match(text, /\| Stop reason \| step-limit \|/);
    assert.match(text, /\| Diff \| 4 files, \+30 -7, 2048 bytes \|/);
    assert.match(text, /\| Tool calls \| read 12, glob 3 \|/);
    assert.match(text, /\| Setup command \(seconds\) \| 12 \|/);
  });
});

describe("stopReason", () => {
  const usage = { ...emptyUsage(), steps: 20 };

  test("is completed without a limit", () => {
    assert.equal(stopReason({ usage }), "completed");
  });

  test("is step-limit when the run used all steps", () => {
    assert.equal(stopReason({ usage, maxSteps: 20 }), "step-limit");
    assert.equal(stopReason({ usage, maxSteps: 21 }), "completed");
  });

  test("a failure wins", () => {
    assert.equal(
      stopReason({ usage, maxSteps: 20, failure: "timeout" }),
      "timeout",
    );
    assert.equal(stopReason({ usage, failure: "error" }), "error");
  });
});

describe("formatRunLine", () => {
  test("lists stop reason, diff, tools and phase times", () => {
    const line = formatRunLine({
      usage: { ...emptyUsage(), tools: { read: 40, glob: 6 } },
      stopReason: "completed",
      diff: { files: 2, added: 10, removed: 1, bytes: 500 },
      setupSeconds: 5,
      modelSeconds: 100,
    });
    assert.equal(
      line,
      "opencode-pr-review: run: stop reason completed, diff 2 files, +10 -1, 500 bytes, tools read 40, glob 6, setup 5s, model 100s",
    );
  });
});
