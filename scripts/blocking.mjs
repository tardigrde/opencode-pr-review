/**
 * Which findings stay inline threads and which go into the one summary comment.
 * Mirrors the app's verdict rule: a proven, new, high finding blocks, and a new
 * finding that makes an approval, token, secret or vault write more permissive
 * never defers.
 */
const PERMISSIVE_PATTERNS = [
  /\b(?:without|no)\s+(?:asking|approval|consent|permission)\b/i,
  /\bunapproved\b/i,
  /\b(?:bypass(?:es|ed|ing)?|skip(?:s|ped|ping)?|ignores?|clears?|drops?|omits?)\s+(?:\w+\s+){0,3}(?:approval|permission|guard|check|deny|allow|policy|card|prompt|ignored?[- ]paths?|web access)\b/i,
  /\b(?:approval|permission|deny|allow|policy|card|ignored?[- ]paths?|web access)\b.*\b(?:bypass\w*|skipped|cleared|dropped|ignored|not required|never shown|absent)\b/i,
  /\b(?:more permissive|asks? less|never asks|auto-?(?:approve|allow)|always allow)\b/i,
  /\bweb access\b.*\b(?:off|disabled)\b.*\b(?:loads?|fetches?|requests?)\b/i,
  /\b(?:secret|credential|password|api[- ]?key|oauth|bearer|auth|access|refresh|session|token)\b.*\b(?:leaks?|leaked|leaking|expos(?:e|es|ed|ing)|log(?:s|ged|ging)?|print(?:s|ed|ing)?|sent|saved|stored|data\.json|plaintext|wrong|outside|unredacted|resurrect\w*|permissive|bypass\w*)\b/i,
  /\b(?:leak(?:s|ed|ing)?|expos(?:e|es|ed|ing)|log(?:s|ged|ging)?)\s+(?:a |the )?(?:\w+\s+){0,2}(?:secret|credential|password|token|api[- ]?key)\b/i,
  /\b(?:writ|edit|delet|renam|trash|overwrit|modifi)(?:e|es|ed|ing|s|ten)?\b.*\b(?:without (?:asking|approval)|unapproved|bypass\w*|outside (?:the )?(?:vault|guard|ignore)|ignored?[- ]paths?|wrong (?:target|file|folder)|overwrit\w*)\b/i,
  /\b(?:writ|edit|delet|renam|trash|modifi)(?:e|es|ed|ing|s)?\s+(?:(?:to|into|a|an|the|all|existing)\s+){0,3}(?:vault|notes?|files?|folders?)\b/i,
];

/**
 * @param {{severity?: string, proven?: boolean, title?: string, problem?: string}} finding
 * @returns {boolean}
 */
export function isBlockingFinding(finding) {
  if (/^\s*\[old\]/i.test(finding?.problem ?? "")) return false;
  const highNewProven =
    finding?.severity === "high" && finding?.proven === true;
  if (highNewProven) return true;
  const text = `${finding?.title ?? ""} ${finding?.problem ?? ""}`;
  return PERMISSIVE_PATTERNS.some((pattern) => pattern.test(text));
}
