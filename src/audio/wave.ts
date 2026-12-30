import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { BridgeError } from "../errors.js";
import { IpcBudget } from "../ipc/request-context.js";

// IpcBudget requires a timer even when only inheriting cancellation. Avoid
// imposing the ordinary IPC timeout on local reads following a long render.
const MAX_TIMER_MS = 2_147_483_647;
const BLOCK_BYTES = 256 * 1024;
const ZERO_BLOCK = Buffer.alloc(BLOCK_BYTES);
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_FRAMES = 2_000_000;
const MAX_SECONDS = 30;
const MAX_CHUNKS = 4096;

export interface WaveWindow {
  pcm: Float64Array[];
  wav: Buffer;
  fileFingerprint: string;
  sampleRate: number;
  startFrame: number;
  endFrame: number;
  totalFrames: number;
  bitsPerSample: number;
}

interface Format {
  bytes: Buffer;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  floating: boolean;
}

interface FrameRange {
  format: Format;
  startFrame: number;
  endFrame: number;
  totalFrames: number;
}

export interface WaveReadOptions {
  signal?: AbortSignal;
  /** Includes time already spent in the current request. */
  timeoutMs?: number;
}

interface WindowSelection {
  startSeconds: number;
  endSeconds: number;
  fileStartSeconds?: number;
}

function invalidWave(): never {
  throw new BridgeError("Malformed RIFF/WAVE file.", "MALFORMED_WAV");
}

function changed(): never {
  throw new BridgeError(
    "The WAV file changed. Read it again.",
    "AUDIO_FILE_CHANGED",
  );
}

function invalidWindow(): never {
  throw new BridgeError(
    "Select at least one frame within the file, up to 30 seconds and 2,000,000 frames.",
    "INVALID_AUDIO_WINDOW",
  );
}

function invalidPath(): never {
  throw new BridgeError(
    "An absolute local regular .wav file is required.",
    "LOCAL_FILE_REQUIRED",
  );
}

function localPath(filePath: string): string {
  if (
    typeof filePath !== "string" ||
    filePath.length > 32_767 ||
    filePath.includes("\0") ||
    !path.isAbsolute(filePath) ||
    /^[\\/]{2}/u.test(filePath) ||
    path.extname(filePath).toLowerCase() !== ".wav" ||
    filePath.split(path.sep).includes("..")
  )
    invalidPath();
  if (process.platform === "win32") {
    // Exclude root-relative paths, alternate streams and DOS devices, even with extensions.
    if (
      !/^[a-z]:[\\/]/iu.test(filePath) ||
      filePath.slice(2).includes(":") ||
      filePath
        .split(/[\\/]/u)
        .some(
          (part) =>
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(
              part,
            ) || part === "..",
        )
    )
      invalidPath();
  }
  return path.normalize(filePath);
}

async function regularFile(filePath: string): Promise<BigIntStats> {
  const root = path.parse(filePath).root;
  const parts = filePath.slice(root.length).split(path.sep);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    if (!(await lstat(parent)).isDirectory()) invalidPath();
  }
  const entry = await lstat(filePath, { bigint: true });
  if (!entry.isFile()) invalidPath();
  return entry;
}

function verifyFile(before: BigIntStats, current: BigIntStats): void {
  if (
    !current.isFile() ||
    before.dev !== current.dev ||
    before.ino !== current.ino ||
    before.size !== current.size ||
    before.mtimeNs !== current.mtimeNs ||
    before.ctimeNs !== current.ctimeNs
  )
    changed();
}

