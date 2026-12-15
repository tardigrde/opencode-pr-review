import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildPrompt } from "../scripts/build-prompt.mjs";
import { readInputs } from "../scripts/inputs.mjs";
import { intersectLines } from "../scripts/main.mjs";
import { readProof, validateFindings } from "../scripts/parse-findings.mjs";
import { findExistingReview } from "../scripts/post-review.mjs";
import {
  marker,
  parseMarker,
  renderComment,
  renderSummary,
} from "../scripts/render.mjs";

const head = "a".repeat(40);
const base = "b".repeat(40);
const bot = "github-actions[bot]";
const baseEnv = {
  INPUT_OPENCODE_API_KEY: "oc_test_key",
  INPUT_GITHUB_TOKEN: "gh_test_token",
};
const noOmitted = {
  invalidAnchor: 0,
  invalidData: 0,
  duplicate: 0,
  belowThreshold: 0,
  overLimit: 0,
};

function review(id, reviewerId, submitted) {
  return {
    id,
    state: "COMMENTED",
    user: { login: bot, type: "Bot" },
    body: `text\n\n${marker(head, base, reviewerId)}`,
    submitted_at: submitted,
  };
}

describe("reviewer inputs", () => {
  test("defaults keep direct mode unchanged", () => {
    const inputs = readInputs(baseEnv);
    assert.equal(inputs.reviewerId, "default");
    assert.equal(inputs.focus, "");
    assert.equal(inputs.post, "review");
    assert.equal(inputs.sinceSha, "");
  });

  test("accepts valid values", () => {
    const inputs = readInputs({
      ...baseEnv,
      INPUT_REVIEWER_ID: "security_1.a-b",
      INPUT_FOCUS: "agent loop and abort",
      INPUT_POST: "none",
      INPUT_SINCE_SHA: "c".repeat(40),
    });
    assert.equal(inputs.reviewerId, "security_1.a-b");
    assert.equal(inputs.focus, "agent loop and abort");
    assert.equal(inputs.post, "none");
    assert.equal(inputs.sinceSha, "c".repeat(40));
  });

  test("rejects bad values", () => {
    for (const [name, value, pattern] of [
      ["INPUT_REVIEWER_ID", "bad id", /reviewer-id/],
      ["INPUT_REVIEWER_ID", "-x", /reviewer-id/],
      ["INPUT_REVIEWER_ID", "x".repeat(41), /reviewer-id/],
      ["INPUT_POST", "comment", /post must/],
      ["INPUT_SINCE_SHA", "abc", /since-sha/],
      ["INPUT_FOCUS", "x".repeat(2001), /focus/],
    ]) {
      assert.throws(
        () => readInputs({ ...baseEnv, [name]: value }),
        pattern,
        name,
      );
    }
  });
});

describe("reviewer markers", () => {
  test("the default reviewer keeps the old marker", () => {
    assert.equal(
      marker(head, base),
      `<!-- opencode-pr-review:v2 head=${head} base=${base} -->`,
    );
    assert.equal(marker(head, base, "default"), marker(head, base));
  });

  test("a named reviewer adds its id, and parseMarker reads it back", () => {
    const line = marker(head, base, "security");
    assert.match(line, / reviewer=security -->$/);
    assert.deepEqual(parseMarker(line), {
      headSha: head,
      baseSha: base,
      reviewerId: "security",
    });
    assert.equal(parseMarker(marker(head, base)).reviewerId, "default");
    assert.equal(parseMarker("> " + line), undefined);
  });

  test("parallel reviewers do not skip each other", () => {
    const reviews = [
      review(1, "security", "2026-12-01T00:00:00Z"),
      review(2, "loop", "2026-12-02T00:00:00Z"),
    ];
    assert.equal(
      findExistingReview(reviews, bot, head, base, "security").id,
      1,
    );
    assert.equal(findExistingReview(reviews, bot, head, base, "loop").id, 2);
    assert.equal(
      findExistingReview(reviews, bot, head, base, "data"),
      undefined,
    );
    assert.equal(findExistingReview(reviews, bot, head, base), undefined);
  });

  test("an unmarked bot review does not hide a named reviewer's review", () => {
    const reviews = [
      review(1, "security", "2026-12-01T00:00:00Z"),
      {
        id: 2,
        state: "COMMENTED",
        user: { login: bot, type: "Bot" },
        body: "another action",
        submitted_at: "2026-12-02T00:00:00Z",
      },
    ];
    assert.equal(
      findExistingReview(reviews, bot, head, base, "security").id,
      1,
    );
    // The default reviewer keeps the old rule: the latest bot review counts.
    assert.equal(findExistingReview(reviews, bot, head, base), undefined);
  });

  test("the default reviewer still finds an old review", () => {
    const reviews = [
      review(1, "default", "2026-12-01T00:00:00Z"),
      review(2, "security", "2026-12-02T00:00:00Z"),
    ];
    assert.equal(findExistingReview(reviews, bot, head, base).id, 1);
  });
});

