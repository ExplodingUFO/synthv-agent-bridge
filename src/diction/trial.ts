import { trialCauseCodes, type trialStages } from "./trial-progress.js";
import path from "node:path";
import { lockState } from "./locks.js";
import { analyzeSpectrum } from "../audio/spectrum.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { withLease } from "../audio/render.js";
import { BridgeError } from "../errors.js";
import { runRenderReadback, runWithIpcRecovery } from "../ipc/request-context.js";
import type { FileIpcClient } from "../ipc/file-ipc-client.js";
import type { JsonRecord } from "../records.js";
import { alignSection, measureSection, readSection } from "./analysis.js";
import { compareTimbre, profileTimbre } from "../audio/timbre.js";
import {
  digest,
  ensure,
  readPhrase,
  type Phrase,
  type LivePhrase,
} from "./phrase.js";
import type { DictionPlan } from "./plan.js";
import type { TrialRequest } from "./contract.js";

export interface TrialDriver {
  readonly authorization: AbortSignal;
  readonly requestSignal: AbortSignal;
  verify(live: LivePhrase, scope: number[], writes: number): void;
  edit(
    live: LivePhrase,
    edits: DictionPlan["baseline"],
    stage: "probe" | "restore",
    preview: boolean,
  ): Promise<JsonRecord>;
  render(args: JsonRecord, preview: boolean): Promise<JsonRecord>;
}
const rendered = z.object({
  verified: z.literal(true),
  prefix: z.string(),
  files: z
    .array(
      z.object({
        filePath: z.string(),
        fileFingerprint: z.string(),
        sampleRate: z.number(),
        channels: z.number(),
      }),
    )
    .length(1),
});
const windowHash = (wave: { pcm: Float64Array[] }) => {
  const hash = createHash("sha256");
  for (const samples of wave.pcm) hash.update(samples);
  return hash.digest("hex");
};

const postNoteGuards = z
  .array(z.object({
    noteIndex: z.number().int().positive(),
    fingerprint: z.string().min(1),
  }))
  .min(1)
  .max(8);

function verifyCandidate(
  original: LivePhrase,
  current: LivePhrase,
  candidate: DictionPlan["candidates"][number],
  guards: ReadonlyMap<number, string>,
) {
  const { notes: before, ...locked } = original.host;
  const { notes: after, ...now } = current.host;
  const same =
    before.length === after.length &&
    digest(locked) === digest(now) &&
    before.every((a, i) => {
      const b = after[i]!;
      const edit = candidate.noteEdits.find((e) => e.noteIndex === a.noteIndex);
      if (!edit) return digest(a) === digest(b);
      const {
        fingerprint: beforeGuard,
        phonemeAttributes: baseline,
        ...other
      } = a;
      const { fingerprint, phonemeAttributes: actual, ...currentOther } = b;
      const expected = edit.phonemeChanges.phonemeAttributes;
      return (
        beforeGuard !== fingerprint &&
        guards.get(a.noteIndex) === fingerprint &&
        digest(other) === digest(currentOther) &&
        baseline?.length === expected.length &&
        actual?.length === expected.length &&
        expected.every(
          (values, j) =>
            Object.keys(values).length === Object.keys(baseline[j]!).length &&
            Object.keys(values).length === Object.keys(actual[j]!).length &&
            Object.entries(values).every(([k, v]) => {
              const x = actual[j]![k];
              if (x === undefined || v === undefined) return false;
              // The host writes a whole array. Only the explicitly listed
              // scalar may round, and only under its exact post-write guard.
              const change = candidate.changes.find(
                (c) =>
                  c.noteIndex === a.noteIndex &&
                  c.phonemeIndex === j + 1 &&
                  c.field === k,
              );
              const initial = baseline[j]![k];
              if (!change) return x === initial && v === initial;
              return (
                change.before === initial &&
                change.after === v &&
                x !== initial &&
                Math.abs(x - v) <= 1e-6 * Math.max(1, Math.abs(v))
              );
            }),
        )
      );
    });
  ensure(
    same,
    "A locked field or requested phoneme differs on readback.",
    "LOCKED_FIELD_CHANGED",
  );
}

