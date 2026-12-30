import { z } from "zod";

export const waveSource = z.strictObject({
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
export const timelineWindow = {
  startSeconds: z
    .number()
    .nonnegative()
    .describe("Inclusive timeline start in seconds."),
  endSeconds: z
    .number()
    .positive()
    .describe("Exclusive timeline end. Up to 30 seconds or 2,000,000 frames."),
};

export const rightsConfirmed = z
  .literal(true)
  .describe("Confirm authorization to use these local audio files.");

export const audioWindow = { ...timelineWindow, rightsConfirmed };
export const readSource = waveSource.partial({ expectedFileFingerprint: true });
export const clipSource = readSource.extend(timelineWindow);
