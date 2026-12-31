import { BridgeError } from "../errors.js";
import { integratedLufs } from "./loudness.js";
import { shortTermAtEnds } from "./masking-loudness.js";
import { readMappedWave } from "./wave.js";
import {
  compareLayerWindow,
  pairedDoubles,
  measureLayerWindow,
  validateLayerWindows,
  windowMeasurement,
  type LayerWindow,
} from "./masking.js";

const originalRoles = [
  "synth",
  "dry",
  "doubles",
  "effects",
  "accompaniment",
  "mix",
] as const;
const splitRoles = ["doubleLeft", "doubleRight", "lowOctave"] as const;
const roles = [...originalRoles, ...splitRoles] as const;
type Role = (typeof roles)[number];

interface LayerSource {
  filePath: string;
  fileStartSeconds?: number | undefined;
  expectedFileFingerprint?: string | undefined;
}

export interface LayerComparison {
  layers: Partial<Record<Role, LayerSource | undefined>>;
  windows?: LayerWindow[] | undefined;
  startSeconds: number;
  endSeconds: number;
  rightsConfirmed: true;
}

const STEP_MS = 10;
const RELATIVE_GATE_DB = -35;
const ABSOLUTE_GATE_DBFS = -70;
const db = (power: number) => (power > 0 ? 10 * Math.log10(power) : null);
const delta = (a: number | null, b: number | null) =>
  a === null || b === null ? null : b - a;

// Broad, approximate 2–4 kHz evidence. Second-order Butterworth sections
// keep a continuous filter state across bins, separately per channel.
function section(rate: number, cutoff: number, highPass: boolean) {
  const k = Math.tan((Math.PI * cutoff) / rate);
  const d = 1 + Math.SQRT2 * k + k * k;
  return {
    b: (highPass ? 1 : k * k) / d,
    a1: (2 * (k * k - 1)) / d,
    a2: (1 - Math.SQRT2 * k + k * k) / d,
  };
}

async function measureLayer(
  source: LayerSource,
  times: readonly number[],
  windows: LayerWindow[],
  role: Role,
) {
  const { fileStartSeconds = 0 } = source;
  const wave = await readMappedWave(
    source.filePath,
    () => ({
      startSeconds: times[0]!,
      endSeconds: times.at(-1)!,
      fileStartSeconds,
    }),
    source.expectedFileFingerprint,
  );
  const { pcm, sampleRate, fileFingerprint, startFrame, endFrame } = wave;
  const loudnessLufs = integratedLufs(pcm, sampleRate);
  const hp = section(sampleRate, 2000, true);
  const lp = sampleRate > 8000 ? section(sampleRate, 4000, false) : null;
  const power = new Float64Array(times.length - 1);
  const band = new Float64Array(power.length);
  // Round each shared timeline boundary independently. No accumulating
  // errors from fractional hop lengths or independently cropped stems.
  const offsets = times.map(
    (t) => Math.round((t - fileStartSeconds) * sampleRate) - startFrame,
  );
  let peak = 0;
  for (const channel of pcm) {
    let x1 = 0,
      x2 = 0,
      y1 = 0,
      y2 = 0;
    for (let i = 0; i < power.length; i++) {
      let energy = 0,
        mid = 0;
      for (let j = offsets[i]!; j < offsets[i + 1]!; j++) {
        const x = channel[j]!;
        const high = hp.b * x + x1;
        x1 = x2 - 2 * hp.b * x - hp.a1 * high;
        x2 = hp.b * x - hp.a2 * high;
        let filtered = high;
        if (lp) {
          filtered = lp.b * high + y1;
          y1 = y2 + 2 * lp.b * high - lp.a1 * filtered;
          y2 = lp.b * high - lp.a2 * filtered;
        }
        peak = Math.max(peak, Math.abs(x));
        energy += x * x;
        mid += filtered * filtered;
      }
      power[i] = power[i]! + energy;
      band[i] = band[i]! + mid;
    }
  }
  let sum = 0,
    bandSum = 0,
    maxPower = 0;
  for (let i = 0; i < power.length; i++) {
    sum += power[i]!;
    bandSum += band[i]!;
    const count = (offsets[i + 1]! - offsets[i]!) * pcm.length;
    if (count > 0) {
      power[i] = power[i]! / count;
      band[i] = band[i]! / count;
      maxPower = Math.max(maxPower, power[i]!);
    }
  }
  const gate = Math.max(
    10 ** (ABSOLUTE_GATE_DBFS / 10),
    maxPower * 10 ** (RELATIVE_GATE_DB / 10),
  );
  const active = power.map((p) => Number(p >= gate));
  const first = active.indexOf(1);
  const last = active.lastIndexOf(1);
  const frames = endFrame - startFrame;
  const shortTerm = shortTermAtEnds(
    pcm,
    sampleRate,
    windows.map(
      (w) =>
        Math.round((w.endSeconds - fileStartSeconds) * sampleRate) - startFrame,
    ),
  );
  // A fractional final bin can round to zero samples in only one stem.
  const rightCensored = last >= 0 && offsets[last + 1] === frames;
  return {
    windows: windows.map((w, i) =>
      measureLayerWindow(wave, fileStartSeconds, w, gate, role, shortTerm[i]!),
    ),
    power,
    band,
    active,
    first,
    last,
    summary: {
      fileFingerprint,
      fileStartSeconds,
      sampleRate,
      channels: pcm.length,
      startFrame,
      endFrameExclusive: endFrame,
      clipStartSeconds: fileStartSeconds + startFrame / sampleRate,
      clipEndSeconds: fileStartSeconds + endFrame / sampleRate,
      peakDbfs: db(peak * peak),
      rmsDbfs: db(sum / (frames * pcm.length)),
      loudnessLufs,
      bandToFullDb: sum ? db(bandSum / sum) : null,
      gateDbfs: db(gate),
      activeBins: active.reduce((n, flag) => n + flag, 0),
      activeAtStart: first === 0,
      activeAtEnd: rightCensored,
      firstActiveSeconds: first > 0 ? times[first]! : null,
      lastActiveEndSeconds:
        last >= 0 && !rightCensored ? times[last + 1]! : null,
    },
  };
}

