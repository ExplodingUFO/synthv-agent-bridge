export interface VocalFrame {
  /** Seconds from the first frame of this clip. */
  timeSeconds: number;
  f0Hz: number | null;
  confidence: number;
  rmsDbfs: number | null;
  /** Both channels have credible F0s more than a semitone apart. */
  stereoPitchConflict?: true;
}

export const pitchDefaults = {
  minHz: 65,
  maxHz: 1050,
  hopMs: 20,
  minConfidence: 0.8,
  gateDbfs: -70,
} as const;

export const pitchLimits = {
  minConfidence: 0.25,
  minHz: 50,
  maxLowerHz: 500,
  maxHz: 1600,
  minHopMs: 10,
  maxHopMs: 100,
  minSampleRate: 8000,
  maxSampleRate: 192000,
} as const;

export interface PitchOptions {
  minConfidence?: number;
  gateDbfs?: number;
  minHz: number;
  maxHz: number;
  hopMs: number;
}

export interface AlignmentOptions {
  alignment: "timeline" | "lag" | "elastic";
  maxShiftSeconds: number;
  hopMs: number;
}

export const matchScopes = ["sameLyrics", "differentLyrics", "unknown"] as const;
export const referenceKinds = [
  "solo",
  "layered",
  "reverberant",
  "unknown",
] as const;
