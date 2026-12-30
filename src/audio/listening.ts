import { createHash, randomInt } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { access, lstat, open, unlink } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { LocalCommandOptions } from "../action-registry.js";
import { BridgeError, BridgeProtocolError } from "../errors.js";
import { integratedLufs, measureLoudness } from "./loudness.js";
import { prepareRender } from "./render-files.js";
import { separateLead } from "./separation.js";
import { pitchLimits } from "./voice-types.js";
import { readMappedWave } from "./wave.js";

interface Window {
  startSeconds: number;
  endSeconds: number;
}

interface PinnedWave {
  filePath: string;
  fileStartSeconds?: number | undefined;
  expectedFileFingerprint: string;
}

interface ListeningSource extends PinnedWave {
  label: string;
  changeSummary?: string | undefined;
}

export interface ListeningTest extends Window {
  rightsConfirmed: true;
  sources: readonly ListeningSource[];
  outputDirectory: string;
  phrase?: Window | undefined;
  blind?: boolean | undefined;
  targetLufs?: number | undefined;
  peakCeilingDbtp?: number | undefined;
  fadeMs?: number | undefined;
}

function ensureActive(signal: AbortSignal) {
  if (signal.aborted)
    throw new BridgeError("Listening export cancelled.", "BRIDGE_CANCELLED");
}

function fade(pcm: Float64Array[], rate: number, ms: number) {
  const last = pcm[0]!.length - 1;
  const frames = Math.min(Math.round((rate * ms) / 1000), Math.floor(last / 2));
  if (frames < 1)
    throw new BridgeError(
      "The clip needs at least three frames.",
      "INVALID_AUDIO_WINDOW",
    );
  for (let i = 0; i < frames; i++) {
    const scale = (1 - Math.cos((Math.PI * i) / frames)) / 2;
    for (const channel of pcm) {
      channel[i] = channel[i]! * scale;
      channel[last - i] = channel[last - i]! * scale;
    }
  }
  return frames;
}

async function prepareClip(
  input: ListeningTest,
  index: number,
  signal: AbortSignal,
) {
  const { startSeconds, endSeconds, fadeMs = 5 } = input;
  const source = input.sources[index]!;
  const { fileStartSeconds = 0, expectedFileFingerprint, filePath } = source;
  const reference = input.phrase ?? input;
  const wave = await readMappedWave(
    filePath,
    () => ({
      startSeconds: reference.startSeconds,
      endSeconds: reference.endSeconds,
      fileStartSeconds,
    }),
    expectedFileFingerprint,
  );
  ensureActive(signal);
  const { sampleRate, fileFingerprint } = wave;
  // Round once in file coordinates. Crop before either fade so the two
  // envelopes cannot compound when the selection touches a phrase edge.
  const startFrame = Math.round((startSeconds - fileStartSeconds) * sampleRate);
  const endFrameExclusive = Math.round(
    (endSeconds - fileStartSeconds) * sampleRate,
  );
  const full =
    startFrame === wave.startFrame && endFrameExclusive === wave.endFrame;
  const pcm = full
    ? wave.pcm
    : wave.pcm.map((channel) =>
        channel.slice(
          startFrame - wave.startFrame,
          endFrameExclusive - wave.startFrame,
        ),
      );
  const fadeFrames = fade(pcm, sampleRate, fadeMs);
  if (!full) fade(wave.pcm, sampleRate, fadeMs);
  const basis = measureLoudness(wave.pcm, sampleRate);
  if (basis.loudnessLufs === null || basis.estimatedTruePeakDbtp === null)
    throw new BridgeError(
      "Supply an audible enclosing phrase with at least 400 ms of audio for loudness matching.",
      "LOUDNESS_UNAVAILABLE",
      { sourceIndex: index + 1 },
    );
  const clip = full ? basis : measureLoudness(pcm, sampleRate);
  return {
    pcm,
    reference: wave.pcm,
    level: basis.loudnessLufs,
    // A shorter selection must reuse this exact phrase gain. Its own
    // reconstructed peak is independently checked after encoding.
    peak: basis.estimatedTruePeakDbtp,
    sampleRate,
    fadeFrames,
    source: {
      sourceIndex: index + 1,
      label: source.label,
      changeSummary: source.changeSummary ?? null,
      fileFingerprint,
      fileStartSeconds,
      startFrame,
      endFrameExclusive,
      clipStartSeconds: fileStartSeconds + startFrame / sampleRate,
      clipEndSeconds: fileStartSeconds + endFrameExclusive / sampleRate,
      gainReference: {
        startFrame: wave.startFrame,
        endFrameExclusive: wave.endFrame,
        ...basis,
      },
      fadedInput: clip,
    },
  };
}

