/**
 * Which findings stay inline threads and which go into the one summary comment.
 * Mirrors the app's verdict rule: a proven, new, high finding blocks, and a
 * finding that makes an approval, token, secret or vault write more permissive
 * never defers.
 */
const PERMISSIVE_PATTERNS = [
  /\bapprov\w*/i,
  /\bpermission\w*/i,
  /\ballow(?:s|ed|ing)?\b/i,
  /\b(?:deny|denied|denies)\b/i,
  /\bbypass\w*/i,
  /\bconsent\b/i,
  /\bunapproved\b/i,
  /\bignored?[- ]paths?\b/i,
  /\bweb access\b/i,
  /\byolo\b/i,
  /\bauto-?(?:approve|allow)\b/i,
  /\bpolicy\b/i,
  /\bsecret\w*/i,
  /\bcredential\w*/i,
  /\bpassword\w*/i,
  /\bapi[- ]?keys?\b/i,
  /\boauth\b/i,
  /\bbearer\b/i,
  /\bsign-?in\b/i,
  /\b(?:auth|access|refresh|session|api)\s+tokens?\b/i,
  /\bvault (?:write|edit|delete|create|rename|move|trash|modify)\b/i,
  /\boverwrit(?:e|es|ing|ten)\b/i,
  /\bunapproved (?:write|edit|delete|tool)\b/i,
  /\bwrong target\b/i,
  /\b(?:writ|edit|delet|renam|trash|modifi)\w* (?:a |the |to |into |outside )?(?:vault|note|file|folder)\b/i,
];

/**
 * @param {{severity?: string, proven?: boolean, title?: string, problem?: string}} finding
 * @returns {boolean}
 */
export function isBlockingFinding(finding) {
  const highNewProven =
    finding?.severity === "high" &&
    finding?.proven === true &&
    !/^\s*\[old\]/i.test(finding?.problem ?? "");
  if (highNewProven) return true;
  const text = `${finding?.title ?? ""} ${finding?.problem ?? ""}`;
  return PERMISSIVE_PATTERNS.some((pattern) => pattern.test(text));
}
