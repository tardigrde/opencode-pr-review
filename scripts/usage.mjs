/**
 * @typedef {{
 *   steps: number,
 *   input: number,
 *   output: number,
 *   reasoning: number,
 *   cacheRead: number,
 *   cacheWrite: number,
 *   cost: number,
 *   tools: Record<string, number>,
 * }} Usage
 */

/**
 * @returns {Usage}
 */
export function emptyUsage() {
  return {
    steps: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    tools: {},
  };
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/**
 * Sum token and cost fields from every step_finish event.
 * @param {string} stdout
 * @returns {Usage}
 */
export function parseUsage(stdout) {
  const usage = emptyUsage();
  // A Map, so a tool named "constructor" or "__proto__" counts like any other.
  /** @type {Map<string, number>} */
  const tools = new Map();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      event?.type === "tool_use" &&
      typeof event.part?.tool === "string" &&
      /^[\w.-]{1,40}$/.test(event.part.tool)
    ) {
      tools.set(event.part.tool, (tools.get(event.part.tool) ?? 0) + 1);
      continue;
    }
    if (event?.type !== "step_finish" || typeof event.part !== "object")
      continue;
    const tokens = event.part?.tokens;
    usage.steps += 1;
    usage.cost += count(event.part?.cost);
    if (!tokens || typeof tokens !== "object") continue;
    usage.input += count(tokens.input);
    usage.output += count(tokens.output);
    usage.reasoning += count(tokens.reasoning);
    usage.cacheRead += count(tokens.cache?.read);
    usage.cacheWrite += count(tokens.cache?.write);
  }
  usage.tools = Object.fromEntries(tools);
  return usage;
}

/**
 * @param {Usage} usage
 * @param {number} [durationSeconds]
 * @returns {string}
 */
export function formatUsageLine(usage, durationSeconds) {
  const parts = [
    `${usage.steps} steps`,
    `${usage.input} input tokens`,
    `${usage.output} output tokens`,
    `${usage.reasoning} reasoning tokens`,
    `${usage.cacheRead} cache read`,
    `${usage.cacheWrite} cache write`,
  ];
  if (usage.cost > 0) parts.push(`cost ${usage.cost}`);
  if (durationSeconds !== undefined) parts.push(`${durationSeconds}s`);
  return `opencode-pr-review: usage: ${parts.join(", ")}`;
}

/**
 * @typedef {{files: number, added: number, removed: number, bytes: number}} DiffStats
 */

/**
 * Why the model run ended.
 * - `completed`: the model answered by itself.
 * - `step-limit`: the `max-steps` limit made the model answer without tools.
 * - `timeout`: the run hit `timeout-seconds` and was killed.
 * - `error`: the CLI failed.
 * @param {{usage: Usage, maxSteps?: number, failure?: "timeout" | "error"}} options
 * @returns {"completed" | "step-limit" | "timeout" | "error"}
 */
export function stopReason(options) {
  if (options.failure) return options.failure;
  if (options.maxSteps && options.usage.steps >= options.maxSteps) {
    return "step-limit";
  }
  return "completed";
}

/**
 * @param {Record<string, number>} tools
 * @returns {string}
 */
export function formatTools(tools) {
  const entries = Object.entries(tools).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  return entries.length === 0
    ? "none"
    : entries.map(([name, calls]) => `${name} ${calls}`).join(", ");
}

/**
 * @param {DiffStats} diff
 * @returns {string}
 */
function formatDiff(diff) {
  return `${diff.files} files, +${diff.added} -${diff.removed}, ${diff.bytes} bytes`;
}

/**
 * @param {{
 *   usage: Usage,
 *   stopReason: string,
 *   diff?: DiffStats,
 *   setupSeconds?: number,
 *   modelSeconds?: number,
 * }} options
 * @returns {string}
 */
export function formatRunLine(options) {
  const parts = [`stop reason ${options.stopReason}`];
  if (options.diff) parts.push(`diff ${formatDiff(options.diff)}`);
  parts.push(`tools ${formatTools(options.usage.tools)}`);
  if (options.setupSeconds !== undefined) {
    parts.push(`setup ${options.setupSeconds}s`);
  }
  if (options.modelSeconds !== undefined) {
    parts.push(`model ${options.modelSeconds}s`);
  }
  return `opencode-pr-review: run: ${parts.join(", ")}`;
}

/**
 * @param {{
 *   model: string,
 *   usage: Usage,
 *   durationSeconds: number,
 *   stopReason?: string,
 *   diff?: DiffStats,
 *   setupSeconds?: number,
 *   maxSteps?: number,
 * }} options
 * @returns {string}
 */
export function renderUsageSummary(options) {
  const { usage } = options;
  const rows = [
    ["Model", options.model],
    [
      "Steps",
      options.maxSteps ? `${usage.steps} of ${options.maxSteps}` : usage.steps,
    ],
    ["Input tokens", usage.input],
    ["Output tokens", usage.output],
    ["Reasoning tokens", usage.reasoning],
    ["Cache read tokens", usage.cacheRead],
    ["Cache write tokens", usage.cacheWrite],
    ["Cost", usage.cost],
    ["Duration (seconds)", options.durationSeconds],
  ];
  if (options.stopReason) rows.push(["Stop reason", options.stopReason]);
  if (options.diff) rows.push(["Diff", formatDiff(options.diff)]);
  rows.push(["Tool calls", formatTools(usage.tools)]);
  if (options.setupSeconds !== undefined) {
    rows.push(["Setup command (seconds)", options.setupSeconds]);
  }
  return [
    "### OpenCode review usage",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    ...rows.map(([name, value]) => `| ${name} | ${value} |`),
    "",
  ].join("\n");
}