function parseFormat(bytes: Buffer): Format {
  let tag = bytes.readUInt16LE(0);
  const channels = bytes.readUInt16LE(2);
  const sampleRate = bytes.readUInt32LE(4);
  const blockAlign = bytes.readUInt16LE(12);
  const bitsPerSample = bytes.readUInt16LE(14);
  if (tag === 0xfffe) {
    if (
      bytes.length !== 40 ||
      bytes.readUInt16LE(16) !== 22 ||
      bytes.readUInt16LE(18) !== bitsPerSample
    )
      invalidWave();
    const mask = bytes.readUInt32LE(20);
    if (mask !== 0 && mask !== (channels === 1 ? 4 : 3)) invalidWave();
    // KSDATAFORMAT_SUBTYPE_PCM and IEEE_FLOAT share the last 14 GUID bytes.
    if (bytes.toString("hex", 26) !== "000000001000800000aa00389b71")
      invalidWave();
    tag = bytes.readUInt16LE(24);
  } else if (
    bytes.length !== 16 &&
    (bytes.length !== 18 || bytes.readUInt16LE(16) !== 0)
  ) {
    invalidWave();
  }
  const integer = tag === 1 && [16, 24, 32].includes(bitsPerSample);
  const floating = tag === 3 && bitsPerSample === 32;
  if ((channels !== 1 && channels !== 2) || (!integer && !floating)) {
    throw new BridgeError(
      "Unsupported WAV encoding or channel count.",
      "UNSUPPORTED_WAV_FORMAT",
    );
  }
  if (
    !sampleRate ||
    blockAlign !== channels * (bitsPerSample / 8) ||
    bytes.readUInt32LE(8) !== sampleRate * blockAlign
  )
    invalidWave();
  return { bytes, channels, sampleRate, blockAlign, bitsPerSample, floating };
}

function resolveRange(
  format: Format,
  dataSize: number,
  window: WindowSelection,
): FrameRange {
  const { startSeconds, endSeconds, fileStartSeconds = 0 } = window;
  validateWindow(startSeconds, endSeconds, fileStartSeconds);
  if (!dataSize || dataSize % format.blockAlign) invalidWave();
  const totalFrames = dataSize / format.blockAlign;
  const { sampleRate } = format;
  const startFrame = Math.round((startSeconds - fileStartSeconds) * sampleRate);
  const endPosition = (endSeconds - fileStartSeconds) * sampleRate;
  const endFrame = Math.round(endPosition);
  const frames = endFrame - startFrame;
  // Compare on the original clock when available. For already-subtracted
  // times, allow only roundoff at the integer EOF (e.g. 4800.000000000001).
  const pastEnd =
    window.fileStartSeconds === undefined
      ? endPosition - totalFrames > Number.EPSILON * totalFrames
      : endSeconds > fileStartSeconds + totalFrames / sampleRate;
  if (
    endFrame > totalFrames ||
    pastEnd ||
    frames <= 0 ||
    frames > MAX_FRAMES ||
    frames > MAX_SECONDS * format.sampleRate
  )
    invalidWindow();

  return { format, startFrame, endFrame, totalFrames };
}

// Keep the exact format and sample bytes. Source metadata and cue offsets don't describe the slice.
function makeSlice({ format, startFrame, endFrame }: FrameRange) {
  const frames = endFrame - startFrame;
  const size = frames * format.blockAlign;
  const dataHeader = 20 + format.bytes.length + (format.floating ? 12 : 0);
  const wav = Buffer.alloc(dataHeader + 8 + size + (size & 1));
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(format.bytes.length, 16);
  format.bytes.copy(wav, 20);
  if (format.floating) {
    wav.write("fact", dataHeader - 12);
    wav.writeUInt32LE(4, dataHeader - 8);
    wav.writeUInt32LE(frames, dataHeader - 4);
  }
  wav.write("data", dataHeader);
  wav.writeUInt32LE(size, dataHeader + 4);
  const samples = wav.subarray(dataHeader + 8, dataHeader + 8 + size);
  return { wav, samples };
}

function decode(format: Format, samples: Buffer): Float64Array[] {
  const width = format.bitsPerSample / 8;
  const scale = 2 ** (format.bitsPerSample - 1);
  return Array.from({ length: format.channels }, (_, channel) => {
    const pcm = new Float64Array(samples.length / format.blockAlign);
    for (
      let i = 0, offset = channel * width;
      i < pcm.length;
      i++, offset += format.blockAlign
    ) {
      pcm[i] = format.floating
        ? samples.readFloatLE(offset)
        : samples.readIntLE(offset, width) / scale;
    }
    return pcm;
  });
}

