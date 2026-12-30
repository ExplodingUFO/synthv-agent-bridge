#!/usr/bin/env node

import { readdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

const testDirectories = [path.resolve("dist", "tests"), path.resolve("dist", "test")];
async function testsIn(directory, suffix) {
  const files = await readdir(directory).catch(() => []);
  return files.filter((file) => file.endsWith(suffix)).sort().map((file) => path.join(directory, file));
}
const compiled = (await Promise.all(testDirectories.map((dir) => testsIn(dir, ".test.js")))).flat();

if (compiled.length === 0) {
  console.error(`No compiled test files were found in ${testDirectories.join(", ")}`);
  process.exitCode = 1;
} else {
  const testFiles = [...compiled, ...await testsIn(path.resolve("tests"), ".test.mjs")];
  const workers = process.env.SYNTHV_TEST_CONCURRENCY;
  const concurrency = workers ? ["--test-concurrency=" + workers] : [];
  const result = spawnSync(process.execPath, ["--test", ...concurrency, ...testFiles], {
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  process.exitCode = result.status ?? 1;
}
