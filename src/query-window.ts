import {
  V3_PERFORMANCE_BUDGETS,
  serializedUtf8ByteCount,
} from "./v3-performance.js";

type Data = Record<string, unknown>;

const lists = new Map([
  [
    "list_tracks",
    { items: "tracks", total: "trackCount", returned: "returnedTrackCount" },
  ],
  [
    "list_note_groups",
    { items: "groups", total: "groupCount", returned: "returnedGroupCount" },
  ],
]);

export function countOnly(action: string, fields?: readonly string[]): boolean {
  const list = lists.get(action);
  return !!list && fields?.length === 1 && fields[0] === list.total;
}

/** Fit the actual encoded page, including its continuation and public handles.
 * The original total is preserved. A single oversized item still gets the
 * ordinary budget error rather than returning an empty non-advancing page. */
export function fitListWindow(action: string, root: Data, shadow?: Data): void {
  const list = lists.get(action);
  // The reference cursor counts matches across this exact library page.
  // Trimming its groups independently would invalidate that cursor.
  if (!list || root.referencePage !== undefined) return;
  const items = root[list.items];
  if (!Array.isArray(items) || items.length < 2) return;
  const page = root.page as Data | undefined;
  if (!page || typeof page.offset !== "number") return;
  const offset = page.offset;
  const traceId = "tr_0000000000000000";
  const fits = (value: Data) =>
    serializedUtf8ByteCount({ traceId, ...value }) <=
    V3_PERFORMANCE_BUDGETS.ordinaryQueryBytes;
  if (fits(root)) return;
  const window = (size: number) => {
    return {
      [list.returned]: size,
      hasMore: true,
      page: {
        ...page,
        limit: size,
        returnedCount: size,
        nextOffset: offset + size,
      },
    };
  };
  let low = 1;
  let high = items.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (
      fits({ ...root, ...window(middle), [list.items]: items.slice(0, middle) })
    )
      low = middle;
    else high = middle - 1;
  }
  for (const data of [root, shadow]) {
    if (!data) continue;
    const collection = data[list.items];
    if (Array.isArray(collection)) collection.length = low;
    Object.assign(data, window(low));
  }
}
