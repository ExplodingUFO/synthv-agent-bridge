import { z } from "zod";
import type { ActionDependencies } from "./index.js";
import { BridgeError, BridgeProtocolError } from "../errors.js";
import { readWaveWindow } from "../audio/wave.js";
import { exportWindows } from "../audio/export.js";

const source = z.strictObject({
  filePath: z
    .string()
    .min(1)
    .describe(
      "Absolute path to a regular local WAV export. No URLs or symbolic links.",
    ),
  fileStartSeconds: z
    .number()
    .nonnegative()
    .default(0)
    .describe("Timeline position of file frame zero. Use 0 for full stems."),
  expectedFileFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .describe("SHA-256 from analyze_audio_window."),
});
const window = {
  startSeconds: z
    .number()
    .nonnegative()
    .describe("Inclusive timeline start in seconds."),
  endSeconds: z
    .number()
    .positive()
    .describe("Exclusive timeline end. Up to 30 seconds or 2,000,000 frames."),
  rightsConfirmed: z
    .literal(true)
    .describe("Confirm authorization to use these local audio files."),
};

export function registerAudio({ actions }: ActionDependencies) {
  actions.define(
    "analyze_audio_window",
    {
      title: "Analyze a local WAV window",
      description:
        "Read a bounded mono/stereo WAV export locally and return spectral peaks, band levels, centroid, RMS, peak, relative snapshots and the full file fingerprint. No playback, capture, upload, or live rendering. Re-export after editing.",
      inputSchema: source.partial({ expectedFileFingerprint: true }).extend({
        ...window,
        spectrum: z
          .strictObject({
            offset: z.number().int().nonnegative().default(0),
            limit: z.number().int().positive().max(256).default(128),
          })
          .optional()
          .describe(
            "Optional averaged FFT bin page in dBFS, starting at offset 0 (DC). Frequency = firstHz + array offset × stepHz. A null level denotes zero power. Pin expectedFileFingerprint on later pages.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({
      filePath,
      fileStartSeconds,
      startSeconds,
      endSeconds,
      expectedFileFingerprint,
      spectrum,
    }) => {
      const { analyzeSpectrum, SPECTRUM_BIN_COUNT } = await import(
        "../audio/spectrum.js"
      );
      if (spectrum && spectrum.offset >= SPECTRUM_BIN_COUNT) {
        throw new BridgeError(
          `Spectrum offset must be below ${SPECTRUM_BIN_COUNT}.`,
          "INVALID_ARGUMENT",
        );
      }
      const {
        pcm,
        sampleRate,
        fileFingerprint,
        startFrame,
        endFrame,
        totalFrames,
        bitsPerSample,
      } = await readWaveWindow(
        filePath,
        startSeconds - fileStartSeconds,
        endSeconds - fileStartSeconds,
        expectedFileFingerprint,
      );
      return {
        fileFingerprint,
        fileStartSeconds,
        startFrame,
        endFrameExclusive: endFrame,
        totalFrames,
        bitsPerSample,
        clipStartSeconds: fileStartSeconds + startFrame / sampleRate,
        clipEndSeconds: fileStartSeconds + endFrame / sampleRate,
        ...analyzeSpectrum(pcm, sampleRate, spectrum),
      };
    },
  );

  actions.define(
    "export_audio_window",
    {
      title: "Save aligned WAV clips from local exports",
      description:
        "Use the fingerprints from analyze_audio_window. Save one lossless clip per source in input order. A new folder is created beside the first WAV. No playback, project edit, SynthV Undo, overwrite, or live rendering. Use preview first.",
      inputSchema: z.strictObject({
        ...window,
        sources: z.array(source).min(1).max(8),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ sources, startSeconds, endSeconds }, options) => {
      if (!options)
        throw new BridgeProtocolError(
          "File command requires an explicit execution mode.",
        );
      return exportWindows(sources, startSeconds, endSeconds, options);
    },
  );
}
