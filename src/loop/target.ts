import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { type LoopConfig, type Call, requireState } from "./contract.js";
import { BridgeError } from "../errors.js";

const handle = z.string().min(1);
const note = z.looseObject({ noteIndex: z.number(), detune: z.number() });
const notes = z.object({
  projectFile: z.string(),
  track: z.looseObject({ name: z.string(), bounced: z.boolean() }),
  groups: z.array(
    z.looseObject({
      groupIndex: z.number(),
      notes: z.array(note),
      contextId: handle,
    }),
  ),
});
const mixer = z.looseObject({
  trackName: z.string(),
  gainDecibel: z.number(),
  contextId: handle,
  traceId: z.string().optional(),
});
const voice = z.looseObject({
  parameters: z.record(z.string(), z.number().nullable()),
  contextId: handle,
  traceId: z.string().optional(),
});
const receipt = z.object({
  verified: z.literal(true),
  undoRecords: z.literal(1),
  outcome: z.literal("changed"),
});
const close = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

export type ControlValue = number | Record<string, number>;
export function matchesValue(a: ControlValue, b: ControlValue) {
  if (typeof a === "number" || typeof b === "number")
    return typeof a === "number" && typeof b === "number" && close(a, b);
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(
      ([key, n]) => Object.hasOwn(b, key) && close(n, b[key]!),
    )
  );
}

function scalar(value: ControlValue) {
  requireState(typeof value === "number", "Expected one scalar control.");
  return value;
}
/** Track gain and Voice use absolute values. A detune control applies the
 * same relative offset to each explicitly selected original note. */
export async function bindControl(
  config: LoopConfig,
  call: Call,
  check: () => Promise<void>,
) {
  const { target } = config;
  const { trackIndex, trackName } = target;
  const read = (action: string, args: object) =>
    call("sv_query", {
      action,
      args,
      contextMode: "writeIntent",
      dense: "never",
    });
  const identity = async (contextId: string) => {
    const response = await call("sv_describe", { contextId });
    return z
      .object({
        context: z.object({ targetId: handle, mode: z.literal("writeIntent") }),
      })
      .parse(response).context.targetId;
  };
  const original = new Map<number, number>();
  async function snapshot() {
    await check();
    if (target.kind === "gain") {
      const { traceId, contextId, gainDecibel, ...rest } = mixer.parse(
        await read("get_track_mixer", { trackIndex }),
      );
      requireState(rest.trackName === trackName, "Unexpected mixer target.");
      return {
        value: gainDecibel,
        stamp: [await identity(contextId), rest],
        contextId,
        action: "set_track_mixer",
        args: (value: ControlValue) => ({ gainDecibel: scalar(value) }),
      };
    }
    const where = { trackIndex, groupIndex: target.groupIndex };
    if (target.kind === "groupVoice") {
      const { traceId, contextId, parameters, ...rest } = voice.parse(
        await read("get_group_voice", where),
      );
      const names =
        "variables" in config
          ? config.variables.map((v) => v.name)
          : "parameter" in target
            ? [target.parameter]
            : [];
      requireState(names.length, "Select Voice parameters.");
      const others = { ...parameters };
      const values = Object.fromEntries(
        names.map((name) => {
          const n = parameters[name];
          requireState(
            Object.hasOwn(parameters, name) && typeof n === "number",
            "Select existing numeric Voice parameters so the original values are recoverable.",
          );
          delete others[name];
          return [name, n] as const;
        }),
      );
      const value = "variables" in config ? values : values[names[0]!]!;
      const info = notes.parse(
        await read("get_track_notes", { ...where, limit: 1 }),
      );
      requireState(
        info.track.name === trackName &&
          info.projectFile === config.projectFile,
        "Unexpected Voice target.",
      );
      return {
        value,
        stamp: [await identity(contextId), info.track, others, rest],
        contextId,
        action: "set_group_voice",
        args: (n: ControlValue) => {
          if (typeof value === "number")
            return { parameters: { [names[0]!]: scalar(n) } };
          requireState(
            typeof n !== "number" &&
              Object.keys(n).length === names.length &&
              names.every((k) => Object.hasOwn(n, k) && Number.isFinite(n[k])),
            "Expected exactly the selected parameters.",
          );
          return { parameters: n };
        },
      };
    }
    const lower = Math.min(...target.noteIndices),
      upper = Math.max(...target.noteIndices);
    const info = notes.parse(
      await read("get_track_notes", {
        ...where,
        offset: lower - 1,
        limit: upper - lower + 1,
      }),
    );
    const item = info.groups.find((g) => g.groupIndex === where.groupIndex);
    requireState(
      info.track.name === trackName &&
        info.projectFile === config.projectFile &&
        item,
      "Unexpected group or track.",
    );
    const { contextId, notes: items, ...rest } = item;
    const selected = new Set(target.noteIndices);
    const targets = items.filter((n) => selected.has(n.noteIndex));
    requireState(
      targets.length === selected.size,
      "Some selected notes could not be inspected in one guarded page.",
    );
    if (!original.size)
      for (const n of targets) original.set(n.noteIndex, n.detune);
    const value = targets[0]!.detune - original.get(targets[0]!.noteIndex)!;
    requireState(
      targets.every((n) => close(n.detune - original.get(n.noteIndex)!, value)),
      "Note offsets changed independently.",
    );
    const unchanged = items.map(({ noteIndex, detune, ...data }) => [
      noteIndex,
      selected.has(noteIndex) ? null : detune,
      data,
    ]);
    return {
      value,
      stamp: [await identity(contextId), info.track, rest, unchanged],
      contextId,
      action: "edit_notes",
      args: (offset: ControlValue) => ({
        edits: targets.map(({ noteIndex }) => ({
          noteIndex,
          changes: { detune: original.get(noteIndex)! + scalar(offset) },
        })),
      }),
    };
  }
  const initial = await snapshot();
  const baseline = initial.value;
  let current = baseline;
  let uncertain = false;
  let writes = 0;
  const verify = async () => {
    const state = await snapshot();
    requireState(
      isDeepStrictEqual(state.stamp, initial.stamp) &&
        matchesValue(state.value, current),
      "Target identity, surrounding state or control value changed.",
    );
    return state;
  };
  async function set(value: ControlValue, beforeCommit?: () => void) {
    requireState(
      !uncertain,
      "Check the previous write in SynthV before continuing.",
    );
    const state = await verify();
    if (matchesValue(state.value, value)) return;
    const request = {
      action: state.action,
      args: state.args(value),
      contextId: state.contextId,
    };
    const preview = await call("sv_command", { ...request, preview: true });
    z.object({ wrote: z.literal(false), undoRecords: z.literal(0) }).parse(
      preview,
    );
    await check();
    beforeCommit?.();
    uncertain = true;
    try {
      receipt.parse(
        await call("sv_command", { ...request, expectedEffect: "mustChange" }),
      );
    } catch (error) {
      if (
        error instanceof BridgeError &&
        (error.details as { wrote?: boolean } | undefined)?.wrote === false
      )
        uncertain = false;
      throw error;
    }
    writes++;
    current = value;
    const actual = await verify();
    // Preserve requested joint grid coordinates across float32 host round trips.
    if (typeof value === "number") current = actual.value;
    uncertain = false;
  }
  return {
    baseline,
    get current() {
      return current;
    },
    get uncertain() {
      return uncertain;
    },
    get writes() {
      return writes;
    },
    verify,
    set,
  };
}
