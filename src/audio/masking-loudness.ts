// Ungated K-weighted loudness at caller-selected endpoints. integratedLufs
// exposes only a gated aggregate, which cannot be inverted for short-term LUFS.
// Keep the same two rate-dependent biquads as loudness.ts. Sum disjoint
// segments once so overlapping 3 s contexts don't need repeated filtering.
export function shortTermAtEnds(
  pcm: readonly Float64Array[],
  rate: number,
  ends: number[],
) {
  const length = 3 * rate;
  const cuts = [
    ...new Set(
      ends.filter((end) => end >= length).flatMap((end) => [end - length, end]),
    ),
  ].sort((a, b) => a - b);
  if (!cuts.length) return ends.map(() => null);

  const k = Math.tan((Math.PI * 1681.974450955533) / rate);
  const v = 10 ** (3.999843853973347 / 20);
  const s = k / 0.7071752369554196;
  const b = v ** 0.4996667741545416 * s;
  const d = 1 + s + k * k;
  const h = Math.tan((Math.PI * 38.13547087602444) / rate);
  const r = h / 0.5003270373238773;
  const e = 1 + r + h * h;
  const b0 = (v + b + k * k) / d,
    b1 = (2 * (k * k - v)) / d,
    b2 = (v - b + k * k) / d;
  const a1 = (2 * (k * k - 1)) / d,
    a2 = (1 - s + k * k) / d;
  const c1 = (2 * (h * h - 1)) / e,
    c2 = (1 - r + h * h) / e;
  const energies = new Float64Array(cuts.length);
  for (const channel of pcm) {
    let i = 0,
      x1 = 0,
      x2 = 0,
      y1 = 0,
      y2 = 0;
    for (const [j, end] of cuts.entries()) {
      let power = 0;
      for (; i < end; i++) {
        const x = channel[i]!;
        const shelf = b0 * x + x1;
        x1 = b1 * x - a1 * shelf + x2;
        x2 = b2 * x - a2 * shelf;
        const weighted = shelf + y1;
        y1 = y2 - 2 * shelf - c1 * weighted;
        y2 = shelf - c2 * weighted;
        power += weighted * weighted;
      }
      energies[j] = energies[j]! + power;
    }
  }
  return ends.map((end) => {
    if (end < length) return null;
    let total = 0;
    for (let i = cuts.indexOf(end - length) + 1; i <= cuts.indexOf(end); i++)
      total += energies[i]!;
    return total > 0 ? -0.691 + 10 * Math.log10(total / length) : null;
  });
}
