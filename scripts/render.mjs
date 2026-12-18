export const SEVERITY_LABEL = { high: "High", medium: "Medium", low: "Low" };

/**
 * Keep model text as plain Markdown: no HTML, images, links, or mentions.
 * @param {string} value
 * @returns {string}
 */
export function sanitizeInline(value) {
  // GitHub does not decode entities or backslash escapes inside code spans,
  // and mentions or links do not act there. Keep single-backtick spans as is.
  return String(value ?? "")
    .split(/(?<![`\\])(`[^`\n]+`)(?!`)/)
    .map((part, index) => (index % 2 === 1 ? part : sanitizePlain(part)))
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * @param {string} value
 * @returns {string}
 */
function sanitizePlain(value) {
  let text = value;
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/<[^>]*>/g, "");
  text = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  text = text.replace(/@/g, "@\u200b");
  // Escape backticks and backslashes too, so a stray one cannot open a span.
  text = text.replace(/([\\`*_[\]()#|~!])/g, "\\$1");
  return text;
}

/**
 * @param {string} value
 * @param {number} limit
 * @returns {string}
 */
function cap(value, limit) {
  if (value.length <= limit) return value;
  const slice = value.slice(0, Math.max(0, limit - 1));
  const boundary = slice.lastIndexOf(" ");
  let cut = (
    boundary > limit * 0.6 ? slice.slice(0, boundary) : slice
  ).trimEnd();
  // Plain text has its backticks escaped, so an odd count of unescaped
  // backticks means the cut left a code span open. Drop that span.
  const ticks = [...cut.matchAll(/(?<!\\)`/g)];
  if (ticks.length % 2 === 1) cut = cut.slice(0, ticks.at(-1).index).trimEnd();
  return `${cut}…`;
}

export const DEFAULT_REVIEWER = "default";

/**
 * @param {{
 *   severity: string,
 *   title: string,
 *   problem: string,
 *   fix: string,
 *   proof?: {command: string, output: string},
 * }} finding
 * @param {string} [reviewerId]
 * @returns {string}
 */
export function renderComment(finding, reviewerId = DEFAULT_REVIEWER) {
  const parts = [
    `**${SEVERITY_LABEL[finding.severity]} — ${sanitizeInline(finding.title)}**`,
    sanitizeInline(finding.problem),
    `**Fix:** ${sanitizeInline(finding.fix)}`,
  ];
  if (finding.proof) {
    parts.push(
      `**Proof:** ${sanitizeInline(finding.proof.command)} → ${sanitizeInline(finding.proof.output)}`,
    );
  }
  const body = cap(parts.join("\n\n"), finding.proof ? 1600 : 1000);
  return reviewerId === DEFAULT_REVIEWER
    ? body
    : `${body}\n\nReviewer: \`${reviewerId}\``;
}

/**
 * @param {Record<string, number>} omitted
 * @returns {string}
 */
export function formatOmitted(omitted) {
  const labels = [
    ["invalidAnchor", "invalid anchor"],
    ["invalidData", "invalid data"],
    ["duplicate", "duplicate"],
    ["belowThreshold", "below threshold"],
    ["overLimit", "over limit"],
  ];
  const parts = labels
    .filter(([key]) => omitted[key] > 0)
    .map(([key, label]) => `${omitted[key]} ${label}`);
  if (parts.length === 0) return "";
  const total = parts.reduce((sum, part) => sum + Number.parseInt(part, 10), 0);
  return `${total} finding${total === 1 ? "" : "s"} omitted (${parts.join(", ")}).`;
}

/**
 * The default reviewer keeps the old marker, so existing reviews still match.
 * @param {string} headSha
 * @param {string} baseSha
 * @param {string} [reviewerId]
 * @returns {string}
 */
export function marker(headSha, baseSha, reviewerId = DEFAULT_REVIEWER) {
  const reviewer =
    reviewerId === DEFAULT_REVIEWER ? "" : ` reviewer=${reviewerId}`;
  return `<!-- opencode-pr-review:v2 head=${headSha} base=${baseSha}${reviewer} -->`;
}

/**
 * @param {string} line
 * @returns {{headSha: string, baseSha: string, reviewerId: string} | undefined}
 */
export function parseMarker(line) {
  const match =
    /^<!-- opencode-pr-review:v2 head=([0-9a-f]+) base=([0-9a-f]+)(?: reviewer=([A-Za-z0-9._-]+))? -->$/.exec(
      line,
    );
  if (!match) return undefined;
  return {
    headSha: match[1],
    baseSha: match[2],
    reviewerId: match[3] ?? DEFAULT_REVIEWER,
  };
}

/**
 * A non-blocking finding rendered for the one summary comment, with its location.
 * @param {any} finding
 * @param {string} [reviewerId]
 * @returns {string}
 */
export function renderNote(finding, reviewerId = DEFAULT_REVIEWER) {
  return `\`${sanitizeInline(finding.path)}:${finding.line}\`\n\n${renderComment(finding, reviewerId)}`;
}

/**
 * @param {{
 *   findings: Array<{severity: string}>,
 *   omitted: Record<string, number>,
 *   truncated: number,
 *   headSha: string,
 *   baseSha: string,
 *   noAddedLines?: boolean,
 *   reviewerId?: string,
 *   sinceSha?: string,
 *   posted?: boolean,
 *   stepLimit?: number,
 *   inlineCount?: number,
 *   notes?: string[],
 * }} options
 * @returns {string}
 */
export function renderSummary(options) {
  const counts = { high: 0, medium: 0, low: 0 };
  for (const finding of options.findings) counts[finding.severity] += 1;
  const parts = ["high", "medium", "low"]
    .filter((severity) => counts[severity] > 0)
    .map((severity) => `${counts[severity]} ${severity}`);
  const notes = options.notes ?? [];
  const inlineCount = options.inlineCount ?? options.findings.length;

  const reviewerId = options.reviewerId ?? DEFAULT_REVIEWER;
  const lines = [
    reviewerId === DEFAULT_REVIEWER
      ? "## OpenCode review"
      : `## OpenCode review: ${reviewerId}`,
  ];
  if (parts.length > 0) {
    if (options.posted === false) {
      lines.push(`${parts.join(", ")}. Details are in the findings file.`);
    } else if (inlineCount > 0 && notes.length > 0) {
      lines.push(
        `${parts.join(", ")}. Blocking findings are inline; notes are below.`,
      );
    } else if (notes.length > 0) {
      lines.push(`${parts.join(", ")}. See the notes below.`);
    } else {
      lines.push(`${parts.join(", ")}. See inline comments.`);
    }
  } else {
    lines.push("No actionable findings in this pass.");
  }
  if (notes.length > 0) {
    // GitHub rejects a review body over 65,536 characters. Keep the summary
    // well inside that and point to the findings file for the rest.
    const limit = 60_000;
    const kept = [];
    let size = 0;
    for (const note of notes) {
      if (size + note.length > limit) break;
      kept.push(note);
      size += note.length;
    }
    const dropped = notes.length - kept.length;
    lines.push("### Notes");
    if (kept.length > 0) lines.push(...kept);
    if (dropped > 0)
      lines.push(
        `${dropped} more note${dropped === 1 ? "" : "s"} in the findings file.`,
      );
  }
  if (options.noAddedLines) lines.push("No added lines to review.");
  if (options.stepLimit) {
    lines.push(
      `The model reached the limit of ${options.stepLimit} steps and answered without more checks. This review may be incomplete.`,
    );
  }
  if (options.sinceSha) {
    lines.push(
      `Incremental review of changes since \`${options.sinceSha.slice(0, 12)}\`.`,
    );
  }

  const omitted = formatOmitted(options.omitted);
  if (omitted) lines.push(omitted);
  if (options.truncated > 0) {
    lines.push(
      `${options.truncated} finding${options.truncated === 1 ? "" : "s"} truncated.`,
    );
  }
  lines.push(marker(options.headSha, options.baseSha, reviewerId));
  return lines.join("\n\n");
}
