/** Deterministic avatar hue (0–359) from a profile id: the same profile always gets the same colour. */
export function avatarHue(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 360;
}

/** Up to two letters or digits: first characters of the first two words, else the first two. Punctuation is skipped. */
export function initials(name: string): string {
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  const chars =
    words.length > 1
      ? [words[0]!, words[1]!].map((w) => Array.from(w)[0]!)
      : Array.from(words[0] ?? '?').slice(0, 2);
  return chars.join('').toUpperCase();
}
