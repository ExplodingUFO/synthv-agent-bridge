import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeCorrelations,
  parameterSensitivity,
  pearson,
} from "../src/audio/statistics.js";

function close(actual: unknown, expected: number) {
  assert.ok(
    typeof actual === "number" && Math.abs(actual - expected) < 1e-12,
    `${actual} should be close to ${expected}`,
  );
}

test("Pearson rejects insufficient, unaligned, non-finite and constant input", () => {
  const x = [1, 2, 3];
  for (const y of [
    [],
    [1],
    [1, 2],
    [1, 1, 1],
    [1, 1, 1 + Number.EPSILON],
    [1, Infinity, 2],
    [NaN, 1, 2],
  ]) {
    assert.equal(pearson(x, y), null);
    assert.equal(pearson(y, x), null);
  }
  assert.equal(pearson([1], [1]), null);
  assert.equal(pearson([2, 1], [1, 2]), -1);
});

test("Pearson preserves offsets and extreme scales without squaring raw values", () => {
  const max = Number.MAX_VALUE;
  close(pearson([-max, 0, max], [3e-300, 2e-300, 1e-300]), -1);
  close(pearson([1e14, 1e14 + 1, 1e14 + 3], [1, 2, 4]), 1);
  close(pearson([1, 2, 3, 4], [2, 1, 4, 3]), 0.6);
  close(pearson([1, 2, 3], [1, 0, 1]), 0);
});

const search = { method: "pearson", minPairs: 3, maxLag: 4 } as const;

test("each unordered pair appears once, retaining sign and direction of delay", () => {
  const x = { name: "first", values: [2, 5, 1, 3, 4, null, null] };
  const y = { name: "later", values: [null, null, -2, -5, -1, -3, -4] };
  const flat = { name: "flat", values: Array(7).fill(8) };
  const rows = analyzeCorrelations([x, y, flat], search);
  assert.deepEqual(
    rows.map(({ x, y }) => [x, y]),
    [
      ["first", "later"],
      ["first", "flat"],
      ["later", "flat"],
    ],
  );
  assert.equal(rows[0]!.n, 3);
  // Centered zero-lag pairs, scaled by 3: [-5, 1, 4] and [2, -7, 5].
  close(rows[0]!.coefficient, 1 / Math.sqrt(364));
  assert.deepEqual(rows[0]!.best, { coefficient: -1, lag: 2, n: 5 });
  assert.equal(rows[1]!.best, null);
  assert.equal(rows[1]!.coefficient, null);
  assert.deepEqual(analyzeCorrelations([y, x], search)[0]!.best, {
    coefficient: -1,
    lag: -2,
    n: 5,
  });
});

test("Spearman computes midranks within the surviving pairs at each lag", () => {
  const x = Object.freeze([1, 2, 2, 4, 3, NaN, null]);
  const y = Object.freeze([4, 1, 1, 2, null, 3, Infinity]);
  const [row] = analyzeCorrelations(
    [
      { name: "a", values: x },
      { name: "b", values: y },
    ],
    { method: "spearman", minPairs: 4, maxLag: 0 },
  );
  // Surviving ranks are (1, 2.5, 2.5, 4) and (4, 1.5, 1.5, 3).
  close(row!.coefficient, -1 / 3);
  assert.equal(row!.n, 4);
  const [shifted] = analyzeCorrelations(
    [
      { name: "a", values: [1, 2, 2, 4, 3, 9] },
      { name: "b", values: [5, 1, 10, 10, 100, null] },
    ],
    { method: "spearman", minPairs: 4, maxLag: 2 },
  );
  assert.deepEqual(shifted!.best, { coefficient: 1, lag: 1, n: 4 });
});

test("insufficient zero-lag overlap retains n and can still yield a supported peak", () => {
  const series = [
    { name: "a", values: [1, 3, 2, null, null] },
    { name: "b", values: [null, null, 1, 3, 2] },
  ];
  const [row] = analyzeCorrelations(series, search);
  assert.equal(row!.coefficient, null);
  assert.equal(row!.n, 1);
  assert.deepEqual(row!.best, { coefficient: 1, lag: 2, n: 3 });
  assert.equal(
    analyzeCorrelations(series, { ...search, minPairs: 4 })[0]!.best,
    null,
  );
});

test("best lag favors smaller magnitude and excludes short perfect tails", () => {
  const series = ["a", "b"].map((name) => ({
    name,
    values: [1, 2, 3, 4, 5, 6],
  }));
  assert.deepEqual(analyzeCorrelations(series, search)[0]!.best, {
    lag: 0,
    coefficient: 1,
    n: 6,
  });
  const [row] = analyzeCorrelations(
    [
      { name: "a", values: [1, 4, 2, 8, 0, 3, 9, 5, 7] },
      { name: "b", values: [9, 0, 2, 1, 4, 5, 1, 4, 2] },
    ],
    { ...search, maxLag: 64 },
  );
  assert.equal(row!.minOverlapPairs, 5);
  const best = row!.best as { n: number; coefficient: number };
  assert.ok(best.n >= 5 && Math.abs(best.coefficient) < 1);
});