type SelectWindow = (
  sampleRate: number,
  totalFrames: number,
) => WindowSelection;
async function scanWave(
  handle: FileHandle,
  fileSize: number,
  select: SelectWindow,
  check: () => void,
  mode: "capture" | "verify",
  expectedFingerprint?: string,
) {
  // All bytes, including skipped chunks and padding, pass through this reader exactly once.
  const hash = createHash("sha256");
  let position = 0;
  async function read(buffer: Buffer): Promise<Buffer> {
    if (position + buffer.length > fileSize) invalidWave();
    let filled = 0;
    while (filled < buffer.length) {
      check();
      const { bytesRead } = await handle.read(
        buffer,
        filled,
        buffer.length - filled,
        position,
      );
      check();
      if (bytesRead === 0) changed();
      filled += bytesRead;
      position += bytesRead;
    }
    hash.update(buffer);
    return buffer;
  }

  const header = await read(Buffer.alloc(12));
  if (
    header.toString("latin1", 0, 4) !== "RIFF" ||
    header.toString("latin1", 8) !== "WAVE" ||
    header.readUInt32LE(4) !== fileSize - 8
  )
    invalidWave();

  const scratch = Buffer.allocUnsafe(BLOCK_BYTES);
  let slice: ReturnType<typeof makeSlice> | undefined;
  let hasSignal = false;
  async function readPayload(size: number, audio?: FrameRange): Promise<void> {
    for (let offset = 0; offset < size; offset += scratch.length) {
      const block = await read(
        scratch.subarray(0, Math.min(size - offset, scratch.length)),
      );
      if (!audio) continue;
      const { format, startFrame, endFrame } = audio;
      const first = startFrame * format.blockAlign;
      const from = Math.max(first - offset, 0);
      const to = Math.min(endFrame * format.blockAlign - offset, block.length);
      // Float samples cannot straddle blocks. Check even outside the selected window.
      if (format.floating) {
        for (let i = 0; i < block.length; i += 4) {
          // IEEE 754: ignore the sign (including -0) and reject all-ones exponents.
          const magnitude = block.readUInt32LE(i) & 0x7fff_ffff;
          if (magnitude >= 0x7f80_0000) invalidWave();
          if (!slice && magnitude !== 0 && i >= from && i < to)
            hasSignal = true;
        }
      }
      if (from >= to) continue;
      if (slice) {
        block.copy(slice.samples, offset + from - first, from, to);
      } else if (!format.floating && !hasSignal) {
        // Integer PCM silence is all zero bytes, even across split 24-bit samples.
        hasSignal = block.compare(ZERO_BLOCK, 0, to - from, from, to) !== 0;
      }
    }
  }

  let format: Format | undefined;
  let factFrames: number | undefined;
  let range: FrameRange | undefined;
  for (let chunks = 0; position < fileSize; chunks++) {
    if (chunks >= MAX_CHUNKS) invalidWave();
    const chunk = await read(Buffer.alloc(8));
    const id = chunk.toString("latin1", 0, 4);
    const size = chunk.readUInt32LE(4);
    if (position + size + (size & 1) > fileSize) invalidWave();
    if (id === "fmt ") {
      if (format || ![16, 18, 40].includes(size)) invalidWave();
      format = parseFormat(await read(Buffer.alloc(size)));
    } else if (id === "fact") {
      if (factFrames !== undefined || size !== 4) invalidWave();
      factFrames = (await read(Buffer.alloc(4))).readUInt32LE(0);
    } else if (id === "data") {
      if (!format || range) invalidWave();
      const window = select(format.sampleRate, size / format.blockAlign);
      range = resolveRange(format, size, window);
      if (mode === "capture") slice = makeSlice(range);
      await readPayload(size, range);
    } else if (id === "LIST") {
      // A wave list is an alternative segmented audio stream, not metadata.
      if (
        size < 4 ||
        (await read(Buffer.alloc(4))).toString("latin1") === "wavl"
      )
        invalidWave();
      await readPayload(size - 4);
    } else {
      await readPayload(size);
    }
    if (size & 1 && (await read(Buffer.alloc(1)))[0] !== 0) invalidWave();
  }
  if (!range || (factFrames !== undefined && factFrames !== range.totalFrames))
    invalidWave();
  const fileFingerprint = hash.digest("hex");
  if (
    expectedFingerprint !== undefined &&
    fileFingerprint !== expectedFingerprint
  )
    changed();
  return { range, slice, fileFingerprint, hasSignal };
}

