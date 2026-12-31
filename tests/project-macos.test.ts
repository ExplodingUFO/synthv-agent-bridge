import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Opening must stay bound to the existing process even with several instances.
test("macOS opens a document directly without a picker or process launch", () => {
  const source = readFileSync("scripts/native/project-macos.m", "utf8");
  assert.match(source, /descriptorWithProcessIdentifier:pid/);
  assert.match(source, /eventID:kAEOpenDocuments/);
  assert.match(source, /descriptorWithFileURL:/);
  assert.match(source, /openDocument\(pid, file\)/);
  assert.doesNotMatch(
    source,
    /open-panel|NSWorkspace|NSAppleScript|CGEventPost\(|NSPasteboard|activateIgnoringOtherApps/,
  );
  assert.match(source, /save-panel/);
});
