import { randomUUID } from "node:crypto";
import type { AnalysisState } from "./analysis.js";
import type { Attributes, PlanRequest } from "./contract.js";
import { digest, ensure } from "./phrase.js";

/** Bounded, process-local evidence. Handles never carry write authority. */
export class EvidenceStore<T> {
  private readonly items = new Map<string, T>();
  clear() {
    this.items.clear();
  }
  add(value: T) {
    const id = randomUUID();
    if (this.items.size >= 32)
      this.items.delete(this.items.keys().next().value!);
    this.items.set(id, value);
    return id;
  }
  get(id: string) {
    const value = this.items.get(id);
    ensure(
      value,
      "Re-analyze this phrase in the current MCP session.",
      "SOURCE_MISMATCH",
    );
    return value;
  }
}

export function planTrial(state: AnalysisState, input: PlanRequest) {
  const { phrase } = state;
  ensure(
    input.writeScope.every((n) => phrase.selected.includes(n)),
    "Only selected notes can be edited.",
    "CONTEXT_SCOPE_MISMATCH",
  );
  const seen = new Set<string>();
  const changes = input.variables.map((v) => {
    const key = [v.noteIndex, v.phonemeIndex, v.field].join(":");
    ensure(
      !seen.has(key),
      "Each phoneme field may be changed only once per plan.",
    );
    seen.add(key);
    const note = phrase.score.notes.find((n) => n.noteIndex === v.noteIndex);
    ensure(
      note && input.writeScope.includes(v.noteIndex),
      "Variable outside the write scope.",
      "CONTEXT_SCOPE_MISMATCH",
    );
    ensure(
      note.phones[v.phonemeIndex - 1] === v.symbol,
      "Recheck the phoneme inventory and symbol.",
      "BOUNDARY_UNCERTAIN",
    );
    const before = note.phonemeAttributes[v.phonemeIndex - 1]?.[v.field];
    const original = phrase.live?.host.notes.find(
      (n) => n.noteIndex === note.noteIndex,
    )?.phonemeAttributes;
    ensure(
      before !== undefined &&
        (!phrase.live ||
          (original && digest(original) === digest(note.phonemeAttributes))) &&
        note.phonemeAttributes.length === note.phones.length,
      "A reversible trial needs the original value and complete phoneme array.",
      "RESTORE_UNVERIFIED",
    );
    const delta = v.field === "leftOffset" ? v.deltaMs / 1000 : v.delta;
    const after = before + delta;
    ensure(
      Number.isFinite(after) && before !== after,
      "Use a representable nonzero delta.",
    );
    return {
      ...v,
      before,
      delta,
      after,
      unit: v.field === "leftOffset" ? "seconds" : "hostUnits",
      reason: input.goal,
      verifyWith: phrase.score.notes
        .filter((n) => Math.abs(n.noteIndex - v.noteIndex) <= 1)
        .map((n) => n.noteIndex),
    };
  });
  const baseline = phrase.score.notes
    .filter((n) => changes.some((v) => v.noteIndex === n.noteIndex))
    .map((n) => ({
      noteIndex: n.noteIndex,
      phonemeChanges: { phonemeAttributes: n.phonemeAttributes },
    }));
  const candidates = [
    [],
    ...changes.map((c) => [c]),
    ...(changes.length > 1 ? [changes] : []),
  ]
    .slice(0, input.maxCandidatesIncludingBaseline)
    .map((edits, i) => {
      const attributes = new Map<number, Attributes>();
      for (const edit of edits) {
        const { noteIndex, phonemeIndex, field, after } = edit;
        let attrs = attributes.get(noteIndex);
        if (!attrs) {
          attrs = baseline
            .find((n) => n.noteIndex === noteIndex)!
            .phonemeChanges.phonemeAttributes.map((a) => ({ ...a }));
          attributes.set(noteIndex, attrs);
        }
        attrs[phonemeIndex - 1]![field] = after;
      }
      const noteEdits = [...attributes].map(
        ([noteIndex, phonemeAttributes]) => ({
          noteIndex,
          phonemeChanges: { phonemeAttributes },
        }),
      );
      return { candidateIndex: i + 1, changes: edits, noteEdits };
    });
  return {
    state,
    baseline,
    candidates,
    summary: {
      sourceStateId: phrase.stateId,
      mode: phrase.live ? "live" : "offline",
      writeScope: input.writeScope,
      autoCommit: false,
      requireIsolatedTrial: true,
      rangeCheck: "hostPreviewRequired",
      candidates,
      locks: {
        writeFields: ["leftOffset", "strength"],
        otherFields: "locked",
        singerIdentity: "unverified",
        activeRetake: "unverified",
        perceivedTimbre: "listen",
      },
      listeningWindow: {
        startSeconds: state.startSeconds,
        endSeconds: state.endSeconds,
      },
      nextAction: phrase.live
        ? "previewIsolatedCandidate"
        : "compareExistingAudio",
    },
  };
}
export type DictionPlan = ReturnType<typeof planTrial>;