function matchFailed(): never {
  throw new BridgeError(
    "The measured versions cannot meet the loudness tolerance and peak ceiling together.",
    "LOUDNESS_MATCH_FAILED",
  );
}

// Store the exact quantized samples back into the working copy for metering.
function applyGain(pcm: Float64Array[], gainDb: number, wav?: Buffer) {
  const scale = 2 ** 23;
  const factor = scale * 10 ** (gainDb / 20);
  for (let c = 0; c < pcm.length; c++) {
    const channel = pcm[c]!;
    for (
      let i = 0, offset = 44 + c * 3;
      i < channel.length;
      i++, offset += 3 * pcm.length
    ) {
      const value = Math.round(channel[i]! * factor);
      if (!Number.isFinite(value) || value < -scale || value >= scale)
        matchFailed();
      wav?.writeIntLE(value, offset, 3);
      channel[i] = value / scale;
    }
  }
}

function encode(pcm: Float64Array[], sampleRate: number, gainDb: number) {
  const align = 3 * pcm.length;
  const size = align * pcm[0]!.length;
  const wav = Buffer.alloc(44 + size + (size & 1));
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(pcm.length, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * align, 28);
  wav.writeUInt16LE(align, 32);
  wav.writeUInt16LE(24, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(size, 40);
  applyGain(pcm, gainDb, wav);
  return wav;
}

function sameEntry(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

interface Output {
  bytes: Buffer;
  fingerprint: string;
}

interface CreatedOutput extends Output {
  file: string;
  saved: BigIntStats;
}

function checkOutput(output: CreatedOutput, current: BigIntStats) {
  if (
    !current.isFile() ||
    !sameEntry(output.saved, current) ||
    current.nlink !== 1n ||
    current.size !== BigInt(output.bytes.length)
  )
    throw new Error("Output changed");
}

async function verifyOutput(
  output: CreatedOutput,
  buffer: Buffer,
  signal: AbortSignal,
) {
  const { file, bytes, fingerprint } = output;
  checkOutput(output, await lstat(file, { bigint: true }));
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const handle = await open(file, flags);
  try {
    checkOutput(output, await handle.stat({ bigint: true }));
    const hash = createHash("sha256");
    for (let offset = 0; offset < bytes.length; ) {
      ensureActive(signal);
      const size = Math.min(bytes.length - offset, buffer.length);
      const { bytesRead } = await handle.read(buffer, 0, size, offset);
      if (!bytesRead) throw new Error("Short readback");
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (hash.digest("hex") !== fingerprint) throw new Error("Readback failed");
    checkOutput(output, await handle.stat({ bigint: true }));
  } finally {
    await handle.close();
  }
}

async function writableDirectory(folder: string) {
  try {
    const entry = await lstat(folder, { bigint: true });
    if (entry.isDirectory()) {
      await access(folder, constants.W_OK);
      return entry;
    }
  } catch {
    // Do not expose a local path through a native filesystem error.
  }
  throw new BridgeError(
    "Use a writable local directory.",
    "INVALID_RENDER_TARGET",
  );
}

async function publish(
  folder: string,
  directory: BigIntStats,
  files: Map<string, Output>,
  signal: AbortSignal,
) {
  const created: CreatedOutput[] = [];
  async function checkDirectory() {
    const now = await lstat(folder, { bigint: true });
    if (!now.isDirectory() || !sameEntry(directory, now))
      throw new Error("Directory changed");
  }
  try {
    for (const [name, output] of files) {
      await checkDirectory();
      ensureActive(signal);
      const file = path.join(folder, name);
      const handle = await open(file, "wx", 0o600);
      try {
        const saved = await handle.stat({ bigint: true });
        created.push({ file, saved, ...output });
        await handle.writeFile(output.bytes, { signal });
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    // Writers can finalize timestamps at close. Verify the published bytes
    // through fresh handles after all writes, including the manifest.
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (const output of created) {
      ensureActive(signal);
      await checkDirectory();
      await verifyOutput(output, buffer, signal);
    }
    await checkDirectory();
    for (const output of created)
      checkOutput(output, await lstat(output.file, { bigint: true }));
    ensureActive(signal);
  } catch {
    // Never remove an unrelated replacement or an existing destination.
    const remaining: string[] = [];
    for (const { file, saved } of created) {
      try {
        await checkDirectory();
        if (!sameEntry(saved, await lstat(file, { bigint: true })))
          throw new Error("Output replaced");
        await unlink(file);
      } catch {
        remaining.push(path.basename(file));
      }
    }
    if (remaining.length)
      throw new BridgeError(
        "Inspect the listening outputs. Cleanup was incomplete.",
        "AUDIO_CLEANUP_INCOMPLETE",
        { remaining, partialWritePossible: true, undoRequired: false },
      );
    ensureActive(signal);
    throw new BridgeError(
      "Could not save and verify listening outputs.",
      "AUDIO_EXPORT_FAILED",
    );
  }
}

function outputSet() {
  const output = new Map<string, Output>();
  function addOutput(name: string, bytes: Buffer) {
    const fingerprint = createHash("sha256").update(bytes).digest("hex");
    output.set(name, { bytes, fingerprint });
    return fingerprint;
  }
  return { output, addOutput };
}

async function finishExport<T extends object>(
  summary: T,
  folder: string,
  directory: BigIntStats,
  output: Map<string, Output>,
  preview: boolean,
  signal: AbortSignal,
) {
  ensureActive(signal);
  if (preview)
    return {
      ...summary,
      outcome: "preview",
      wrote: false,
      wouldChange: true,
      plannedChanges: output.size,
    };
  await publish(folder, directory, output, signal);
  return {
    ...summary,
    outcome: "changed",
    wrote: true,
    changedCount: output.size,
    verified: true,
  };
}

/** Create matched copies of already rendered WAVs. The manifest is published last. */
export async function exportListeningTest(
  input: ListeningTest,
  { preview, signal }: LocalCommandOptions,
) {
  const {
    sources,
    startSeconds,
    endSeconds,
    phrase,
    blind = false,
    peakCeilingDbtp = -1,
    fadeMs = 5,
  } = input;
  if (typeof preview !== "boolean" || !signal)
    throw new BridgeProtocolError(
      "File command requires an explicit execution mode.",
    );
  ensureActive(signal);
  if (
    input.rightsConfirmed !== true ||
    sources.length < 2 ||
    sources.length > 3 ||
    new Set(sources.map((s) => s.label)).size !== sources.length ||
    sources.some((s) => !s.label || !s.expectedFileFingerprint)
  )
    throw new BridgeError(
      "Supply two or three authorized, distinctly labeled, pinned WAVs.",
      "INVALID_ARGUMENT",
    );
  if (
    !Number.isFinite(startSeconds) ||
    !Number.isFinite(endSeconds) ||
    startSeconds < 0 ||
    endSeconds <= startSeconds ||
    (phrase &&
      (phrase.startSeconds > startSeconds || phrase.endSeconds < endSeconds))
  )
    throw new BridgeError(
      "The gain reference must enclose the clip.",
      "INVALID_AUDIO_WINDOW",
    );
  if (
    !Number.isFinite(peakCeilingDbtp) ||
    peakCeilingDbtp > -1 ||
    !Number.isFinite(fadeMs) ||
    fadeMs < 0.5 ||
    fadeMs > 20 ||
    (input.targetLufs !== undefined && !Number.isFinite(input.targetLufs))
  )
    throw new BridgeError("Invalid listening settings.", "INVALID_ARGUMENT");

  const ids = sources.map((_, i) => "ABC"[i]!);
  const target = await prepareRender(input.outputDirectory, ids);
  const directory = await writableDirectory(target.folder);
  const clips = [];
  for (let i = 0; i < sources.length; i++) {
    clips.push(await prepareClip(input, i, signal));
    ensureActive(signal);
  }
  if (blind) {
    for (let i = clips.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [clips[i], clips[j]] = [clips[j]!, clips[i]!];
    }
  }

  // A single lower target preserves relative loudness without compression.
  // Leave headroom for rounding to 24-bit PCM, then verify actual samples.
  const requested = input.targetLufs ?? Math.min(...clips.map((c) => c.level));
  const targetLufs = Math.min(
    requested,
    ...clips.map((c) => c.level + peakCeilingDbtp - c.peak - 0.001),
  );
  const { output, addOutput } = outputSet();
  const files = [];
  const mapping = [];
  const levels = [];
  for (const [i, clip] of clips.entries()) {
    // Let cancellation and other stdio requests run between bounded DSP passes.
    await setImmediate();
    ensureActive(signal);
    const { pcm, reference, sampleRate, fadeFrames, source } = clip;
    const gainDb = targetLufs - clip.level;
    const wav = encode(pcm, sampleRate, gainDb);
    const measured = measureLoudness(pcm, sampleRate);
    let matchedLufs = measured.loudnessLufs;
    if (reference !== pcm) {
      applyGain(reference, gainDb);
      matchedLufs = integratedLufs(reference, sampleRate);
    }
    if (
      matchedLufs === null ||
      Math.abs(matchedLufs - targetLufs) > 0.3 ||
      (measured.estimatedTruePeakDbtp ?? -Infinity) > peakCeilingDbtp
    )
      matchFailed();
    levels.push(matchedLufs);
    const id = ids[i]!;
    const name = path.basename(target.paths[i]!);
    const fileFingerprint = addOutput(name, wav);
    const details = { ...source, gainDb, matchedLufs };
    const frames = pcm[0]!.length;
    files.push({
      id,
      name,
      sampleRate,
      channels: pcm.length,
      frames,
      fadeFrames,
      durationSeconds: frames / sampleRate,
      fileFingerprint,
      ...measured,
      ...(blind ? {} : { source: details }),
    });
    mapping.push({ id, name, ...details });
  }
  const loudnessSpreadLu = Math.max(...levels) - Math.min(...levels);
  if (loudnessSpreadLu > 0.3) matchFailed();
  const manifestFile = target.prefix + "_manifest.json";
  const revealFile = blind ? target.prefix + "_reveal.json" : null;
  const manifest = {
    analysisVersion: 1,
    startSeconds,
    endSeconds,
    blind,
    files,
    format: "wavPcm24",
    playbackHints: { loop: "wholeClip", rates: [1, 0.75], preservePitch: true },
    fadeMs,
    gainBasis: phrase ? "phrase" : "clip",
    gainWindow: {
      startSeconds: phrase?.startSeconds ?? startSeconds,
      endSeconds: phrase?.endSeconds ?? endSeconds,
    },
    loudnessMethod: "K-weighted gated 400 ms blocks, 100 ms hop",
    peakMethod: "Estimated true peak, 4x windowed sinc interpolation",
    requestedTargetLufs: requested,
    targetLufs,
    peakCeilingDbtp,
    loudnessSpreadLu,
    peakLimited: targetLufs < requested,
  };
  const json = (data: unknown) =>
    Buffer.from(JSON.stringify(data, null, 2) + "\n");
  if (revealFile) addOutput(revealFile, json({ manifestFile, mapping }));
  addOutput(manifestFile, json(manifest));
  const summary = {
    action: "export_listening_test",
    undoRecords: 0,
    projectChanged: false,
    manifestFile,
    revealFile,
    ...manifest,
  };
  return finishExport(summary, target.folder, directory, output, preview, signal);
}

interface LeadSeparation extends Window {
  mode: "separateLead";
  rightsConfirmed: true;
  mixture: PinnedWave;
  guide: PinnedWave;
  outputDirectory: string;
  peakCeilingDbtp?: number | undefined;
}

export async function exportLeadSeparation(
  input: LeadSeparation,
  { preview, signal }: LocalCommandOptions,
) {
  const { startSeconds, endSeconds, peakCeilingDbtp = -1 } = input;
  if (typeof preview !== "boolean" || !signal)
    throw new BridgeProtocolError(
      "File command requires an explicit execution mode.",
    );
  ensureActive(signal);
  if (
    input.rightsConfirmed !== true ||
    !input.mixture.expectedFileFingerprint ||
    !input.guide.expectedFileFingerprint ||
    path.resolve(input.mixture.filePath) === path.resolve(input.guide.filePath) ||
    !Number.isFinite(startSeconds) ||
    startSeconds < 0 ||
    !Number.isFinite(peakCeilingDbtp) ||
    peakCeilingDbtp < -24 ||
    peakCeilingDbtp > -1
  )
    throw new BridgeError(
      "Supply distinct authorized, pinned mixture and guide WAVs and a valid peak ceiling.",
      "INVALID_ARGUMENT",
    );

  const ids = ["lead", "residual"] as const;
  const target = await prepareRender(input.outputDirectory, ids);
  const directory = await writableDirectory(target.folder);
  async function load(source: PinnedWave) {
    const { filePath, expectedFileFingerprint, fileStartSeconds = 0 } = source;
    // Take the identity snapshot inside the reader's guarded interval,
    // after local path validation and before its final handle/path checks.
    let identity: Promise<BigIntStats | null> | undefined;
    const wave = await readMappedWave(
      filePath,
      () => {
        identity = lstat(filePath, { bigint: true }).catch(() => null);
        return { startSeconds, endSeconds, fileStartSeconds };
      },
      expectedFileFingerprint,
    );
    ensureActive(signal);
    const { sampleRate, startFrame, endFrame, fileFingerprint, pcm } = wave;
    if (
      sampleRate < pitchLimits.minSampleRate ||
      sampleRate > pitchLimits.maxSampleRate
    )
      throw new BridgeError(
        "Separation requires 8 to 192 kHz WAV audio.",
        "UNSUPPORTED_WAV_FORMAT",
      );
    return {
      pcm,
      identity: await identity,
      info: {
        fileFingerprint,
        fileStartSeconds,
        sampleRate,
        startFrame,
        endFrameExclusive: endFrame,
      },
    };
  }

  const mixture = await load(input.mixture);
  const guide = await load(input.guide);
  async function verifyIdentity(
    source: PinnedWave,
    saved: BigIntStats | null | undefined,
  ) {
    const current = await lstat(source.filePath, { bigint: true }).catch(
      () => null,
    );
    if (
      !saved?.isFile() ||
      !current?.isFile() ||
      !sameEntry(saved, current) ||
      saved.ctimeNs !== current.ctimeNs ||
      saved.mtimeNs !== current.mtimeNs ||
      saved.size !== current.size
    )
      throw new BridgeError("A separation input changed.", "AUDIO_FILE_CHANGED");
    return current;
  }
  const [mixFile, guideFile] = await Promise.all([
    verifyIdentity(input.mixture, mixture.identity),
    verifyIdentity(input.guide, guide.identity),
  ]);
  if (mixFile.dev === guideFile.dev && mixFile.ino === guideFile.ino)
    throw new BridgeError(
      "Mixture and guide must be distinct local files.",
      "INVALID_ARGUMENT",
    );
  const { sampleRate } = mixture.info;
  const stems = await separateLead(
    mixture.pcm,
    sampleRate,
    guide.pcm,
    guide.info.sampleRate,
    () => ensureActive(signal),
  );

  // No fades or independent normalization. Protect both stems and their sum.
  let highest = -Infinity;
  for (const pcm of [mixture.pcm, stems.lead, stems.residual]) {
    await setImmediate();
    ensureActive(signal);
    const { estimatedTruePeakDbtp } = measureLoudness(pcm, sampleRate);
    highest = Math.max(highest, estimatedTruePeakDbtp ?? -Infinity);
  }
  const gainDb = Math.min(0, peakCeilingDbtp - highest - 0.001);
  const { output, addOutput } = outputSet();
  const files = [];
  const frames = mixture.pcm[0]!.length;
  for (const [i, id] of ids.entries()) {
    await setImmediate();
    ensureActive(signal);
    const name = path.basename(target.paths[i]!);
    const pcm = stems[id];
    const wav = encode(pcm, sampleRate, gainDb);
    const measured = measureLoudness(pcm, sampleRate);
    if ((measured.estimatedTruePeakDbtp ?? -Infinity) > peakCeilingDbtp)
      throw new BridgeError("Stem exceeds peak ceiling.", "AUDIO_EXPORT_FAILED");
    files.push({
      id,
      name,
      fileFingerprint: addOutput(name, wav),
      sampleRate,
      channels: pcm.length,
      frames,
      durationSeconds: frames / sampleRate,
      ...measured,
    });
  }

  // Check the actual PCM24 sum sample by sample before publishing either file.
  const gain = 10 ** (gainDb / 20);
  let maxSumError = 0;
  for (const [c, channel] of mixture.pcm.entries()) {
    const lead = stems.lead[c]!;
    const residual = stems.residual[c]!;
    for (let i = 0; i < frames; i++) {
      const sum = lead[i]! + residual[i]!;
      maxSumError = Math.max(maxSumError, Math.abs(sum - channel[i]! * gain));
      channel[i] = sum;
    }
  }
  const recombined = measureLoudness(mixture.pcm, sampleRate);
  if (
    !(maxSumError <= 2 ** -23 + Number.EPSILON) ||
    (recombined.estimatedTruePeakDbtp ?? -Infinity) > peakCeilingDbtp
  )
    throw new BridgeError("Stem sum verification failed.", "AUDIO_EXPORT_FAILED");

  // Use the decoded frame clock on readback. Rounding either requested edge
  // can otherwise put a newly exported window outside its own WAV.
  const fileStartSeconds =
    mixture.info.fileStartSeconds + mixture.info.startFrame / sampleRate;
  const summary = {
    action: "export_listening_test",
    mode: input.mode,
    analysisVersion: 1,
    undoRecords: 0,
    projectChanged: false,
    requestedWindow: { startSeconds, endSeconds },
    fileStartSeconds,
    startSeconds: fileStartSeconds,
    endSeconds: fileStartSeconds + frames / sampleRate,
    sources: { mixture: mixture.info, guide: guide.info },
    commonOriginVerified: false,
    format: "wavPcm24",
    files,
    gainDb,
    peakCeilingDbtp,
    recombined: { ...recombined, maxSumError },
    coverage: stems.coverage,
    requiresReview: true,
    method:
      "Guide F0 harmonic soft mask on mixture mid with side suppression. Residual retains side and unmatched content.",
    limitation:
      "Lead is an estimate. Unisons and shared harmonics can leak. Unvoiced or off-center lead can remain in residual.",
  };
  return finishExport(summary, target.folder, directory, output, preview, signal);
}
