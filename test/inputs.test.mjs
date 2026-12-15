import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { InputError, readInputs } from "../scripts/inputs.mjs";

const baseEnv = {
  INPUT_OPENCODE_API_KEY: "oc_test_key",
  INPUT_GITHUB_TOKEN: "gh_test_token",
};

describe("readInputs", () => {
  test("applies defaults", () => {
    const inputs = readInputs(baseEnv);
    assert.equal(inputs.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(inputs.maxFindings, 20);
    assert.equal(inputs.severityThreshold, "medium");
    assert.equal(inputs.maxDiffBytes, 300000);
    assert.equal(inputs.timeoutSeconds, 1800);
    assert.equal(inputs.maxSteps, undefined);
    assert.equal(inputs.dryRun, false);
    assert.equal(inputs.force, false);
  });

  test("the default OpenCode version is the same in every place", () => {
    const root = path.join(import.meta.dirname, "..");
    const action = fs.readFileSync(path.join(root, "action.yml"), "utf8");
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
    const inActionYml =
      /opencode-version:[\s\S]*?default: "(\d+\.\d+\.\d+)"/.exec(action)?.[1];
    const inReadme = /\| `opencode-version`\s*\| `(\d+\.\d+\.\d+)`/.exec(
      readme,
    )?.[1];
    assert.ok(inActionYml, "action.yml has a default");
    assert.equal(readInputs(baseEnv).opencodeVersion, inActionYml);
    assert.equal(inReadme, inActionYml);
  });

  test("reads timeout-seconds and max-steps", () => {
    const inputs = readInputs({
      ...baseEnv,
      INPUT_TIMEOUT_SECONDS: "3600",
      INPUT_MAX_STEPS: "40",
    });
    assert.equal(inputs.timeoutSeconds, 3600);
    assert.equal(inputs.maxSteps, 40);
    assert.equal(
      readInputs({ ...baseEnv, INPUT_MAX_STEPS: "" }).maxSteps,
      undefined,
    );
    for (const [name, value] of [
      ["INPUT_TIMEOUT_SECONDS", "3601"],
      ["INPUT_TIMEOUT_SECONDS", "59"],
      ["INPUT_MAX_STEPS", "0"],
      ["INPUT_MAX_STEPS", "1001"],
      ["INPUT_MAX_STEPS", "ten"],
    ]) {
      assert.throws(
        () => readInputs({ ...baseEnv, [name]: value }),
        InputError,
        `${name}=${value}`,
      );
    }
  });

  test("parses exact booleans", () => {
    const inputs = readInputs({
      ...baseEnv,
      INPUT_DRY_RUN: "true",
      INPUT_FORCE: "false",
    });
    assert.equal(inputs.dryRun, true);
    assert.equal(inputs.force, false);
    assert.throws(
      () => readInputs({ ...baseEnv, INPUT_DRY_RUN: "1" }),
      InputError,
    );
  });

  test("requires a token unless dry-run", () => {
    assert.throws(
      () => readInputs({ INPUT_OPENCODE_API_KEY: "oc_test_key" }),
      /github-token is required/,
    );
    const inputs = readInputs({
      INPUT_OPENCODE_API_KEY: "oc_test_key",
      INPUT_DRY_RUN: "true",
    });
    assert.equal(inputs.githubToken, "");
  });

  test("rejects ambiguous prompt inputs", () => {
    assert.throws(
      () =>
        readInputs({
          ...baseEnv,
          INPUT_PROMPT: "text",
          INPUT_PROMPT_FILE: "p.md",
        }),
      /prompt or prompt-file/,
    );
  });

  test("rejects an unsafe prompt-file path", () => {
    assert.throws(
      () => readInputs({ ...baseEnv, INPUT_PROMPT_FILE: "../p.md" }),
      /must not contain/,
    );
    assert.throws(
      () => readInputs({ ...baseEnv, INPUT_PROMPT_FILE: "/p.md" }),
      /must be relative/,
    );
  });

  test("rejects invalid numeric and enum inputs", () => {
    assert.throws(
      () => readInputs({ ...baseEnv, INPUT_MAX_FINDINGS: "0" }),
      InputError,
    );
    assert.throws(
      () => readInputs({ ...baseEnv, INPUT_MAX_FINDINGS: "abc" }),
      InputError,
    );
    assert.throws(
      () => readInputs({ ...baseEnv, INPUT_SEVERITY_THRESHOLD: "HIGH" }),
      InputError,
    );
    assert.throws(
      () => readInputs({ ...baseEnv, INPUT_OPENCODE_VERSION: "latest" }),
      InputError,
    );
  });
});
