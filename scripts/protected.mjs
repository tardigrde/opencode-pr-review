import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { sanitizeWorkspace } from "./sandbox.mjs";

export class ProtectedModeError extends Error {}

/**
 * @typedef {{
 *   skip?: string,
 *   prNumber?: number,
 *   expectedHeadSha?: string,
 *   dispatch?: boolean,
 *   forkAllowed?: boolean,
 *   trustedSha?: string,
 * }} ProtectedTarget
 */

/**
 * Decide which PR a protected run reviews, from the event alone.
 * Throws for a setup error (wrong event or branch); returns {skip} for a run
 * that has nothing to do.
 * @param {any} event
 * @param {Record<string, string | undefined>} env
 * @param {{prNumber?: number, expectedHeadSha?: string, allowedDispatchers?: string[]}} options
 * @returns {ProtectedTarget}
 */
export function protectedTarget(event, env, options = {}) {
  const eventName = env.GITHUB_EVENT_NAME;
  if (eventName === "pull_request" || eventName === "pull_request_target") {
    throw new ProtectedModeError(
      `protected mode refuses the ${eventName} event; use workflow_run or workflow_dispatch`,
    );
  }
  if (eventName !== "workflow_run" && eventName !== "workflow_dispatch") {
    return {
      skip: `event ${eventName ?? "unknown"} is not workflow_run or workflow_dispatch`,
    };
  }

  const defaultBranch = event?.repository?.default_branch;
  if (typeof defaultBranch !== "string" || !defaultBranch) {
    throw new ProtectedModeError("the event has no default branch");
  }
  if (env.GITHUB_REF !== `refs/heads/${defaultBranch}`) {
    throw new ProtectedModeError(
      `protected mode runs only from the default branch (${defaultBranch}); this run is on ${env.GITHUB_REF ?? "an unknown ref"}`,
    );
  }
  const trustedSha = env.GITHUB_SHA;
  if (!trustedSha || !/^[0-9a-f]{40}$/.test(trustedSha)) {
    throw new ProtectedModeError("GITHUB_SHA is not a commit SHA");
  }

  if (eventName === "workflow_dispatch") {
    if (!options.prNumber) {
      throw new ProtectedModeError(
        "workflow_dispatch needs the pr-number input",
      );
    }
    const actor = env.GITHUB_ACTOR_ID ?? "";
    return {
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha || undefined,
      dispatch: true,
      forkAllowed:
        Boolean(actor) && (options.allowedDispatchers ?? []).includes(actor),
      trustedSha,
    };
  }

  const run = event?.workflow_run;
  if (!run || typeof run !== "object") {
    throw new ProtectedModeError("missing workflow_run payload");
  }
  if (run.event !== "pull_request") {
    return {
      skip: `the triggering run was a ${run.event ?? "unknown"} event, not pull_request`,
    };
  }
  if (run.conclusion !== "success") {
    return {
      skip: `the triggering run did not succeed (${run.conclusion ?? "unknown"})`,
    };
  }
  const repositoryId = event?.repository?.id;
  if (
    !Number.isInteger(repositoryId) ||
    run.head_repository?.id !== repositoryId
  ) {
    return {
      skip: "pull request is from a fork; forks are never reviewed automatically",
    };
  }
  const headSha = run.head_sha;
  if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha)) {
    throw new ProtectedModeError("workflow_run has no head SHA");
  }
  if (options.expectedHeadSha && options.expectedHeadSha !== headSha) {
    return {
      skip: `expected-head-sha ${options.expectedHeadSha} is not the tested head ${headSha}`,
    };
  }

  let prNumber = options.prNumber;
  if (!prNumber) {
    const pulls = Array.isArray(run.pull_requests) ? run.pull_requests : [];
    const matching = pulls.filter((pull) => pull?.head?.sha === headSha);
    if (matching.length !== 1 || !Number.isInteger(matching[0].number)) {
      return {
        skip: `no single pull request for this run (${matching.length} match the head)`,
      };
    }
    prNumber = matching[0].number;
  }

  return {
    prNumber,
    expectedHeadSha: headSha,
    dispatch: false,
    forkAllowed: false,
    trustedSha,
  };
}

/**
 * Check the PR itself, after the API returns it.
 * @param {any} pull
 * @param {ProtectedTarget} target
 * @returns {string | undefined} a skip reason
 */
export function protectedPullSkipReason(pull, target) {
  if (!pull || typeof pull !== "object") return "pull request not found";
  if (pull.state !== "open") return "pull request is not open";
  if (pull.draft !== false) return "pull request is a draft";
  if (pull.user?.type === "Bot") return "pull request author is a bot";
  const headRepo = pull.head?.repo?.id;
  const baseRepo = pull.base?.repo?.id;
  const fork = !Number.isInteger(headRepo) || headRepo !== baseRepo;
  if (fork && !target.forkAllowed) {
    return target.dispatch
      ? "pull request is from a fork and the dispatcher is not in allowed-dispatchers"
      : "pull request is from a fork; forks are never reviewed automatically";
  }
  if (!pull.head?.sha || !pull.base?.sha) return "missing head or base SHA";
  if (target.expectedHeadSha && pull.head.sha !== target.expectedHeadSha) {
    return `head moved from ${target.expectedHeadSha} to ${pull.head.sha}`;
  }
  return undefined;
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{input?: string, allowFail?: boolean}} [options]
 * @returns {string}
 */
function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      input: options.input,
    });
  } catch (error) {
    if (options.allowFail) return "";
    const stderr = String(/** @type {any} */ (error)?.stderr ?? "").trim();
    throw new ProtectedModeError(
      `${command} ${args[0] ?? ""} failed${stderr ? `: ${stderr.slice(-300)}` : ""}`,
    );
  }
}