type Layer = Awaited<ReturnType<typeof measureLayer>>;

function compare(
  reference: Role,
  a: Layer,
  layer: Role,
  b: Layer,
  times: readonly number[],
) {
  let overlapMs = 0,
    afterMs = 0;
  let strongest = -1,
    tail = -1;
  for (let i = 0; i < b.active.length; i++) {
    if (!b.active[i]) continue;
    const duration = (times[i + 1]! - times[i]!) * 1000;
    if (a.active[i]) {
      overlapMs += duration;
      // Prefer a bin with evidence in both sources over a loud solo peak.
      if (
        strongest < 0 ||
        a.band[i]! * b.band[i]! > a.band[strongest]! * b.band[strongest]!
      )
        strongest = i;
    }
    if (a.last >= 0 && i > a.last) {
      afterMs += duration;
      if (tail < 0 || b.power[i]! > b.power[tail]!) tail = i;
    }
  }
  function evidence(i: number) {
    if (i < 0) return null;
    return {
      startSeconds: times[i]!,
      endSeconds: times[i + 1]!,
      referenceRmsDbfs: db(a.power[i]!),
      layerRmsDbfs: db(b.power[i]!),
      referenceBandDbfs: db(a.band[i]!),
      layerBandDbfs: db(b.band[i]!),
    };
  }
  function timeDelta(from: number | null, to: number | null) {
    const d = delta(from, to);
    return d === null ? null : Math.round(d * 1000);
  }
  return {
    reference,
    layer,
    firstActiveDeltaMs: timeDelta(
      a.summary.firstActiveSeconds,
      b.summary.firstActiveSeconds,
    ),
    lastActiveEndDeltaMs: timeDelta(
      a.summary.lastActiveEndSeconds,
      b.summary.lastActiveEndSeconds,
    ),
    rmsDeltaDb: delta(a.summary.rmsDbfs, b.summary.rmsDbfs),
    bandToFullDeltaDb: delta(a.summary.bandToFullDb, b.summary.bandToFullDb),
    simultaneousActivityMs: Math.round(overlapMs),
    strongestBandOverlap: evidence(strongest),
    activityAfterReferenceMs:
      a.summary.lastActiveEndSeconds === null ? null : Math.round(afterMs),
    strongestAfterReference: evidence(tail),
  };
}

