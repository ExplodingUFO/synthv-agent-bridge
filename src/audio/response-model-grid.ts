import { BridgeError } from "../errors.js";

export interface Coordinate {
  value: number;
  interactionValue?: number | undefined;
}

export interface Observation extends Coordinate {
  measured: number;
}

export interface Grid {
  values: number[];
  interactionValues: number[];
  // Row-major, with the primary parameter varying fastest.
  means: number[];
}

// Only compiled-in implementations. A request must never supply module paths.
export interface ResponseBackend {
  readonly version: string;
  fit(samples: Observation[], paired: boolean): Grid;
  predict(grid: Grid, point: Coordinate): number;
  interactions(grid: Grid): number[][];
}

function invalid(message: string): never {
  throw new BridgeError(message, "INVALID_ARGUMENT");
}

function finite(value: number) {
  if (!Number.isFinite(value))
    invalid(
      "Response is not representable. Rescale the measurements or parameters.",
    );
  return value;
}

function levels(samples: number[]) {
  const sorted = [...new Set(samples)].sort((a, b) => a - b);
  if (sorted.length < 2 || !Number.isFinite(sorted.at(-1)! - sorted[0]!))
    invalid(
      "Each parameter needs at least two distinct levels with a finite span.",
    );
  return sorted;
}

function fit(samples: Observation[], paired: boolean): Grid {
  if (samples.some((p) => (p.interactionValue !== undefined) !== paired))
    invalid("Supply one value per varied parameter in every sample.");
  const values = levels(samples.map((p) => p.value));
  const interactionValues = paired
    ? levels(samples.map((p) => p.interactionValue!))
    : [];
  const size = values.length * (interactionValues.length || 1);
  if (size > samples.length) invalid("A complete factorial grid is required.");
  const x = new Map(values.map((v, i) => [v, i]));
  const y = new Map(interactionValues.map((v, i) => [v, i]));
  const means = Array<number>(size).fill(0);
  const counts = new Uint16Array(size);
  for (const p of samples) {
    const row = paired ? y.get(p.interactionValue!)! : 0;
    const i = row * values.length + x.get(p.value)!;
    counts[i] = counts[i]! + 1;
    const previous = means[i]!;
    means[i] = finite(previous + (p.measured - previous) / counts[i]!);
  }
  if (counts.includes(0))
    invalid("Missing parameter combination in training grid.");
  return { values, interactionValues, means };
}

// Select the adjacent supported interval. Endpoints are inclusive.
function bracket(axis: number[], value: number) {
  let lo = 0;
  let hi = axis.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (axis[mid]! <= value) lo = mid;
    else hi = mid;
  }
  return { lo, t: (value - axis[lo]!) / (axis[hi]! - axis[lo]!) };
}

function lerp(a: number, b: number, t: number) {
  return finite(a * (1 - t) + b * t);
}

function predict(
  { values, interactionValues, means }: Grid,
  point: Coordinate,
) {
  const x = bracket(values, point.value);
  const at = (row: number) => {
    const i = row * values.length + x.lo;
    return lerp(means[i]!, means[i + 1]!, x.t);
  };
  if (point.interactionValue === undefined) return at(0);
  const y = bracket(interactionValues, point.interactionValue);
  return lerp(at(y.lo), at(y.lo + 1), y.t);
}

// Mixed partial in metric units per primary unit per interaction unit.
// Row j, column i corresponds to adjacent intervals j and i in the grid.
function interactions({ values, interactionValues, means }: Grid) {
  const width = values.length;
  return interactionValues.slice(1).map((y, j) =>
    values.slice(1).map((x, i) => {
      const k = j * width + i;
      const bottom = means[k + 1]! - means[k]!;
      const top = means[k + width + 1]! - means[k + width]!;
      return finite(
        (top - bottom) / (x - values[i]!) / (y - interactionValues[j]!),
      );
    }),
  );
}

export const linearGrid = {
  version: "linearGrid@1",
  fit,
  predict,
  interactions,
} as const satisfies ResponseBackend;