/**
 * @param {string[]} args
 * @param {{allowFail?: boolean}} [options]
 */
export function sudo(args, options) {
  return run("sudo", ["-n", ...args], options);
}

/**
 * Protected mode needs Linux and passwordless sudo.
 */
export function preflight() {
  if (process.platform !== "linux") {
    throw new ProtectedModeError(
      `protected mode needs a Linux runner (found ${process.platform})`,
    );
  }
  try {
    execFileSync("sudo", ["-n", "true"], { stdio: "ignore" });
  } catch {
    throw new ProtectedModeError(
      "protected mode needs passwordless sudo (GitHub-hosted Ubuntu runners have it)",
    );
  }
}

/**
 * Create the agent user if it does not exist.
 * @param {string} user
 */
export function ensureUser(user) {
  const current = os.userInfo().username;
  if (user === current || user === "root") {
    throw new ProtectedModeError(
      `run-as-user must not be root or the runner user (${current})`,
    );
  }
  try {
    execFileSync("id", ["-u", user], { stdio: "ignore" });
    return;
  } catch {
    // Not there yet.
  }
  sudo(["useradd", "--create-home", "--shell", "/bin/bash", user]);
}

/**
 * Kill every process of the agent user. Safe to call more than once.
 * @param {string} user
 */
export function killUser(user) {
  sudo(["pkill", "-KILL", "-u", user], { allowFail: true });
}

/**
 * Copy the PR into a directory that only the agent user can enter. The runner
 * never runs git in that copy again: PR code (or the agent) can plant hooks
 * or config in its .git.
 * @param {{source: string, user: string, allowShell: boolean}} options
 */
export function createAgentSandbox(options) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "opencode-pr-review-agent-"),
  );
  const dirs = {
    root,
    workspace: path.join(root, "workspace"),
    home: path.join(root, "home"),
    config: path.join(root, "config"),
    data: path.join(root, "data"),
    cache: path.join(root, "cache"),
    configDir: path.join(root, "config-dir"),
  };
  for (const directory of Object.values(dirs))
    fs.mkdirSync(directory, { recursive: true });

  if (options.allowShell) {
    // The agent runs commands and needs the whole checkout, .git included.
    // The checkout holds no credential (checkGitCredentials ran before).
    fs.cpSync(options.source, dirs.workspace, {
      recursive: true,
      verbatimSymlinks: true,
    });
  } else {
    sanitizeWorkspace({ source: options.source, destination: dirs.workspace });
  }

  sudo(["chown", "-R", `${options.user}:`, root]);
  sudo(["chmod", "700", root]);
  return dirs;
}

/**
 * Copy the OpenCode CLI to a place the agent user can read. The install step
 * puts it under RUNNER_TEMP, inside the runner's home, which the agent user
 * cannot enter.
 * @param {string} bin the runner's opencode binary (<prefix>/bin/opencode)
 * @param {{copy: boolean}} options copy is false for a test binary that is
 *   already readable by the agent
 * @returns {{bin: string, cleanup: () => void}}
 */
export function shareCli(bin, options) {
  if (!options.copy) return { bin, cleanup: () => {} };
  const prefix = path.resolve(path.dirname(bin), "..");
  const target = `/opt/opencode-pr-review-cli-${randomBytes(6).toString("hex")}`;
  sudo(["cp", "-a", prefix, target]);
  sudo(["chown", "-R", "root:root", target]);
  sudo(["chmod", "-R", "a+rX,go-w", target]);
  return {
    bin: path.join(target, path.relative(prefix, bin)),
    cleanup: () => sudo(["rm", "-rf", target], { allowFail: true }),
  };
}

/**
 * Arguments that run a command as the agent user in its workspace, with only
 * the given environment.
 * @param {{user: string, cwd: string, env: Record<string, string>, timeoutSeconds: number, command: string[]}} options
 * @returns {string[]} arguments for sudo
 */
export function asUserArgs(options) {
  return [
    "-n",
    "-u",
    options.user,
    "-H",
    "env",
    "-i",
    ...Object.entries(options.env).map(([key, value]) => `${key}=${value}`),
    "sh",
    "-c",
    'cd "$1" && shift && exec "$@"',
    "sh",
    options.cwd,
    "timeout",
    "-s",
    "KILL",
    String(options.timeoutSeconds),
    ...options.command,
  ];
}

/**
 * Run the caller's setup command (for example a dependency install) as the
 * agent user. It runs before the proxy starts, with no key and no token.
 * @param {{user: string, sandbox: ReturnType<typeof createAgentSandbox>, command: string, timeoutSeconds?: number}} options
 */
export function runSetupCommand(options) {
  const args = asUserArgs({
    user: options.user,
    cwd: options.sandbox.workspace,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: options.sandbox.home,
      LANG: process.env.LANG ?? "C.UTF-8",
      CI: "1",
    },
    timeoutSeconds: options.timeoutSeconds ?? 900,
    command: ["bash", "-c", options.command],
  });
  try {
    execFileSync("sudo", args, { stdio: ["ignore", "inherit", "inherit"] });
  } catch (error) {
    const status = /** @type {any} */ (error)?.status;
    throw new ProtectedModeError(
      `setup-command failed (exit ${status ?? "unknown"})`,
    );
  } finally {
    // Setup may leave a daemon behind; it must not live on to the model run.
    killUser(options.user);
  }
}

/**
 * @param {string} root
 */
export function removeAgentSandbox(root) {
  sudo(["rm", "-rf", root], { allowFail: true });
}
