import { basename } from "node:path";
import { BridgeError } from "../errors.js";
import type { JsonRecord } from "../records.js";

/** Per-server receipts survive a dropped reply, without storing input paths,
 * session credentials, lyrics, listening labels or disclosure mappings. */
export class AudioReceipts {
  private readonly recent = new Map<string, JsonRecord>();
  get(id: string) {
    return this.recent.get(id);
  }
  async run(
    traceId: string,
    action: string,
    operation: () => Promise<JsonRecord>,
  ) {
    const receipt: JsonRecord = {
      traceId,
      action,
      state: "running",
      outcome: "unknown",
    };
    this.recent.set(traceId, receipt);
    while (this.recent.size > 100)
      this.recent.delete(this.recent.keys().next().value!);
    try {
      const result = await operation();
      for (const key of [
        "outcome",
        "verified",
        "changedCount",
        "undoRecords",
        "renderId",
        "renderStrategy",
        "prefix",
        "projectChanged",
        "restored",
        "candidateIndex",
        "acousticResult",
        "outputFolder",
        "manifestFile",
        "revealFile",
      ]) {
        const field = result[key];
        if (["string", "number", "boolean"].includes(typeof field))
          receipt[key] = field;
      }
      if (Array.isArray(result.files))
        receipt.files = result.files.slice(0, 8).map((f: JsonRecord) => ({
          name: typeof f.filePath === "string" ? basename(f.filePath) : f.name,
          fileFingerprint: f.fileFingerprint,
          sampleRate: f.sampleRate,
          frames: f.frames ?? f.totalFrames,
        }));
      receipt.state = "completed";
      return result;
    } catch (error) {
      const details =
        error instanceof BridgeError
          ? (error.details as JsonRecord | undefined)
          : undefined;
      receipt.state = "failed";
      receipt.code =
        error instanceof BridgeError ? error.code : "AUDIO_COMMAND_FAILED";
      receipt.outcome =
        details?.outcomeUnknown || details?.partialWritePossible
          ? "unknown"
          : "failed";
      for (const key of [
        "prefix",
        "undoRequired",
        "restored",
        "completedFiles",
        "stage",
        "residual",
        "recoveryCause",
      ])
        if (details?.[key] !== undefined) receipt[key] = details[key];
      throw error;
    }
  }
}