/** Compare observed energy on the declared timeline. Never infer a stem from a mix. */
export async function compareVocalLayers(input: LayerComparison) {
  const { layers, startSeconds, endSeconds } = input;
  const supplied = roles.filter((role) => layers[role]);
  if (input.rightsConfirmed !== true || !supplied.length)
    throw new BridgeError(
      "Supply at least one authorized layer.",
      "INVALID_ARGUMENT",
    );
  if (
    !Number.isFinite(startSeconds) ||
    !Number.isFinite(endSeconds) ||
    startSeconds < 0 ||
    endSeconds <= startSeconds ||
    endSeconds > startSeconds + 30
  )
    throw new BridgeError(
      "Select a shared window of up to 30 seconds.",
      "INVALID_AUDIO_WINDOW",
    );
  if (input.windows)
    validateLayerWindows(input.windows, startSeconds, endSeconds);
  const times = [startSeconds];
  for (let i = 1; i * STEP_MS < 30_000; i++) {
    const t = startSeconds + (i * STEP_MS) / 1000;
    if (t >= endSeconds - 1e-10) break;
    times.push(t);
  }
  times.push(endSeconds);
  const data = new Map<Role, Layer>();
  for (const role of supplied)
    data.set(
      role,
      await measureLayer(layers[role]!, times, input.windows ?? [], role),
    );

  // With no lead, two supplied layers can still be compared in time.
  // The mix can be a clock reference but never stands in for a dry stem.
  const lead = data.has("dry") ? "dry" : data.has("synth") ? "synth" : null;
  const reference =
    lead ??
    (supplied.length < 2 ? null : data.has("mix") ? "mix" : supplied[0]!);
  const comparisons: ReturnType<typeof compare>[] = [];
  if (data.has("synth") && data.has("dry"))
    comparisons.push(
      compare("synth", data.get("synth")!, "dry", data.get("dry")!, times),
    );
  if (reference) {
    for (const [role, layer] of data) {
      if (role !== reference && role !== "synth")
        comparisons.push(
          compare(reference, data.get(reference)!, role, layer, times),
        );
    }
  }
  // Preserve the original missing-layer vocabulary for legacy requests.
  const reportedRoles =
    input.windows || splitRoles.some((role) => data.has(role))
      ? roles
      : originalRoles;
  const windows = input.windows?.map((w, i) => ({
    ...w,
    pairedDoubles: pairedDoubles(
      data.get("doubleLeft")?.windows[i],
      data.get("doubleRight")?.windows[i],
    ),
    layers: Object.fromEntries(
      Array.from(data, ([role, item]) => [role, item.windows[i]!.summary]),
    ),
    comparisons: comparisons.map(({ reference, layer }) => ({
      reference,
      layer,
      fileStartDeltaMs: Math.round(
        1000 *
          (data.get(layer)!.summary.fileStartSeconds -
            data.get(reference)!.summary.fileStartSeconds),
      ),
      ...compareLayerWindow(
        data.get(reference)!.windows[i]!,
        data.get(layer)!.windows[i]!,
        reference === lead && layer !== "mix" && layer !== "dry",
      ),
    })),
  }));
  return {
    ...(windows ? { windows, windowMeasurement } : {}),
    analysisVersion: 1,
    startSeconds,
    endSeconds,
    timebase: "timeline",
    alignment: "declaredFileStartSeconds",
    commonOriginVerified: false,
    measurement: {
      stepMs: STEP_MS,
      absoluteGateDbfs: ABSOLUTE_GATE_DBFS,
      relativeGateDb: RELATIVE_GATE_DB,
      band: "Approximate 2-4 kHz, second-order high-pass and low-pass up to Nyquist",
      delta: "layer minus reference",
      boundaries:
        "First and last active RMS bins. Unobserved or clipped edges are null.",
    },
    reference,
    lead,
    layers: Object.fromEntries(
      Array.from(data, ([role, item]) => [role, item.summary]),
    ),
    missingLayers: reportedRoles.filter((role) => !data.has(role)),
    inactiveLayers: supplied.filter((role) => data.get(role)!.first < 0),
    comparisons,
    rootCause: null,
    requiresReview: true,
    limitation:
      "Energy overlap and timing differences alone cannot identify masking, edits or phoneme boundaries.",
  };
}
