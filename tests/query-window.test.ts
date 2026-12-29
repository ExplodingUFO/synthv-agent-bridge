import assert from "node:assert/strict";
import test from "node:test";
import { fitListWindow, countOnly } from "../src/query-window.js";
import { V3ContextStore } from "../src/v3-context-store.js";
import { V3_PERFORMANCE_BUDGETS } from "../src/v3-performance.js";

test("automatic pages use actual UTF-8 length and advance without losing rows", () => {
  const tracks = Array.from({ length: 80 }, (_, i) => ({
    trackIndex: i + 1,
    name: "音轨".repeat(100),
  }));
  let offset = 0;
  const collected: number[] = [];
  while (offset < tracks.length) {
    const input = {
      tracks: tracks.slice(offset),
      trackCount: 80,
      page: { offset, limit: 128, nextOffset: null as null | number },
      hasMore: false,
      returnedTrackCount: tracks.length - offset,
    };
    fitListWindow("list_tracks", input);
    assert.ok(input.tracks.length > 0);
    assert.equal(input.returnedTrackCount, input.tracks.length);
    assert.ok(
      Buffer.byteLength(
        JSON.stringify({ ...input, traceId: "tr_0000000000000000" }),
      ) <= V3_PERFORMANCE_BUDGETS.ordinaryQueryBytes,
    );
    offset += input.tracks.length;
    assert.equal(
      input.page.nextOffset,
      offset === tracks.length ? null : offset,
    );
    collected.push(...input.tracks.map((t) => t.trackIndex));
  }
  assert.deepEqual(
    collected,
    tracks.map((t) => t.trackIndex),
  );
  assert.ok(countOnly("list_note_groups", ["groupCount"]));
  assert.ok(!countOnly("list_tracks", ["trackCount", "tracks"]));
});

test("a reference cursor keeps its full group window even when the byte budget is exceeded", () => {
  const page = {
    groups: Array.from({ length: 40 }, (_, i) => ({
      groupIndex: i + 1,
      name: "音组".repeat(150),
    })),
    page: { offset: 0, limit: 40, nextOffset: 40 },
    referencePage: { offset: 64, limit: 64, nextOffset: 128 },
  };
  assert.ok(
    Buffer.byteLength(JSON.stringify(page)) >
      V3_PERFORMANCE_BUDGETS.ordinaryQueryBytes,
  );
  const original = structuredClone(page);
  fitListWindow("list_note_groups", page);
  assert.deepEqual(page, original);
});

test("only projected Contexts become live and an oversized page is rejected as a unit", () => {
  const store = new V3ContextStore(2, 2);
  const entry = {
    noteFingerprints: new Map(),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  };
  const prior = store.issue(entry);
  const page = store.stagePage();
  for (let i = 0; i < 10; i++) page.issue(entry);
  const visible = page.issue(entry);
  page.commit({ tracks: [{ contextId: visible }] });
  const oversized = store.stagePage();
  const groups = Array.from({ length: 3 }, () => ({
    contextId: oversized.issue(entry),
  }));
  assert.throws(() => oversized.commit({ groups }), {
    code: "CONTEXT_PAGE_TOO_LARGE",
  });
  assert.ok(store.resolve(prior));
  assert.ok(store.resolve(visible));
});