async function comparePhones(
  state: DictionPlan["state"],
  candidate: DictionPlan["candidates"][number],
  test: Awaited<ReturnType<typeof readSection>>,
  unchanged: boolean,
  measured: ReturnType<typeof measureSection>,
) {
  const original = state.aligned;
  if (!original) return;
  try {
    const current = unchanged
      ? original
      : await alignSection(state.phrase, test, state.input, measured);
    if (
      !current ||
      current.summary.modelFingerprint !== original.summary.modelFingerprint ||
      current.summary.vocabularyFingerprint !==
        original.summary.vocabularyFingerprint
    )
      return { status: "modelChanged", changes: [] };
    const changes = original.words.flatMap((word, w) =>
      word.phones.flatMap((phone, i) => {
        if (
          !candidate.changes.some(
            (c) =>
              c.noteIndex === word.noteIndex &&
              c.phonemeIndex === phone.phonemeIndex,
          )
        )
          return [];
        const next = current.words[w]?.phones[i];
        const delta =
          phone.onsetMs !== null &&
          next?.onsetMs != null &&
          next.modelPhone === phone.modelPhone
            ? next.onsetMs - phone.onsetMs
            : null;
        return [
          {
            noteIndex: word.noteIndex,
            phonemeIndex: phone.phonemeIndex,
            modelPhone: phone.modelPhone,
            onsetDeltaMs: delta,
            baselineRangeMs: phone.onsetRangeMs,
            candidateRangeMs: next?.onsetRangeMs ?? null,
          },
        ];
      }),
    );
    return { status: "review", changes };
  } catch (error) {
    // Restoration has already been verified. Preserve the receipt and files
    // when optional model inference fails after a successful audition.
    return {
      status: "unavailable",
      cause: error instanceof BridgeError ? error.code : "ALIGNMENT_UNRESOLVED",
      changes: [],
    };
  }
}

function differences(
  before: ReturnType<typeof measureSection>,
  after: ReturnType<typeof measureSection>,
  scope: number[],
) {
  return after.items.map((item, i) => {
    const original = before.items[i]!;
    const deltas: Record<string, number | null> = {};
    for (const [k, v] of Object.entries(item.measured)) {
      if (!k.endsWith("Ms") && k !== "stablePitchCoverage") continue;
      const old = original.measured[k as keyof typeof original.measured];
      deltas[k] =
        typeof old === "number" && typeof v === "number" ? v - old : null;
    }
    const level = item.evidence.rmsDbfs,
      previous = original.evidence.rmsDbfs;
    return {
      noteIndex: item.noteIndex,
      target: item.noteIndices.some((n) => scope.includes(n)),
      deltas,
      levelDeltaDb:
        level === null || previous === null ? null : level - previous,
      frictionFrameDelta:
        item.evidence.frictionFrames - original.evidence.frictionFrames,
    };
  });
}

interface TrialProgress {
  stage: (typeof trialStages)[number];
  completedFiles: number;
  interrupted?: { error: unknown };
}

function errorCode(error: unknown) {
  return error instanceof BridgeError ? error.code : "TRIAL_FAILED";
}

function trialCause(error: unknown) {
  const code = errorCode(error);
  return trialCauseCodes.has(code) ? code : "TRIAL_FAILED";
}

function trialFailure(progress: TrialProgress, error: unknown) {
  const { stage, completedFiles, interrupted } = progress;
  const restored = stage === "restored" || stage === "baselineFound";
  const details = error instanceof BridgeError
    ? error.details as JsonRecord | undefined
    : undefined;
  const unknownProbe =
    !(error instanceof BridgeError) ||
    error.code === "RESTORE_UNVERIFIED" ||
    details?.outcomeUnknown ||
    details?.partialWritePossible ||
    details?.undoRequired;
  const uncertain = !restored && (stage !== "probe" || unknownProbe);
  const cause = interrupted ? interrupted.error : error;
  const causeDetails = cause instanceof BridgeError
    ? cause.details as JsonRecord | undefined
    : undefined;
  return new BridgeError(
    uncertain
      ? "Recovery unverified. Check the receipt and re-read the isolated phrase before editing. Do not undo blindly."
      : "Audition interrupted.",
    uncertain ? "RESTORE_UNVERIFIED" : errorCode(cause),
    {
      cause: trialCause(cause),
      ...(interrupted && !restored ? { recoveryCause: trialCause(error) } : {}),
      stage,
      restored,
      completedFiles,
      partialWritePossible: true,
      // A later edit may own Undo. Distinguish a verified probe left without
      // compensation from an ambiguous write or missing final readback.
      residual: !uncertain
        ? "none"
        : stage === "probeConfirmed" || stage === "candidateVerified"
          ? "probeNotRestored"
          : "unknown",
      ...(uncertain ? { outcomeUnknown: true } : { undoRequired: false }),
      ...(typeof causeDetails?.prefix === "string" &&
      /^sv[a-f0-9]{1,64}$/u.test(causeDetails.prefix)
        ? { prefix: causeDetails.prefix }
        : {}),
    },
  );
}

