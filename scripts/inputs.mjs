export class InputError extends Error {}

const DEFAULTS = {
  model: "opencode-go/deepseek-v4.1-flash",
  maxFindings: 20,
  severityThreshold: "medium",
  maxDiffBytes: 300000,
  timeoutSeconds: 1800,
  opencodeVersion: "2.5.1",
  reviewerId: "default",
};

export const REVIEWER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/**
 * @param {string} value
 * @returns {boolean}
 */
function httpsOrLoopback(value) {
  return (
    /^https:\/\/[^\s]+$/.test(value) ||
    /^http:\/\/127\.0\.0\.1(:\d+)?(\/[^\s]*)?$/.test(value)
  );
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @returns {string | undefined}
 */
function optional(env, name) {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

/**
 * @param {string} name
 * @param {string | undefined} value
 * @param {boolean} fallback
 * @returns {boolean}
 */
function parseBoolean(name, value, fallback) {
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new InputError(`${name} must be "true" or "false"`);
}

/**
 * @param {string} name
 * @param {string | undefined} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function parseInteger(name, value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new InputError(`${name} must be an integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new InputError(`${name} must be between ${min} and ${max}`);
  }
  return parsed;
}

/**
 * @param {string} name
 * @param {string | undefined} value
 * @param {number} min
 * @param {number} max
 * @returns {number | undefined}
 */
function parseOptionalInteger(name, value, min, max) {
  if (value === undefined) return undefined;
  return parseInteger(name, value, min, min, max);
}

/**
 * @param {string} value
 * @returns {string}
 */
function validatePromptFile(value) {
  if (value.startsWith("/"))
    throw new InputError("prompt-file must be relative");
  if (value.includes("\\") || value.includes("\0")) {
    throw new InputError("prompt-file must be a POSIX path");
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) => segment === ".." || segment === "." || segment === "",
    )
  ) {
    throw new InputError("prompt-file must not contain . or .. segments");
  }
  return value;
}

/**
 * Read and validate action inputs from environment variables.
 * @param {Record<string, string | undefined>} [env]
 */
