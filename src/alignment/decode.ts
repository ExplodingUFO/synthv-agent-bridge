import { BridgeError } from "../errors.js";

/** HFA frame scores are channel-major. State 0 in the vocabulary models silence. */
export interface PhoneScores {
  frames: number;
  classes: number;
  emission: Float32Array;
  edge: Float32Array;
}
export interface PhoneToken {
  id: number;
  word: number;
  symbol: string;
  label: string;
}

const invalid = (message: string): never => {
  throw new BridgeError(message, "ALIGNMENT_UNRESOLVED");
};
const absent = Number.NEGATIVE_INFINITY;
function sumLog(a: number, b: number) {
  if (a === absent) return b;
  if (b === absent) return a;
  return Math.max(a, b) + Math.log1p(Math.exp(-Math.abs(a - b)));
}

/** A monotonic trellis with optional silence between syllables. Every supplied
 * phone must occupy at least one frame, including adjacent repeated symbols.
 * Forward/backward weights locate alternative boundaries; these are model
 * support intervals, not a calibrated estimate of human annotation error. */
export function decodePhones(
  scores: PhoneScores,
  tokens: readonly PhoneToken[],
) {
  const { frames: T, classes: C, emission, edge } = scores;
  if (
    !tokens.length ||
    T < tokens.length ||
    T > 4096 ||
    tokens.length > 384 ||
    !Number.isSafeInteger(T) ||
    !Number.isSafeInteger(C) ||
    C < 2 ||
    C > 4096 ||
    emission.length !== C * T ||
    edge.length !== T
  )
    invalid(
      "Use a shorter nonempty phrase with at least one model frame per phone.",
    );
  const states: number[] = [0],
    positions: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const { id, word } = tokens[i]!;
    if (!Number.isInteger(id) || id <= 0 || id >= C)
      invalid("Unmapped phone in the supplied transcript.");
    if (i && word !== tokens[i - 1]!.word) states.push(0);
    positions.push(states.length);
    states.push(id);
  }
  states.push(0);
  const S = states.length;
  // Normalize against the full vocabulary. A forced transcript alone must not
  // turn silence or an unsupported phone into apparently strong evidence.
  const norm = new Float64Array(T);
  const change = new Float64Array(T);
  const stay = new Float64Array(T);
  let last = 0;
  for (let t = 0; t < T; t++) {
    let peak = absent;
    for (let c = 0; c < C; c++) peak = Math.max(peak, emission[c * T + t]!);
    let sum = 0;
    for (let c = 0; c < C; c++) sum += Math.exp(emission[c * T + t]! - peak);
    norm[t] = peak + Math.log(sum);
    if (!Number.isFinite(norm[t]) || !Number.isFinite(edge[t]))
      invalid("Invalid acoustic model output.");
    const current = 1 / (1 + Math.exp(-edge[t]!));
    const boundary = Math.min(1 - 1e-6, Math.max(1e-6, last + current));
    last = current;
    change[t] = Math.log(boundary);
    stay[t] = Math.log1p(-boundary);
  }
  const emit = (s: number, t: number) =>
    emission[states[s]! * T + t]! - norm[t]!;
  const canSkip = (s: number) => s > 1 && states[s - 1] === 0;
  const alpha = new Float64Array(T * S).fill(absent);
  const trace = new Uint8Array(T * S);
  let prev = new Float64Array(S).fill(absent),
    next = new Float64Array(S);
  for (const s of [0, 1]) prev[s] = alpha[s] = emit(s, 0);
  for (let t = 1; t < T; t++) {
    const base = t * S;
    for (let s = 0; s < S; s++) {
      const at = base + s;
      let best = prev[s]! + stay[t]!,
        total = alpha[at - S]! + stay[t]!;
      const step = canSkip(s) ? 2 : Math.min(1, s);
      for (let d = 1; d <= step; d++) {
        const value = prev[s - d]! + change[t]!;
        total = sumLog(total, alpha[at - S - d]! + change[t]!);
        if (value > best) {
          best = value;
          trace[at] = d;
        }
      }
      const e = emit(s, t);
      next[s] = best + e;
      alpha[at] = total + e;
    }
    [prev, next] = [next, prev];
  }
  const z = sumLog(alpha[T * S - 1]!, alpha[T * S - 2]!);
  if (!Number.isFinite(z))
    invalid("The phone sequence does not fit this window.");
  let state = prev[S - 1]! > prev[S - 2]! ? S - 1 : S - 2;
  const start = new Int32Array(S).fill(T),
    end = new Int32Array(S);
  for (let t = T - 1; t >= 0; t--) {
    start[state] = t;
    if (!end[state]) end[state] = t + 1;
    state -= trace[t * S + state]!;
  }
  // Reverse pass accumulates entry probabilities in descending time order.
  const mass = new Float64Array(S);
  const lo = new Int32Array(S),
    hi = new Int32Array(S);
  prev.fill(absent);
  prev[S - 1] = prev[S - 2] = 0;
  for (let t = T - 1; t > 0; t--) {
    next.fill(absent);
    for (let s = 0; s < S; s++) {
      const b = prev[s]! + emit(s, t);
      next[s] = sumLog(next[s]!, b + stay[t]!);
      let entered = absent;
      for (let d = 1; d <= (canSkip(s) ? 2 : Math.min(1, s)); d++) {
        next[s - d] = sumLog(next[s - d]!, b + change[t]!);
        entered = sumLog(entered, alpha[(t - 1) * S + s - d]! + change[t]! + b);
      }
      const old = mass[s]!;
      const now = old + Math.exp(entered - z);
      if (old < 0.05 && now >= 0.05) hi[s] = t;
      if (old < 0.95 && now >= 0.95) lo[s] = t;
      mass[s] = now;
    }
    [prev, next] = [next, prev];
  }
  return positions.map((s, i) => {
    const from = start[s]!,
      to = end[s]!;
    let sum = 0,
      wins = 0;
    for (let t = from; t < to; t++) {
      sum += Math.exp(emit(s, t));
      let best = true;
      for (let c = 0; c < C; c++)
        if (
          c !== states[s] &&
          emission[c * T + t]! >= emission[states[s]! * T + t]!
        ) {
          best = false;
          break;
        }
      if (best) wins++;
    }
    const mean = sum / (to - from);
    return {
      ...tokens[i]!,
      from,
      to,
      range: [Math.min(lo[s]!, from), Math.max(hi[s]!, from)] as const,
      meanProbability: mean,
      winningFrames: wins,
    };
  });
}
