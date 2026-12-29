type Sample = number | null;

function finite(value: Sample): value is number {
  return value !== null && Number.isFinite(value);
}

function checked(value: Sample | undefined): Sample {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// Subtract before scaling to retain small differences on a large offset.
// If the range itself overflows, scale around zero instead.
function axis(values: readonly number[]) {
  let low = Infinity;
  let high = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value)) return null;
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  const span = high - low;
  const magnitude = Math.max(Math.abs(low), Math.abs(high));
  if (span <= 8 * Number.EPSILON * magnitude) return null;
  const origin = Number.isFinite(span) ? low : 0;
  const scale = Number.isFinite(span) ? span : magnitude;
  let sum = 0;
  for (const value of values) sum += (value - origin) / scale;
  return { origin, scale, mean: sum / values.length };
}

function linearFit(x: readonly number[], y: readonly number[]) {
  if (x.length !== y.length || x.length < 2) return null;
  const a = axis(x);
  if (!a) return null;
  const b = axis(y);
  if (!b) {
    // A constant response has a horizontal fit, but undefined correlation.
    return Number.isFinite(y[0]) && y.every((v) => v === y[0])
      ? { slope: 0, coefficient: null }
      : null;
  }
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (let i = 0; i < x.length; i++) {
    const dx = (x[i]! - a.origin) / a.scale - a.mean;
    const dy = (y[i]! - b.origin) / b.scale - b.mean;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
  }
  const r = xy / Math.sqrt(xx * yy);
  const ratio = b.scale / a.scale;
  const slope =
    ratio === Infinity || ratio === 0
      ? ((xy / xx) * b.scale) / a.scale
      : (xy / xx) * ratio;
  return {
    slope: checked(slope),
    coefficient: Number.isFinite(r) ? Math.min(1, Math.max(-1, r)) : null,
  };
}

/** Complete, aligned observations only. Reject spread within rounding noise. */
export function pearson(x: readonly number[], y: readonly number[]): Sample {
  return linearFit(x, y)?.coefficient ?? null;
}

// Sort once per series. Dense integer codes let each lag re-rank only the
// surviving pairs in linear time, even when deletion changes the tie sizes.
function encode(values: readonly Sample[]) {
  const distinct = [...new Set(values.filter(finite))].sort((a, b) => a - b);
  const codes = new Map(distinct.map((v, i) => [v, i]));
  return values.map((v) => (finite(v) ? codes.get(v)! : null));
}

function midranks(codes: number[], counts: Float64Array) {
  counts.fill(0);
  for (const code of codes) counts[code]!++;
  let before = 0;
  for (let i = 0; i < counts.length; i++) {
    const size = counts[i]!;
    counts[i] = before + (size + 1) / 2;
    before += size;
  }
  for (let i = 0; i < codes.length; i++) codes[i] = counts[codes[i]!]!;
}

type Series = { name: string; values: readonly Sample[] };
type Options = {
  method: "pearson" | "spearman";
  maxLag: number;
  minPairs: number;
};
type Peak = { lag: number; coefficient: number; n: number };

function correlate(x: Series, y: Series, options: Options) {
  const size = x.values.length;
  const limit = Math.min(options.maxLag, size - 1);
  const counts = options.method === "spearman" ? new Float64Array(size) : null;
  const left: number[] = [];
  const right: number[] = [];
  const candidates: Peak[] = [];
  let maxPairs = 0;
  let coefficient: Sample = null;
  let n = 0;
  for (let lag = -limit; lag <= limit; lag++) {
    left.length = right.length = 0;
    const end = Math.min(size, size - lag);
    for (let i = Math.max(0, -lag); i < end; i++) {
      const a = x.values[i]!;
      const b = y.values[i + lag]!;
      if (finite(a) && finite(b)) {
        left.push(a);
        right.push(b);
      }
    }
    const pairs = left.length;
    if (lag === 0) n = pairs;
    maxPairs = Math.max(maxPairs, pairs);
    if (pairs < options.minPairs) continue;
    if (counts) {
      midranks(left, counts);
      midranks(right, counts);
    }
    const r = pearson(left, right);
    if (lag === 0) coefficient = r;
    if (r !== null)
      candidates.push({ lag: lag || 0, n: pairs, coefficient: r });
  }

  // A short, perfectly correlated tail should not beat a well-supported fit.
  const minOverlapPairs = Math.max(options.minPairs, Math.ceil(maxPairs / 2));
  let best: Peak | null = null;
  for (const candidate of candidates) {
    if (candidate.n < minOverlapPairs) continue;
    const gain =
      Math.abs(candidate.coefficient) - Math.abs(best?.coefficient ?? 0);
    if (
      !best ||
      gain > 1e-12 ||
      (Math.abs(gain) <= 1e-12 && Math.abs(candidate.lag) < Math.abs(best.lag))
    ) {
      best = candidate;
    }
  }
  return { x: x.name, y: y.name, coefficient, n, minOverlapPairs, best };
}