describe("rendering per reviewer", () => {
  const finding = {
    severity: "high",
    title: "Bug",
    problem: "It fails.",
    fix: "Fix it.",
  };

  test("a named reviewer is named in the comment and the summary", () => {
    assert.match(renderComment(finding, "security"), /Reviewer: `security`$/);
    assert.doesNotMatch(renderComment(finding), /Reviewer/);
    const summary = renderSummary({
      findings: [finding],
      omitted: noOmitted,
      truncated: 0,
      headSha: head,
      baseSha: base,
      reviewerId: "security",
      sinceSha: "c".repeat(40),
    });
    assert.match(summary, /^## OpenCode review: security/);
    assert.match(summary, /Incremental review of changes since `cccccccccccc`/);
    assert.match(summary, / reviewer=security -->$/);
  });

  test("a proof is rendered and sanitized", () => {
    const body = renderComment({
      ...finding,
      proof: { command: "npm test -- a", output: "1 failing @team" },
    });
    assert.match(body, /\*\*Proof:\*\* npm test -- a → 1 failing @/);
    assert.doesNotMatch(body, /@team/);
  });
});

describe("proof", () => {
  test("readProof needs both fields", () => {
    assert.deepEqual(readProof({ command: "ls", output: "x" }), {
      command: "ls",
      output: "x",
    });
    for (const value of [
      undefined,
      "ls",
      [],
      { command: "ls" },
      { command: " ", output: "x" },
      { command: 1, output: "x" },
    ]) {
      assert.equal(readProof(value), undefined);
    }
    assert.equal(
      readProof({ command: "x".repeat(400), output: "y" }).command.length,
      300,
    );
  });

  test("validateFindings marks proven findings", () => {
    const map = new Map([["a.js", new Set([1, 2])]]);
    const common = {
      path: "a.js",
      severity: "high",
      title: "T",
      problem: "P",
      fix: "F",
    };
    const result = validateFindings(
      {
        findings: [
          { ...common, line: 1, proof: { command: "node t", output: "fail" } },
          { ...common, line: 2, title: "U", proof: { command: "node t" } },
        ],
      },
      {
        localMap: map,
        githubMap: map,
        severityThreshold: "low",
        maxFindings: 10,
      },
    );
    assert.equal(result.findings.length, 2);
    assert.equal(result.findings[0].proven, true);
    assert.deepEqual(result.findings[0].proof, {
      command: "node t",
      output: "fail",
    });
    assert.equal(result.findings[1].proven, false);
    assert.equal("proof" in result.findings[1], false);
  });
});

describe("prompt", () => {
  const options = {
    baseSha: base,
    headSha: head,
    pr: { number: 1, title: "t", body: "" },
    diff: "+x",
    customPrompt: "",
    maxFindings: 5,
    severityThreshold: "medium",
    nonce: "n",
  };

  test("adds the focus and the incremental note only when set", () => {
    const plain = buildPrompt(options);
    assert.doesNotMatch(plain, /Focus for this reviewer/);
    assert.doesNotMatch(plain, /Incremental review/);
    const focused = buildPrompt({
      ...options,
      focus: "security and privacy",
      sinceSha: "c".repeat(40),
    });
    assert.match(focused, /Focus for this reviewer .*: security and privacy/);
    assert.match(focused, /Incremental review: .*after c{40}/);
  });
});

describe("intersectLines", () => {
  test("keeps lines added in both maps", () => {
    const result = intersectLines(
      new Map([
        ["a", new Set([1, 2, 3])],
        ["b", new Set([1])],
      ]),
      new Map([
        ["a", new Set([2, 3, 4])],
        ["c", new Set([1])],
      ]),
    );
    assert.deepEqual([...result], [["a", new Set([2, 3])]]);
  });
});
