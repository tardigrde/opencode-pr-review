import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readInputs, REVIEWER_ID } from "./inputs.mjs";
import { GitHubClient } from "./github.mjs";
import {
  registerSecret,
  redact,
  redactError,
  secretValues,
} from "./redact.mjs";
import {
  checkCheckoutCredentials,
  checkGitCredentials,
  collectDiff,
  DiffTooLargeError,
  diffStats,
  isAncestor,
  parseGitHubFiles,
  readBaseFile,
  validateRepo,
} from "./collect-diff.mjs";
import {
  buildOpenCodeConfig,
  createSandbox,
  cleanupSandbox,
} from "./sandbox.mjs";
import { startKeyProxy } from "./key-proxy.mjs";
import {
  createAgentSandbox,
  ensureUser,
  killUser,
  preflight,
  protectedPullSkipReason,
  protectedTarget,
  removeAgentSandbox,
  runSetupCommand,
  shareCli,
} from "./protected.mjs";
import { buildPrompt } from "./build-prompt.mjs";
import { OpenCodeError, runOpencode } from "./run-opencode.mjs";
import { extractJson, validateFindings } from "./parse-findings.mjs";
import { renderComment, renderNote, renderSummary } from "./render.mjs";
import { findExistingReview, postReview } from "./post-review.mjs";
import { isBlockingFinding } from "./blocking.mjs";
import {
  emptyUsage,
  formatRunLine,
  formatUsageLine,
  renderUsageSummary,
  stopReason,
} from "./usage.mjs";

const ZERO_OMITTED = {
  invalidAnchor: 0,
  invalidData: 0,
  duplicate: 0,
  belowThreshold: 0,
  overLimit: 0,
};

/**
 * @param {string} name
 * @param {string | number | boolean} value
 */
export function setOutput(name, value) {
  const output = process.env.GITHUB_OUTPUT;
  const line = `${name}=${value}`;
  if (output) fs.appendFileSync(output, `${line}\n`);
  else console.log(line);
}

/**
 * @param {import("./usage.mjs").Usage} usage
 * @param {number} [durationSeconds]
 */
function setUsageOutputs(usage, durationSeconds = 0) {
  setOutput("input_tokens", usage.input);
  setOutput("output_tokens", usage.output);
  setOutput("duration_seconds", durationSeconds);
  setOutput("steps", usage.steps);
  setOutput("stop_reason", runInfo.stopReason);
}

/** What is known about the run so far; a skip record uses it. */
const runInfo = {
  reviewerId: "default",
  model: "",
  /** @type {number | null} */
  pullNumber: null,
  /** @type {string | null} */
  headSha: null,
  /** @type {string | null} */
  baseSha: null,
  /** @type {string | null} */
  sinceSha: null,
  /** Why the model run ended; empty when there was no model run. */
  stopReason: "",
};

/**
 * @param {string} reviewerId
 * @returns {string}
 */
export function findingsFilePath(reviewerId) {
  return path.join(
    process.env.RUNNER_TEMP ?? os.tmpdir(),
    "opencode-pr-review",
    `findings-${reviewerId}.json`,
  );
}

/**
 * @param {string} reviewerId
 * @param {string} serialized
 */
