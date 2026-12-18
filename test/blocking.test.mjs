import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isBlockingFinding } from "../scripts/blocking.mjs";

describe("blocking findings", () => {
  test("a proven, new, high finding blocks; unproven or old ones do not", () => {
    assert.equal(
      isBlockingFinding({
        severity: "high",
        proven: true,
        title: "Crash on load",
        problem: "[new] throws",
      }),
      true,
    );
    assert.equal(
      isBlockingFinding({
        severity: "high",
        proven: false,
        title: "Crash on load",
        problem: "[new] throws",
      }),
      false,
    );
    assert.equal(
      isBlockingFinding({
        severity: "high",
        proven: true,
        title: "Crash on load",
        problem: "[old] already there",
      }),
      false,
    );
    assert.equal(
      isBlockingFinding({
        severity: "medium",
        proven: true,
        title: "Odd count",
        problem: "[new] off by one",
      }),
      false,
    );
  });

  test("a finding that makes approval, a secret or a vault write more permissive blocks at any severity", () => {
    for (const finding of [
      {
        severity: "low",
        title: "Approval is skipped",
        problem: "[new] runs without asking",
      },
      {
        severity: "medium",
        title: "Token leak",
        problem: "[new] oauth token is logged",
      },
      {
        severity: "low",
        title: "Vault write",
        problem: "[new] writes a note outside the guard",
      },
    ]) {
      assert.equal(isBlockingFinding(finding), true, finding.title);
    }
  });
});