function measurement(value: number, response: number | null) {
  return { value, metrics: { response } };
}

test("sensitivity reports baseline differences, intercept fit and nearest brackets", () => {
  const [row] = parameterSensitivity(measurement(0, 0), [
    measurement(2, 6),
    measurement(-2, 2),
    measurement(1, 2),
    measurement(-1, 0),
  ]);
  assert.equal(row!.metric, "response");
  assert.equal(row!.n, 5);
  close(row!.slope, 1);
  close(row!.rSquared, 5 / 12);
  assert.deepEqual(row!.localSupport, [-1, 1]);
  assert.equal(row!.localSlope, 1);
  assert.deepEqual((row!.differences as unknown[])[1], {
    value: -2,
    metricValue: 2,
    deltaValue: -2,
    deltaMetric: 2,
    slope: -1,
  });
});

test("support is per metric and skips missing neighbors for one-sided differences", () => {
  const [a, b] = parameterSensitivity({ value: 10, metrics: { a: 2, b: 4 } }, [
    { value: 14, metrics: { a: 22, b: null } },
    { value: 12, metrics: { a: 8, b: null } },
    { value: 11, metrics: { a: null, b: NaN } },
    { value: 9, metrics: { a: null, b: 4 } },
  ]);
  assert.equal(a!.n, 3);
  assert.deepEqual(a!.localSupport, [10, 12]);
  assert.equal(a!.localSlope, 3);
  close(a!.slope, 5);
  assert.equal(b!.n, 2);
  assert.deepEqual(b!.localSupport, [9, 10]);
  assert.equal(b!.localSlope, 0);
  assert.equal(b!.slope, 0);
  assert.equal(b!.rSquared, null);
});

test("missing baseline permits independent regression and two-sided support only", () => {
  const baseline = measurement(1, null);
  const [row] = parameterSensitivity(baseline, [
    measurement(0, 4),
    measurement(3, 1),
  ]);
  assert.equal(row!.n, 2);
  assert.equal(row!.localSlope, -1);
  assert.equal(row!.slope, -1);
  assert.equal(row!.rSquared, 1);
  assert.deepEqual((row!.differences as unknown[])[0], {
    value: 0,
    metricValue: 4,
    deltaValue: -1,
    deltaMetric: null,
    slope: null,
  });
  const [single] = parameterSensitivity(baseline, [measurement(0, 4)]);
  for (const key of ["slope", "rSquared", "localSlope", "localSupport"]) {
    assert.equal(single![key], null);
  }
});

test("sensitivity remains finite at extreme scales and sanitizes invalid inputs", () => {
  const max = Number.MAX_VALUE;
  const rows = parameterSensitivity(measurement(-max, max), [
    measurement(max, -max),
    measurement(Infinity, NaN),
  ]);
  assert.equal(rows[0]!.slope, -1);
  assert.equal(rows[0]!.localSlope, -1);
  assert.deepEqual((rows[0]!.differences as unknown[])[0], {
    value: max,
    metricValue: -max,
    deltaValue: null,
    deltaMetric: null,
    slope: -1,
  });
  const overflow = parameterSensitivity(measurement(0, 0), [
    measurement(1e-300, 1e300),
  ]);
  assert.equal(overflow[0]!.slope, null);
  assert.equal(overflow[0]!.localSlope, null);
  JSON.stringify([rows, overflow], (_, value: unknown) => {
    if (typeof value === "number") assert.ok(Number.isFinite(value));
    return value;
  });
});

test("tiny parameter units retain a nonzero fit and local slope in original units", () => {
  const [row] = parameterSensitivity(measurement(0, 0), [
    measurement(1e-150, 2e100),
    measurement(-1e-150, -2e100),
  ]);
  close((row!.slope as number) / 1e250, 2);
  close((row!.localSlope as number) / 1e250, 2);
  close(row!.rSquared, 1);
});

test("a repeated parameter alone cannot define any slope", () => {
  const [row] = parameterSensitivity(measurement(1, 1), [measurement(1, 3)]);
  assert.equal(row!.slope, null);
  assert.equal(row!.rSquared, null);
  assert.equal(row!.localSlope, null);
  assert.equal(row!.localSupport, null);
  assert.equal((row!.differences as { slope: unknown }[])[0]!.slope, null);
});