function writeFindingsFile(reviewerId, serialized) {
  const file = findingsFilePath(reviewerId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${redact(serialized)}\n`, { mode: 0o600 });
  setOutput("findings_file", file);
}

/**
 * @param {string} reason
 */
function skip(reason) {
  console.log(`opencode-pr-review: skipped (${reason})`);
  writeFindingsFile(
    runInfo.reviewerId,
    JSON.stringify({
      version: 1,
      reviewer: runInfo.reviewerId,
      model: runInfo.model || null,
      pullNumber: runInfo.pullNumber,
      headSha: runInfo.headSha,
      baseSha: runInfo.baseSha,
      sinceSha: runInfo.sinceSha,
      skipped: true,
      reason,
      findings: [],
    }),
  );
  setOutput("model", runInfo.model);
  setUsageOutputs(emptyUsage());
  setOutput("findings", 0);
  setOutput("review_id", "");
  setOutput("posted", "false");
  setOutput("skipped", "true");
  setOutput("omitted", 0);
  return 0;
}

/**
 * @returns {any}
 */
function readEvent() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) return {};
  try {
    return JSON.parse(fs.readFileSync(eventPath, "utf8"));
  } catch {
    return {};
  }
}

/**
 * @param {any} event
 * @param {Record<string, string | undefined>} env
 * @returns {string | undefined}
 */
export function eventSkipReason(event, env) {
  if (env.GITHUB_EVENT_NAME !== "pull_request")
    return "event is not pull_request";
  const pr = event?.pull_request;
  if (!pr) return "missing pull_request payload";
  if (pr.draft !== false) return "pull request is a draft";
  if (pr.user?.type === "Bot") return "pull request author is a bot";
  if (pr.head?.repo?.full_name !== env.GITHUB_REPOSITORY)
    return "pull request is from a fork";
  if (!pr.head?.sha || !pr.base?.sha) return "missing head or base SHA";
  if (!Number.isInteger(pr.number)) return "missing pull request number";
  return undefined;
}

/**
 * @returns {string}
 */
function defaultPrompt() {
  return fs.readFileSync(
    path.resolve(import.meta.dirname, "../prompt.md"),
    "utf8",
  );
}

/**
 * @param {{status: number, message: string, details?: unknown}} error
 * @returns {string}
 */
function githubErrorText(error) {
  const details = Array.isArray(error.details)
    ? ` (${error.details.join("; ")})`
    : "";
  return `GitHub API ${error.status}: ${error.message}${details}`;
}

export async function main() {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 24) {
    throw new Error(
      `Node.js 24 or newer is required (found ${process.versions.node})`,
    );
  }

  // An early skip happens before the inputs are read; name the right file.
  const rawReviewer = process.env.INPUT_REVIEWER_ID;
  if (rawReviewer && REVIEWER_ID.test(rawReviewer))
    runInfo.reviewerId = rawReviewer;
  runInfo.model = process.env.INPUT_MODEL ?? "";

  const event = readEvent();
  // Name the PR in an early skip record when the event already has it.
  const eventPull = event?.pull_request;
  if (Number.isInteger(eventPull?.number))
    runInfo.pullNumber = eventPull.number;
  if (typeof eventPull?.head?.sha === "string")
    runInfo.headSha = eventPull.head.sha;
  if (typeof eventPull?.base?.sha === "string")
    runInfo.baseSha = eventPull.base.sha;
  const rawSince = process.env.INPUT_SINCE_SHA;
  if (rawSince && /^[0-9a-f]{40}$/.test(rawSince)) runInfo.sinceSha = rawSince;

  // Validate the mode first, so a typo cannot fall back to a green skip.
  const rawMode = process.env.INPUT_MODE ?? "";
  if (rawMode && rawMode !== "direct" && rawMode !== "protected") {
    throw new Error("mode must be direct or protected");
  }
  const protectedMode = rawMode === "protected";
  if (!protectedMode) {
    // Direct mode skips a fork before it even reads the key.
    const skipReason = eventSkipReason(event, process.env);
    if (skipReason) return skip(skipReason);
  }

  const inputs = readInputs();
  runInfo.reviewerId = inputs.reviewerId;
  runInfo.model = inputs.model;
  registerSecret(inputs.apiKey);
  registerSecret(inputs.githubToken);
  registerSecret(inputs.apiToken);

  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  if (!process.env.GITHUB_REPOSITORY)
    throw new Error("GITHUB_REPOSITORY is not set");

  const client = new GitHubClient({
    token: inputs.githubToken,
    repository: process.env.GITHUB_REPOSITORY,
    apiUrl: process.env.GITHUB_API_URL,
  });

  let pr;
  /** The commit that trusted files (the prompt file) are read from. */
  let trustedSha;
  if (protectedMode) {
    const target = protectedTarget(event, process.env, {
      prNumber: inputs.prNumber,
      expectedHeadSha: inputs.expectedHeadSha,
      allowedDispatchers: inputs.allowedDispatchers,
    });
    if (target.prNumber) runInfo.pullNumber = target.prNumber;
    if (target.expectedHeadSha) runInfo.headSha = target.expectedHeadSha;
    if (target.skip) return skip(target.skip);
    const pull = await client.getPull(/** @type {number} */ (target.prNumber));
    if (typeof pull?.head?.sha === "string") runInfo.headSha = pull.head.sha;
    if (typeof pull?.base?.sha === "string") runInfo.baseSha = pull.base.sha;
    const reason = protectedPullSkipReason(pull, target);
    if (reason) return skip(reason);
    pr = pull;
    // A writer can create any base branch: read trusted files from the
    // default branch commit of this run, never from the PR base.
    trustedSha = target.trustedSha;
  } else {
    pr = event.pull_request;
    trustedSha = pr.base.sha;
  }
  const headSha = pr.head.sha;
  const baseSha = pr.base.sha;
  const pullNumber = pr.number;
  runInfo.pullNumber = Number.isInteger(pullNumber) ? pullNumber : null;
  runInfo.headSha = headSha ?? null;
  runInfo.baseSha = baseSha ?? null;
  runInfo.sinceSha = inputs.sinceSha || null;

  try {
    validateRepo({ workspace, baseSha, headSha });
  } catch (error) {
    // A push between the checkout and the API call: a newer run reviews it.
    if (
      protectedMode &&
      error instanceof Error &&
      error.message.startsWith("Checked-out HEAD")
    ) {
      return skip(error.message);
    }
    throw error;
  }
  if (protectedMode && inputs.allowShell) checkCheckoutCredentials(workspace);
  else checkGitCredentials(workspace);

  let local;
  try {
    local = await collectDiff({
      workspace,
      baseSha,
      headSha,
      maxBytes: inputs.maxDiffBytes,
    });
  } catch (error) {
    if (error instanceof DiffTooLargeError) return skip(error.message);
    throw error;
  }

  const pull = await client.getPull(pullNumber);
  if (pull?.head?.sha !== headSha) {
    return skip(
      `head moved from ${headSha} to ${pull?.head?.sha ?? "unknown"}`,
    );
  }

  const files = await client.getPullFiles(pullNumber);
  const github = parseGitHubFiles(files);

  const botLogin = await client.getBotLogin();
  const reviews = await client.getReviews(pullNumber);
  if (
    inputs.post === "review" &&
    !inputs.force &&
    findExistingReview(reviews, botLogin, headSha, baseSha, inputs.reviewerId)
  ) {
    return skip("review marker already exists at this head");
  }

  const hiddenPaths = [...github.map]
    .filter(([pathName, lines]) => {
      if (lines.size === 0) return false;
      const localLines = local.map.get(pathName);
      return !localLines || [...lines].some((line) => !localLines.has(line));
    })
    .map(([pathName]) => pathName);
  if (hiddenPaths.length > 0) {
    let textDiff;
    try {
      textDiff = await collectDiff({
        workspace,
        baseSha,
        headSha,
        maxBytes: inputs.maxDiffBytes,
        text: true,
        paths: hiddenPaths,
      });
    } catch (error) {
      if (error instanceof DiffTooLargeError) return skip(error.message);
      throw error;
    }
    const merged = new Map(local.map);
    for (const [pathName, lines] of textDiff.map) {
      const existing = merged.get(pathName) ?? new Set();
      for (const line of lines) existing.add(line);
      merged.set(pathName, existing);
    }
    local = {
      text: `${local.text}\n${textDiff.text}`,
      map: merged,
      binaryFiles: new Set([...local.binaryFiles, ...textDiff.binaryFiles]),
    };
  }

  let promptDiff = local.text;
  let anchorMap = local.map;
  let sinceSha = "";
  if (inputs.sinceSha) {
    if (inputs.sinceSha === headSha)
      return skip("no new commits since since-sha");
    if (isAncestor(workspace, inputs.sinceSha, headSha)) {
      let incremental;
      try {
        incremental = await collectDiff({
          workspace,
          baseSha: inputs.sinceSha,
          headSha,
          maxBytes: inputs.maxDiffBytes,
          text: true,
        });
      } catch (error) {
        if (error instanceof DiffTooLargeError) return skip(error.message);
        throw error;
      }
      promptDiff = incremental.text;
      anchorMap = intersectLines(local.map, incremental.map);
      sinceSha = inputs.sinceSha;
    } else {
      console.log(
        "opencode-pr-review: since-sha is not an ancestor of the head; running a full review",
      );
    }
  }

  const context = {
    client,
    inputs,
    pullNumber,
    headSha,
    baseSha,
    botLogin,
    sinceSha,
  };

  if (anchorMap.size === 0) {
    return deliver(context, {
      findings: [],
      omitted: ZERO_OMITTED,
      truncated: 0,
      usage: emptyUsage(),
      durationSeconds: 0,
      noAddedLines: true,
    });
  }

  let customPrompt;
  if (inputs.promptFile) {
    customPrompt = readBaseFile(workspace, trustedSha, inputs.promptFile);
  } else if (inputs.prompt) {
    customPrompt = inputs.prompt;
  } else {
    customPrompt = defaultPrompt();
  }

  const prompt = buildPrompt({
    baseSha,
    headSha,
    pr,
    diff: promptDiff,
    customPrompt,
    maxFindings: inputs.maxFindings,
    severityThreshold: inputs.severityThreshold,
    focus: inputs.focus,
    sinceSha,
  });

  const diff = diffStats(promptDiff);
  const maxSteps = inputs.maxSteps;
  let modelText;
  let usage = emptyUsage();
  /** @type {number | undefined} */
  let setupSeconds;
  const startedAt = Date.now();
  try {
    /** @type {{text: string, usage: import("./usage.mjs").Usage, setupSeconds?: number}} */
    const run = protectedMode
      ? await runProtected({ inputs, workspace, prompt })
      : await runDirect({ inputs, workspace, prompt });
    ({ text: modelText, usage } = run);
    setupSeconds = run.setupSeconds;
  } catch (error) {
    if (error instanceof OpenCodeError) {
      // A failed run still used steps and tokens. Report them before it throws.
      const failedUsage = error.usage ?? emptyUsage();
      const failedSeconds = Math.round((Date.now() - startedAt) / 1000);
      const failedSetup = error.setupSeconds;
      const failedModel = failedSeconds - (failedSetup ?? 0);
      runInfo.stopReason = stopReason({
        usage: failedUsage,
        failure: error.kind,
      });
      console.log(formatUsageLine(failedUsage, failedSeconds));
      console.log(
        formatRunLine({
          usage: failedUsage,
          stopReason: runInfo.stopReason,
          diff,
          ...(failedSetup !== undefined ? { setupSeconds: failedSetup } : {}),
          modelSeconds: failedModel,
        }),
      );
      writeStepSummary(
        renderUsageSummary({
          model: inputs.model,
          usage: failedUsage,
          durationSeconds: failedSeconds,
          stopReason: runInfo.stopReason,
          diff,
          ...(failedSetup !== undefined ? { setupSeconds: failedSetup } : {}),
          ...(maxSteps ? { maxSteps } : {}),
        }),
      );
      setUsageOutputs(failedUsage, failedSeconds);
    }
    throw error;
  }

  const durationSeconds = Math.round((Date.now() - startedAt) / 1000);
  const modelSeconds = durationSeconds - (setupSeconds ?? 0);
  runInfo.stopReason = stopReason({
    usage,
    ...(maxSteps ? { maxSteps } : {}),
  });
  console.log(formatUsageLine(usage, durationSeconds));
  console.log(
    formatRunLine({
      usage,
      stopReason: runInfo.stopReason,
      diff,
      ...(setupSeconds !== undefined ? { setupSeconds } : {}),
      modelSeconds,
    }),
  );
  writeStepSummary(
    renderUsageSummary({
      model: inputs.model,
      usage,
      durationSeconds,
      stopReason: runInfo.stopReason,
      diff,
      ...(setupSeconds !== undefined ? { setupSeconds } : {}),
      ...(maxSteps ? { maxSteps } : {}),
    }),
  );

  const raw = extractJson(modelText);
  const validation = validateFindings(raw, {
    localMap: anchorMap,
    githubMap: github.map,
    severityThreshold: inputs.severityThreshold,
    maxFindings: inputs.maxFindings,
  });

  const postStart = Date.now();
  const code = await deliver(context, {
    findings: validation.findings,
    omitted: validation.omitted,
    truncated: validation.truncated,
    usage,
    durationSeconds,
    stopReason: runInfo.stopReason,
    diff,
    ...(maxSteps ? { maxSteps } : {}),
  });
  console.log(
    `opencode-pr-review: timings: ${setupSeconds !== undefined ? `setup ${setupSeconds}s, ` : ""}model ${modelSeconds}s, post ${Math.round((Date.now() - postStart) / 1000)}s`,
  );
  return code;
}

/**
 * @returns {string}
 */
function opencodeBin() {
  return (
    process.env.OPENCODE_BIN ??
    path.join(
      process.env.RUNNER_TEMP ?? os.tmpdir(),
      "opencode-cli",
      "bin",
      "opencode",
    )
  );
}

/**
 * Direct mode: the model process gets the key and a read-only sandbox.
 * @param {{inputs: ReturnType<typeof readInputs>, workspace: string, prompt: string}} options
 */
async function runDirect({ inputs, workspace, prompt }) {
  const sandbox = createSandbox({
    workspace,
    model: inputs.model,
    ...(inputs.maxSteps ? { maxSteps: inputs.maxSteps } : {}),
  });
  try {
    return await runOpencode({
      bin: opencodeBin(),
      model: inputs.model,
      prompt,
      configContent: sandbox.configContent,
      apiKey: inputs.apiKey,
      runDir: sandbox.run,
      home: sandbox.home,
      config: sandbox.config,
      data: sandbox.data,
      cache: sandbox.cache,
      configDir: sandbox.configDir,
      timeoutSeconds: inputs.timeoutSeconds,
    });
  } finally {
    cleanupSandbox(sandbox.root);
  }
}

/**
 * Protected mode: the model process runs as another unix user, in its own
 * copy of the PR, and reaches the model only through the key proxy.
 * @param {{inputs: ReturnType<typeof readInputs>, workspace: string, prompt: string}} options
 */
async function runProtected({ inputs, workspace, prompt }) {
  const user = inputs.runAsUser;
  preflight();
  ensureUser(user);
  killUser(user);
  /** @type {ReturnType<typeof createAgentSandbox> | undefined} */
  let sandbox;
  /** @type {{bin: string, cleanup: () => void} | undefined} */
  let cli;
  /** @type {{baseUrl: string, token: string, close: () => Promise<void>} | undefined} */
  let proxy;
  try {
    sandbox = createAgentSandbox({
      source: workspace,
      user,
      allowShell: inputs.allowShell,
    });
    cli = shareCli(opencodeBin(), { copy: !process.env.OPENCODE_BIN });
    // Before the proxy starts: setup code cannot reach the model.
    const setupStart = Date.now();
    if (inputs.setupCommand) {
      runSetupCommand({ user, sandbox, command: inputs.setupCommand });
    }
    const setupSeconds = Math.round((Date.now() - setupStart) / 1000);
    let baseUrl = inputs.apiBaseUrl;
    let token = inputs.apiToken;
    if (!baseUrl) {
      proxy = await startKeyProxy({
        key: inputs.apiKey,
        ...(inputs.proxyUpstream ? { upstream: inputs.proxyUpstream } : {}),
      });
      registerSecret(proxy.token);
      baseUrl = proxy.baseUrl;
      token = proxy.token;
    }
    /** @type {Awaited<ReturnType<typeof runOpencode>>} */
    let result;
    try {
      result = await runOpencode({
        bin: cli.bin,
        model: inputs.model,
        prompt,
        configContent: buildOpenCodeConfig({
          workspace: sandbox.workspace,
          model: inputs.model,
          allowShell: inputs.allowShell,
          protectedMode: true,
          ...(inputs.maxSteps ? { maxSteps: inputs.maxSteps } : {}),
          provider: { baseUrl, apiKey: token },
        }),
        apiKey: token,
        runDir: sandbox.workspace,
        home: sandbox.home,
        config: sandbox.config,
        data: sandbox.data,
        cache: sandbox.cache,
        configDir: sandbox.configDir,
        timeoutSeconds: inputs.timeoutSeconds,
        runAs: user,
      });
    } catch (error) {
      // The failure report needs the setup time too.
      if (error instanceof OpenCodeError) error.setupSeconds = setupSeconds;
      throw error;
    }
    return { ...result, setupSeconds };
  } finally {
    await proxy?.close();
    cli?.cleanup();
    killUser(user);
    if (sandbox) removeAgentSandbox(sandbox.root);
  }
}

/**
 * Keep only lines that are added in both maps.
 * @param {Map<string, Set<number>>} left
 * @param {Map<string, Set<number>>} right
 * @returns {Map<string, Set<number>>}
 */
export function intersectLines(left, right) {
  /** @type {Map<string, Set<number>>} */
  const result = new Map();
  for (const [pathName, lines] of left) {
    const other = right.get(pathName);
    if (!other) continue;
    const kept = new Set([...lines].filter((line) => other.has(line)));
    if (kept.size > 0) result.set(pathName, kept);
  }
  return result;
}

/**
 * Render, check for secrets, write the findings file, then post (or not).
 * @param {{
 *   client: GitHubClient,
 *   inputs: ReturnType<typeof readInputs>,
 *   pullNumber: number,
 *   headSha: string,
 *   baseSha: string,
 *   botLogin: string,
 *   sinceSha: string,
 * }} context
 * @param {{
 *   findings: Array<any>,
 *   omitted: Record<string, number>,
 *   truncated: number,
 *   usage: import("./usage.mjs").Usage,
 *   durationSeconds: number,
 *   stopReason?: string,
 *   diff?: import("./usage.mjs").DiffStats,
 *   maxSteps?: number,
 *   noAddedLines?: boolean,
 * }} review
 */
async function deliver(context, review) {
  const { inputs, headSha, baseSha } = context;
  const findings = review.findings.map((finding) => ({
    ...finding,
    body: renderComment(finding, inputs.reviewerId),
  }));
  const blocking = review.findings.filter((finding) =>
    isBlockingFinding(finding),
  );
  const notes = review.findings
    .filter((finding) => !isBlockingFinding(finding))
    .map((finding) => renderNote(finding, inputs.reviewerId));
  const body = renderSummary({
    findings: review.findings,
    omitted: review.omitted,
    truncated: review.truncated,
    headSha,
    baseSha,
    noAddedLines: review.noAddedLines,
    reviewerId: inputs.reviewerId,
    sinceSha: context.sinceSha,
    posted: inputs.post === "review",
    inlineCount: blocking.length,
    notes,
    ...(review.stopReason === "step-limit" && review.maxSteps
      ? { stepLimit: review.maxSteps }
      : {}),
  });

  const record = {
    version: 1,
    reviewer: inputs.reviewerId,
    model: inputs.model,
    pullNumber: context.pullNumber,
    headSha,
    baseSha,
    sinceSha: context.sinceSha || null,
    skipped: false,
    durationSeconds: review.durationSeconds,
    stopReason: review.stopReason ?? null,
    diff: review.diff ?? null,
    usage: review.usage,
    omitted: review.omitted,
    findings: findings.map((finding) => ({
      reviewer: inputs.reviewerId,
      path: finding.path,
      line: finding.line,
      ...(finding.start_line ? { start_line: finding.start_line } : {}),
      severity: finding.severity,
      title: finding.title,
      problem: finding.problem,
      fix: finding.fix,
      proven: finding.proven === true,
      ...(finding.proof ? { proof: finding.proof } : {}),
      body: finding.body,
    })),
  };
  const serialized = JSON.stringify(record, null, 2);

  for (const secret of secretValues()) {
    if (
      body.includes(secret) ||
      serialized.includes(secret) ||
      findings.some((finding) => finding.body.includes(secret))
    ) {
      throw new Error(
        "A secret value appeared in rendered review text; refusing to post",
      );
    }
  }
  // The model run can be long: do not deliver findings for a moved head.
  const latest = await context.client.getPull(context.pullNumber);
  if (latest?.head?.sha !== headSha) {
    return skip(
      `head moved from ${headSha} to ${latest?.head?.sha ?? "unknown"}`,
    );
  }
  writeFindingsFile(inputs.reviewerId, serialized);

  if (inputs.post === "none") {
    // Nothing is posted, so the job summary carries the review.
    writeStepSummary(body);
    return finish(
      { skipped: false, notPosted: true, findings: findings.length },
      review.omitted,
      review.usage,
      review.durationSeconds,
    );
  }

  const blockingFindings = findings.filter((finding) =>
    isBlockingFinding(finding),
  );
  const result = await postReview({
    client: context.client,
    pullNumber: context.pullNumber,
    headSha,
    baseSha,
    body,
    findings: blockingFindings,
    force: inputs.force,
    dryRun: inputs.dryRun,
    botLogin: context.botLogin,
    reviewerId: inputs.reviewerId,
  });

  return finish(result, review.omitted, review.usage, review.durationSeconds);
}

/**
 * @param {string} markdown
 */
function writeStepSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, `${markdown}\n`);
}

/**
 * @param {any} result
 * @param {Record<string, number>} omitted
 * @param {import("./usage.mjs").Usage} [usage]
 * @param {number} [durationSeconds]
 */
function finish(result, omitted, usage = emptyUsage(), durationSeconds = 0) {
  setOutput("model", runInfo.model);
  setUsageOutputs(usage, durationSeconds);
  const omittedTotal = Object.values(omitted).reduce(
    (sum, value) => sum + value,
    0,
  );
  if (result.skipped) {
    console.log(`opencode-pr-review: skipped (${result.reason})`);
    setOutput("findings", 0);
    setOutput("review_id", "");
    setOutput("posted", "false");
    setOutput("skipped", "true");
    setOutput("omitted", omittedTotal);
    return 0;
  }

  if (result.notPosted) {
    console.log(
      `opencode-pr-review: post is none; wrote ${result.findings} findings to the findings file`,
    );
    setOutput("findings", result.findings);
    setOutput("review_id", "");
    setOutput("posted", "false");
    setOutput("skipped", "false");
    setOutput("omitted", omittedTotal);
    return 0;
  }

  if (result.dryRun) {
    console.log(redact(JSON.stringify(result.payload, null, 2)));
    setOutput("findings", result.findings);
    setOutput("review_id", "");
    setOutput("posted", "false");
    setOutput("skipped", "false");
    setOutput("omitted", omittedTotal);
    return 0;
  }

  if (result.fallback) {
    console.log(
      "opencode-pr-review: inline comments were rejected; posted a summary-only review",
    );
  }
  console.log(
    `opencode-pr-review: posted review ${result.reviewId} with ${result.findings} inline comments`,
  );
  setOutput("findings", result.findings);
  setOutput("review_id", result.reviewId ?? "");
  setOutput("posted", "true");
  setOutput("skipped", "false");
  setOutput("omitted", omittedTotal);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main()
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((error) => {
      const status = error?.status ? ` (${githubErrorText(error)})` : "";
      console.error(`opencode-pr-review: ${redactError(error)}${status}`);
      process.exitCode = 1;
    });
}
