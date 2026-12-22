/** Reads the audio track language from the `mdhd` atom of an MP4 header (a range request of the first bytes). */

function u32(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
}

/** Packed ISO-639-2/T code (three 5-bit letters). Returns null for 0 or `und`. */
function unpackLanguage(packed: number): string | null {
  const letters = [10, 5, 0].map((shift) => String.fromCharCode(((packed >> shift) & 31) + 0x60));
  const code = letters.join('');
  return packed === 0 || code === 'und' || !/^[a-z]{3}$/.test(code) ? null : code;
}

/**
 * Language of the first `soun` track whose `mdhd` lies inside `bytes`. Returns null when the header is cut off
 * before the audio track, or when the track carries no language (undetermined), which is common.
 */
export function mp4AudioLanguage(bytes: Uint8Array): string | null {
  function walk(start: number, end: number): string | null | undefined {
    let offset = start;
    while (offset + 8 <= end) {
      let size = u32(bytes, offset);
      const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      let header = 8;
      if (size === 1) {
        size = u32(bytes, offset + 12); // 64-bit size: the low word is enough for headers
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header) return undefined;
      const boxEnd = Math.min(offset + size, end);
      if (type === 'moov' || type === 'mdia') {
        const inner = walk(offset + header, boxEnd);
        if (inner !== undefined) return inner;
      } else if (type === 'trak') {
        const result = trak(offset + header, boxEnd);
        if (result !== undefined) return result;
      }
      offset += size;
    }
    return undefined;
  }

  /** Returns the language of an audio trak, null for an audio trak without one, undefined for other traks. */
  function trak(start: number, end: number): string | null | undefined {
    let language: string | null = null;
    let handler = '';
    const scan = (from: number, to: number) => {
      let offset = from;
      while (offset + 8 <= to) {
        const size = u32(bytes, offset);
        const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
        if (size < 8) return;
        if (type === 'mdia') scan(offset + 8, Math.min(offset + size, to));
        else if (type === 'mdhd' && offset + 28 <= to) {
          const version = bytes[offset + 8];
          const at = offset + 8 + 4 + (version === 1 ? 8 + 8 + 4 + 8 : 4 + 4 + 4 + 4);
          if (at + 2 <= bytes.length) language = unpackLanguage((bytes[at]! << 8) | bytes[at + 1]!);
        } else if (type === 'hdlr' && offset + 20 <= to) {
          handler = String.fromCharCode(...bytes.subarray(offset + 16, offset + 20));
        }
        offset += size;
      }
    };
    scan(start, end);
    return handler === 'soun' ? language : undefined;
  }

  const result = walk(0, bytes.length);
  return result ?? null;
}
