/**
 * Compare two strings without leaking length or prefix information through
 * early returns. Both inputs are walked in full; mismatched lengths still set
 * the differing bit so the result is only false when they are equal.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}
