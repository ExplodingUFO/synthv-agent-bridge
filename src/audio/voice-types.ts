export interface VocalFrame {
  /** Seconds from the first frame of this clip. */
  timeSeconds: number;
  f0Hz: number | null;
  confidence: number;
  rmsDbfs: number | null;
}

export interface PitchOptions {
  minHz: number;
  maxHz: number;
  hopMs: number;
}

export interface AlignmentOptions {
  alignment: "timeline" | "lag" | "elastic";
  maxShiftSeconds: number;
  hopMs: number;
}