/** One isolated audition. A probe and its restoration are separate, individually
 * guarded host commands. Never restore over an unconfirmed or superseded edit. */
export async function runTrial(
  client: FileIpcClient,
  plan: DictionPlan,
  request: TrialRequest,
  driver: TrialDriver,
  preview: boolean,
) {
  const { state } = plan;
  const { phrase, input } = state;
  const original = phrase.live;
  const candidate = plan.candidates[request.candidateIndex - 1];
  ensure(candidate, "Unknown candidate.");
  const canonical = (p: string) =>
    path.normalize(p).normalize("NFC").toLowerCase();
  ensure(
    original &&
      path.isAbsolute(request.projectFile) &&
      path.isAbsolute(request.originalProjectFile) &&
      original.fileName === request.projectFile &&
      canonical(request.originalProjectFile) !== canonical(request.projectFile),
    "Use a separately saved, explicitly confirmed experiment project. Offline scores cannot authorize writes.",
    "TRIAL_ISOLATION_UNAVAILABLE",
  );
  const { trackIndex, groupIndex } = original.host;
  const scope = candidate.noteEdits.map((e) => e.noteIndex);
  const restore = plan.baseline.filter((e) => scope.includes(e.noteIndex));
  const read = async () => {
    const fresh = await readPhrase(client, {
      trackIndex,
      groupIndex,
      noteIndices: phrase.selected,
      contextNotes: input.contextNotes,
      pvZeroProjectSeconds: input.pvZeroProjectSeconds,
    });
    ensure(
      fresh.live &&
        fresh.live.session === original.session &&
        fresh.live.fileName === original.fileName,
      "Session or project changed.",
      "SYNTHV_SESSION_CHANGED",
    );
    ensure(
      fresh.live.stopped,
      "Stop playback before auditioning.",
      "TRANSPORT_NOT_STOPPED",
    );
    return fresh as Phrase & { live: LivePhrase };
  };
  const assertOriginal = async () => {
    const current = await read();
    ensure(
      current.stateId === phrase.stateId,
      "The phrase, timing or locked fields changed. Analyze again.",
      "LOCKED_FIELD_CHANGED",
    );
  };
  const renderArgs = {
    projectFile: request.projectFile,
    outputDirectory: request.outputDirectory,
    suffixes: [request.suffix],
    startSeconds: state.startSeconds,
    endSeconds: state.endSeconds,
    rightsConfirmed: true,
    timeoutMs: request.timeoutMs,
  };
  let progress: TrialProgress | undefined;
  const perform = async () => {
    driver.verify(original, plan.summary.writeScope, scope.length ? 4 : 1);
    await assertOriginal();
    const lock = await lockState(client, original, scope);
    const verifyLock = async (live: LivePhrase) =>
      ensure(
        (await lockState(client, live, scope)) === lock,
        "Track mix, raw attributes or tracked takes changed.",
        "LOCKED_FIELD_CHANGED",
      );
    const pinned = await readSection(
      phrase,
      input.lead,
      input.pvZeroProjectSeconds,
      input.paddingSeconds,
    );
    const panel = await driver.render(renderArgs, true);
    const preflight = scope.length
      ? await driver.edit(original, candidate.noteEdits, "probe", true)
      : undefined;
    if (preview)
      return {
        action: "run_diction_trial",
        outcome: "preview",
        wrote: false,
        wouldChange: !!scope.length,
        projectChanged: false,
        undoRecords: 0,
        candidate,
        preflight,
        plannedRenders: scope.length ? 2 : 1,
        locks: plan.summary.locks,
      };
    const exportLead = async () => {
      const result = await driver.render(renderArgs, false);
      const file = rendered.parse(result).files[0]!;
      ensure(
        result.bypassEffects === panel.bypassEffects &&
          result.bypassGain === panel.bypassGain,
        "Render panel settings changed.",
        "RENDER_STALE",
      );
      return file;
    };
    const load = async (file: Awaited<ReturnType<typeof exportLead>>) =>
      readSection(
        phrase,
        {
          filePath: file.filePath,
          sourceKind: "lead",
          effects: panel.bypassEffects === true ? "bypassed" : "unknown",
          expectedFileFingerprint: file.fileFingerprint,
        },
        input.pvZeroProjectSeconds,
        input.paddingSeconds,
      );
    // A matching name or a stopped transport alone cannot authenticate a stem.
    const baseline = await exportLead();
    const base = await load(baseline);
    ensure(
      base.wave.sampleRate === pinned.wave.sampleRate &&
        base.wave.pcm.length === pinned.wave.pcm.length &&
        windowHash(base.wave) === windowHash(pinned.wave),
      "The fresh baseline does not reproduce the analyzed lead. Check the stem and clock.",
      "SOURCE_MISMATCH",
    );
    await runRenderReadback(assertOriginal);
    await runRenderReadback(() => verifyLock(original));
    const common = {
      action: "run_diction_trial",
      outcome: "changed",
      verified: true,
      projectChanged: false,
      autoCommit: false,
      requiresReview: true,
      candidateIndex: request.candidateIndex,
      locks: plan.summary.locks,
      startSeconds: state.startSeconds,
      endSeconds: state.endSeconds,
    };
    if (!scope.length)
      return {
        ...common,
        files: [baseline],
        restored: true,
        changedCount: 1,
        undoRecords: 0,
      };
    const files = [baseline];
    const change = async (
      live: LivePhrase,
      edits: DictionPlan["baseline"],
      stage: "probe" | "restore",
    ) => {
      const receipt = await driver.edit(live, edits, stage, false);
      const guards = postNoteGuards.safeParse(receipt.postNoteGuards);
      ensure(
        receipt.verified === true &&
          receipt.undoRecords === 1 &&
          receipt.outcome === "changed" &&
          receipt.changedCount === edits.length &&
          guards.success &&
          guards.data.length === edits.length &&
          guards.data.every((g, i) => g.noteIndex === edits[i]!.noteIndex),
        "Missing verified edit receipt.",
        "RESTORE_UNVERIFIED",
      );
      return new Map(guards.data.map((g) => [g.noteIndex, g.fingerprint]));
    };
    const checkCaller = () =>
      ensure(
        !driver.requestSignal.aborted,
        "Audition cancelled.",
        "BRIDGE_CANCELLED",
      );
    checkCaller();
    const status: TrialProgress = { stage: "probe", completedFiles: 1 };
    progress = status;
    const probeGuards = await runRenderReadback(() =>
      change(original, candidate.noteEdits, "probe"),
    );
    status.stage = "probeConfirmed";
    let candidateId: string | undefined;
    const checkCandidate = (current: Phrase & { live: LivePhrase }) => {
      ensure(
        current.score.blicksPerQuarter === phrase.score.blicksPerQuarter &&
          digest(current.score.tempos) === digest(phrase.score.tempos),
        "The trial time axis changed.",
        "LOCKED_FIELD_CHANGED",
      );
      verifyCandidate(original, current.live, candidate, probeGuards);
    };
    try {
      checkCaller();
      const current = await runRenderReadback(read);
      checkCandidate(current);
      candidateId = current.stateId;
      await runRenderReadback(() => verifyLock(current.live));
      status.stage = "candidateVerified";
      checkCaller();
      files.push(await runRenderReadback(exportLead));
      status.completedFiles = files.length;
    } catch (error) {
      // A transient interruption before the first snapshot can be recovered
      // from the host's exact probe guards. Never retry a failed state guard.
      const code = errorCode(error);
      const transient = [
        "BRIDGE_CANCELLED", "BRIDGE_TIMEOUT", "BRIDGE_BUSY", "BRIDGE_UNAVAILABLE",
      ].includes(code);
      const conflict = [
        "SYNTHV_SESSION_CHANGED", "RENDER_TARGET_MISMATCH", "TRANSPORT_NOT_STOPPED",
        "LOCKED_FIELD_CHANGED", "SOURCE_MISMATCH", "ACCESS_DENIED",
      ].includes(code);
      if (conflict || (status.stage === "probeConfirmed" && !transient))
        throw error;
      status.interrupted = { error };
    }
    const baselineFound = await runWithIpcRecovery(
      original.session,
      driver.authorization,
      10_000,
      async (budget) => {
        const latest = await read();
        budget.check();
        // Someone else may already have undone the probe. Check the locks
        // but never manufacture a second write or claim two Undo records.
        if (latest.stateId === phrase.stateId) {
          await verifyLock(latest.live);
          return true;
        }
        if (candidateId === undefined) checkCandidate(latest);
        else
          ensure(
            latest.stateId === candidateId,
            "The candidate was edited. Automatic recovery stopped.",
            "LOCKED_FIELD_CHANGED",
          );
        await verifyLock(latest.live);
        budget.check();
        status.stage = "restoreAttempted";
        const restoredGuards = await change(latest.live, restore, "restore");
        status.stage = "restoreConfirmed";
        ensure(
          restore.every(({ noteIndex }) =>
            restoredGuards.get(noteIndex) ===
              original.host.notes.find((n) => n.noteIndex === noteIndex)?.fingerprint,
          ),
          "The restored notes did not match the baseline.",
          "LOCKED_FIELD_CHANGED",
        );
        await assertOriginal();
        await verifyLock(original);
        return false;
      },
    );
    status.stage = baselineFound ? "baselineFound" : "restored";
    if (status.interrupted) throw status.interrupted.error;
    checkCaller();
    ensure(!baselineFound, "The probe was reverted externally.", "LOCKED_FIELD_CHANGED");
    const test = await load(files[1]!);
    ensure(
      test.wave.sampleRate === base.wave.sampleRate &&
        test.wave.pcm.length === base.wave.pcm.length,
      "Inconsistent output format.",
      "RENDER_STALE",
    );
    const unchanged = windowHash(test.wave) === windowHash(base.wave);
    const spectrum = z.object({
      bandEdgesHz: z.array(z.number()),
      rmsDbfs: z.number().nullable(),
      bandDbfs: z.array(z.number().nullable()),
    });
    const shape = (section: typeof base) => {
      const m = spectrum.parse(
        analyzeSpectrum(section.wave.pcm, section.wave.sampleRate),
      );
      return {
        bandEdgesHz: m.bandEdgesHz,
        relative: m.bandDbfs.map((db) =>
          db === null || m.rmsDbfs === null ? null : db - m.rmsDbfs,
        ),
      };
    };
    const a = shape(base),
      b = unchanged ? a : shape(test);
    const before = measureSection(phrase, base, input),
      after = unchanged ? before : measureSection(phrase, test, input);
    const profile = (section: typeof base, measures: typeof before) =>
      profileTimbre(
        section.wave.pcm,
        section.wave.sampleRate,
        measures.pitches,
        measures.settings.pitchHopMs,
      );
    const originalProfile = profile(base, before);
    const phoneReview = await comparePhones(
      state,
      candidate,
      test,
      unchanged,
      after,
    );
    checkCaller();
    return {
      ...common,
      restored: true,
      files,
      undoRecords: 2,
      changedCount: 2,
      changes: candidate.changes,
      acousticResult: unchanged ? "noAudibleEvidence" : "reviewListeningTest",
      deltas: differences(before, after, scope),
      diagnostics: after.diagnostics,
      ...(phoneReview ? { phoneReview } : {}),
      timbreReview: {
        ...compareTimbre(
          originalProfile,
          unchanged ? originalProfile : profile(test, after),
        ),
        bandEdgesHz: a.bandEdgesHz,
        levelNormalizedBandDeltaDb: b.relative.map((value, i) => {
          const old = a.relative[i];
          return value === null || old == null ? null : value - old;
        }),
        singerIdentity: "unverified",
        perceivedChange: "listen",
      },
    };
  };
  if (preview) return perform();
  try {
    return await withLease(client.paths.lockFile + ".diction", perform);
  } catch (error) {
    if (!progress) throw error;
    throw trialFailure(progress, error);
  }
}