/**
 * Positive lag pairs x[i] with a later y[i + lag]. The unshifted coefficient
 * needs minPairs. Peak candidates also need half the largest observed overlap.
 */
export function analyzeCorrelations(
  series: readonly Series[],
  options: Options,
): Record<string, unknown>[] {
  const prepared =
    options.method === "spearman"
      ? series.map(({ name, values }) => ({ name, values: encode(values) }))
      : series;
  const results = [];
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      results.push(correlate(prepared[i]!, prepared[j]!, options));
    }
  }
  return results;
}

type Measurement = { value: number; metrics: Record<string, Sample> };
type Point = { value: number; metricValue: number };

function difference(value: Sample, baseline: Sample): Sample {
  return value !== null && baseline !== null ? checked(value - baseline) : null;
}

function secant(a: Point, b: Point): Sample {
  const dx = b.value - a.value;
  const dy = b.metricValue - a.metricValue;
  if (dx === 0) return null;
  if (Number.isFinite(dx) && Number.isFinite(dy)) return checked(dy / dx);
  // Common rescaling can keep the quotient finite even when a delta overflows.
  return checked(
    (b.metricValue / 2 - a.metricValue / 2) / (b.value / 2 - a.value / 2),
  );
}

/** Ordinary least squares with intercept over all finite points, including baseline. */
export function parameterSensitivity(
  baseline: Measurement,
  variants: readonly Measurement[],
): Record<string, unknown>[] {
  const baselineValue = checked(baseline.value);
  return Object.keys(baseline.metrics).map((metric) => {
    const baselineMetric = checked(baseline.metrics[metric]);
    const center =
      baselineValue !== null && baselineMetric !== null
        ? { value: baselineValue, metricValue: baselineMetric }
        : null;
    const points: Point[] = center ? [center] : [];
    let lower: Point | null = null;
    let upper: Point | null = null;
    const differences = [];
    for (const variant of variants) {
      const value = checked(variant.value);
      const metricValue = checked(variant.metrics[metric]);
      const point =
        value !== null && metricValue !== null ? { value, metricValue } : null;
      if (point) {
        points.push(point);
        if (baselineValue !== null) {
          if (
            point.value < baselineValue &&
            (!lower || point.value > lower.value)
          )
            lower = point;
          if (
            point.value > baselineValue &&
            (!upper || point.value < upper.value)
          )
            upper = point;
        }
      }
      differences.push({
        value,
        metricValue,
        deltaValue: difference(value, baselineValue),
        deltaMetric: difference(metricValue, baselineMetric),
        slope: point && center ? secant(center, point) : null,
      });
    }
    const fit = linearFit(
      points.map((p) => p.value),
      points.map((p) => p.metricValue),
    );
    const first = lower ?? center;
    const last = upper ?? center;
    const supported = first && last && first !== last;
    return {
      metric,
      baselineValue,
      baselineMetric,
      differences,
      n: points.length,
      slope: fit?.slope ?? null,
      rSquared: fit?.coefficient != null ? fit.coefficient ** 2 : null,
      localSlope: supported ? secant(first, last) : null,
      localSupport: supported ? [first.value, last.value] : null,
    };
  });
}
