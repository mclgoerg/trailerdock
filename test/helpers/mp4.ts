/** Minimal MP4: moov > trak > mdia > (mdhd, hdlr soun). */
export function syntheticMp4(code: string): Uint8Array {
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const box = (type: string, payload: number[]) => [
    ...u32(8 + payload.length),
    ...[...type].map((c) => c.charCodeAt(0)),
    ...payload,
  ];
  const packed =
    code === 'und' ? 0x55c4 : [...code].reduce((acc, c) => (acc << 5) | (c.charCodeAt(0) - 0x60), 0);
  const mdhd = box('mdhd', [
    0,
    0,
    0,
    0,
    ...u32(0),
    ...u32(0),
    ...u32(1000),
    ...u32(0),
    (packed >> 8) & 255,
    packed & 255,
    0,
    0,
  ]);
  const hdlr = box('hdlr', [
    0,
    0,
    0,
    0,
    ...u32(0),
    ...[...'soun'].map((c) => c.charCodeAt(0)),
    ...new Array(12).fill(0),
  ]);
  return Uint8Array.from(box('moov', box('trak', box('mdia', [...mdhd, ...hdlr]))));
}
