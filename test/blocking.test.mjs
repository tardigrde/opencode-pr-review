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

  test("a new finding that makes approval, a token, a secret or a vault write more permissive blocks at any severity", () => {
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
        severity: "medium",
        title: "Token leak",
        problem: "[new] the token is logged",
      },
      {
        severity: "low",
        title: "Vault write",
        problem: "[new] writes a note outside the guard",
      },
      {
        severity: "medium",
        title: "Writes to the vault",
        problem: "[new] bypasses ignored paths",
      },
      {
        severity: "low",
        title: "Writes to a note",
        problem: "[new] no check",
      },
      {
        severity: "low",
        title: "Deletes files",
        problem: "[new] no guard",
      },
      {
        severity: "medium",
        title: "Bypasses approval",
        problem: "[new] card skipped",
      },
      {
        severity: "medium",
        title: "Skips permission check",
        problem: "[new] guard missing",
      },
      {
        severity: "medium",
        title: "Exposes the access token",
        problem: "[new] returned to caller",
      },
      {
        severity: "medium",
        title: "Logs the OAuth token",
        problem: "[new] debug output",
      },
    ]) {
      assert.equal(isBlockingFinding(finding), true, finding.title);
    }
  });

  test("old findings and ordinary policy, denial, disabled UI or write wording do not block", () => {
    for (const finding of [
      {
        severity: "medium",
        title: "Update privacy policy link",
        problem: "[new] copy is stale",
      },
      {
        severity: "low",
        title: "Fix approval dialog text",
        problem: "[new] typo in the button label",
      },
      {
        severity: "medium",
        title: "The deny rule hides the real error",
        problem: "[new] read-only user cannot allow; existing policy rejects",
      },
      {
        severity: "low",
        title: "Deny button is disabled",
        problem: "[new] wrong disabled state",
      },
      {
        severity: "low",
        title: "Allow control is disabled",
        problem: "[new] wrong disabled state",
      },
      {
        severity: "high",
        proven: true,
        title: "Write bypasses approval",
        problem: "[old] already on main",
      },
    ]) {
      assert.equal(isBlockingFinding(finding), false, finding.title);
    }
  });
});