export function readInputs(env = process.env) {
  const model = optional(env, "INPUT_MODEL") ?? DEFAULTS.model;
  if (!/^[^/\s]+\/[^\s]+$/.test(model)) {
    throw new InputError("model must use provider/model format");
  }

  const mode = optional(env, "INPUT_MODE") ?? "direct";
  if (!["direct", "protected"].includes(mode)) {
    throw new InputError("mode must be direct or protected");
  }
  const protectedMode = mode === "protected";
  /**
   * @param {string} name
   * @param {string} input
   */
  const protectedOnly = (name, input) => {
    if (!protectedMode && optional(env, name) !== undefined) {
      throw new InputError(`${input} needs mode: protected`);
    }
  };
  for (const [name, input] of [
    ["INPUT_PR_NUMBER", "pr-number"],
    ["INPUT_EXPECTED_HEAD_SHA", "expected-head-sha"],
    ["INPUT_ALLOWED_DISPATCHERS", "allowed-dispatchers"],
    ["INPUT_SETUP_COMMAND", "setup-command"],
    ["INPUT_API_BASE_URL", "api-base-url"],
    ["INPUT_API_TOKEN", "api-token"],
    ["INPUT_PROXY_UPSTREAM", "proxy-upstream"],
    ["INPUT_RUN_AS_USER", "run-as-user"],
  ]) {
    protectedOnly(name, input);
  }
  const allowShell = parseBoolean(
    "allow-shell",
    optional(env, "INPUT_ALLOW_SHELL"),
    false,
  );
  if (allowShell && !protectedMode) {
    throw new InputError("allow-shell needs mode: protected");
  }

  const apiBaseUrl = optional(env, "INPUT_API_BASE_URL") ?? "";
  const apiToken = optional(env, "INPUT_API_TOKEN") ?? "";
  if (Boolean(apiBaseUrl) !== Boolean(apiToken)) {
    throw new InputError("api-base-url and api-token go together");
  }
  if (apiBaseUrl && !httpsOrLoopback(apiBaseUrl)) {
    throw new InputError(
      "api-base-url must be an https URL, or http on 127.0.0.1",
    );
  }
  const proxyUpstream = optional(env, "INPUT_PROXY_UPSTREAM") ?? "";
  // A loopback upstream is for tests (the isolation check).
  if (proxyUpstream && !httpsOrLoopback(proxyUpstream)) {
    throw new InputError("proxy-upstream must be an https URL");
  }

  const apiKey = optional(env, "INPUT_OPENCODE_API_KEY") ?? "";
  if (apiBaseUrl && apiKey) {
    throw new InputError(
      "use opencode-api-key or api-base-url with api-token, not both",
    );
  }
  if (apiBaseUrl && proxyUpstream) {
    throw new InputError(
      "proxy-upstream is for the built-in proxy; it does not work with api-base-url",
    );
  }
  if (!apiKey && !apiBaseUrl) {
    throw new InputError("opencode-api-key is required");
  }

  const prNumberRaw = optional(env, "INPUT_PR_NUMBER");
  const prNumber =
    prNumberRaw === undefined
      ? undefined
      : parseInteger("pr-number", prNumberRaw, 0, 1, 1e9);
  const expectedHeadSha = optional(env, "INPUT_EXPECTED_HEAD_SHA") ?? "";
  if (expectedHeadSha && !/^[0-9a-f]{40}$/.test(expectedHeadSha)) {
    throw new InputError("expected-head-sha must be a full 40-character SHA");
  }
  const allowedDispatchers = (optional(env, "INPUT_ALLOWED_DISPATCHERS") ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);
  for (const id of allowedDispatchers) {
    if (!/^\d+$/.test(id)) {
      throw new InputError(
        "allowed-dispatchers must list numeric account ids, not logins",
      );
    }
  }
  // The action.yml default is empty, so a value here was set on purpose.
  const runAsUser = optional(env, "INPUT_RUN_AS_USER") ?? "agentrun";
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(runAsUser)) {
    throw new InputError("run-as-user must be a plain unix user name");
  }
  const setupCommand = optional(env, "INPUT_SETUP_COMMAND") ?? "";

  const prompt = optional(env, "INPUT_PROMPT") ?? "";
  const promptFileValue = optional(env, "INPUT_PROMPT_FILE");
  if (prompt && promptFileValue) {
    throw new InputError("Use prompt or prompt-file, not both");
  }

  const severityThreshold =
    optional(env, "INPUT_SEVERITY_THRESHOLD") ?? DEFAULTS.severityThreshold;
  if (!["high", "medium", "low"].includes(severityThreshold)) {
    throw new InputError("severity-threshold must be high, medium, or low");
  }

  const opencodeVersion =
    optional(env, "INPUT_OPENCODE_VERSION") ?? DEFAULTS.opencodeVersion;
  if (!/^\d+\.\d+\.\d+$/.test(opencodeVersion)) {
    throw new InputError("opencode-version must be an exact X.Y.Z version");
  }

  const dryRun = parseBoolean("dry-run", optional(env, "INPUT_DRY_RUN"), false);
  const force = parseBoolean("force", optional(env, "INPUT_FORCE"), false);
  const reviewerId = optional(env, "INPUT_REVIEWER_ID") ?? DEFAULTS.reviewerId;
  if (!REVIEWER_ID.test(reviewerId)) {
    throw new InputError(
      "reviewer-id must be 1-40 letters, digits, dots, dashes, or underscores",
    );
  }

  const focus = optional(env, "INPUT_FOCUS") ?? "";
  if (focus.length > 2000) {
    throw new InputError("focus must be at most 2000 characters");
  }

  const post = optional(env, "INPUT_POST") ?? "review";
  if (!["review", "none"].includes(post)) {
    throw new InputError("post must be review or none");
  }

  const sinceSha = optional(env, "INPUT_SINCE_SHA") ?? "";
  if (sinceSha && !/^[0-9a-f]{40}$/.test(sinceSha)) {
    throw new InputError("since-sha must be a full 40-character commit SHA");
  }

  const githubToken = optional(env, "INPUT_GITHUB_TOKEN") ?? "";
  if (!dryRun && !githubToken)
    throw new InputError("github-token is required unless dry-run is true");

  return {
    model,
    apiKey,
    githubToken,
    prompt,
    promptFile: promptFileValue ? validatePromptFile(promptFileValue) : "",
    maxFindings: parseInteger(
      "max-findings",
      optional(env, "INPUT_MAX_FINDINGS"),
      DEFAULTS.maxFindings,
      1,
      100,
    ),
    severityThreshold,
    maxDiffBytes: parseInteger(
      "max-diff-bytes",
      optional(env, "INPUT_MAX_DIFF_BYTES"),
      DEFAULTS.maxDiffBytes,
      1,
      5000000,
    ),
    timeoutSeconds: parseInteger(
      "timeout-seconds",
      optional(env, "INPUT_TIMEOUT_SECONDS"),
      DEFAULTS.timeoutSeconds,
      60,
      3600,
    ),
    // No default: without it the model has no step limit.
    maxSteps: parseOptionalInteger(
      "max-steps",
      optional(env, "INPUT_MAX_STEPS"),
      1,
      1000,
    ),
    dryRun,
    force,
    opencodeVersion,
    reviewerId,
    focus,
    post,
    sinceSha,
    mode,
    prNumber,
    expectedHeadSha,
    allowedDispatchers,
    runAsUser,
    allowShell,
    setupCommand,
    apiBaseUrl,
    apiToken,
    proxyUpstream,
  };
}