/** Round both endpoints to nearest frames. The guard is the full source's lowercase SHA-256 hex. */
export async function readWaveWindow(
  filePath: string,
  startSeconds: number,
  endSeconds: number,
  expectedFingerprint?: string,
  options?: WaveReadOptions,
): Promise<WaveWindow> {
  return readMappedWave(
    filePath,
    () => ({ startSeconds, endSeconds }),
    expectedFingerprint,
    options,
  );
}

function validateWindow(
  startSeconds: number,
  endSeconds: number,
  fileStartSeconds: number,
) {
  if (
    !Number.isFinite(startSeconds) ||
    !Number.isFinite(endSeconds) ||
    !Number.isFinite(fileStartSeconds) ||
    startSeconds < fileStartSeconds ||
    endSeconds <= startSeconds ||
    endSeconds > startSeconds + MAX_SECONDS
  ) {
    invalidWindow();
  }
}

/** Resolve integer-frame clocks from the actual header in the same pass as
 * fingerprint verification. No cached metadata or second open. */
export async function readMappedWave(
  filePath: string,
  select: SelectWindow,
  expectedFingerprint?: string,
  { signal, timeoutMs = MAX_TIMER_MS }: WaveReadOptions = {},
): Promise<WaveWindow> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS)
    throw new BridgeError("Invalid WAV timeout.", "INVALID_ARGUMENT");
  const budget = new IpcBudget(timeoutMs);
  function check() {
    budget.check();
    if (signal?.aborted)
      throw new BridgeError("WAV read cancelled.", "BRIDGE_CANCELLED");
  }
  const { range, slice, fileFingerprint } = await readWaveFile(
    filePath,
    select,
    check,
    "capture",
    expectedFingerprint,
  );
  check();
  if (!slice) invalidWave();
  const { format, startFrame, endFrame, totalFrames } = range;
  const pcm = decode(format, slice.samples);
  check();
  return {
    pcm,
    wav: slice.wav,
    fileFingerprint,
    sampleRate: format.sampleRate,
    startFrame,
    endFrame,
    totalFrames,
    bitsPerSample: format.bitsPerSample,
  };
}

/** Verify a render using its own cancellation and settle deadline, without a PCM copy. */
export async function verifyWaveWindow(
  filePath: string,
  startSeconds: number,
  endSeconds: number,
  check: () => void,
) {
  const { range, fileFingerprint, hasSignal } = await readWaveFile(
    filePath,
    () => ({ startSeconds, endSeconds }),
    check,
    "verify",
  );
  check();
  const { channels, sampleRate, bitsPerSample } = range.format;
  return {
    fileFingerprint,
    sampleRate,
    totalFrames: range.totalFrames,
    channels,
    bitsPerSample,
    hasSignal,
  };
}

async function readWaveFile(
  filePath: string,
  select: SelectWindow,
  check: () => void,
  mode: "capture" | "verify",
  expectedFingerprint?: string,
) {
  check();
  const source = localPath(filePath);
  if (
    expectedFingerprint !== undefined &&
    (typeof expectedFingerprint !== "string" ||
      !/^[0-9a-f]{64}$/u.test(expectedFingerprint))
  )
    changed();
  try {
    const before = await regularFile(source);
    if (before.size > MAX_FILE_BYTES) {
      throw new BridgeError(
        "WAV file exceeds 512 MiB.",
        "AUDIO_FILE_TOO_LARGE",
      );
    }
    const flags =
      constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    const handle = await open(source, flags);
    try {
      verifyFile(before, await handle.stat({ bigint: true }));
      try {
        return await scanWave(
          handle,
          Number(before.size),
          select,
          check,
          mode,
          expectedFingerprint,
        );
      } finally {
        check();
        // A concurrent rewrite can also surface as a parsing error.
        verifyFile(before, await handle.stat({ bigint: true }));
        verifyFile(before, await regularFile(source).catch(changed));
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    check();
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(
      "The local WAV file could not be read.",
      "AUDIO_FILE_READ_FAILED",
    );
  }
}
