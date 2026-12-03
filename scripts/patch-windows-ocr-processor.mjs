#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const sourceDirectory = process.argv[2];
if (!sourceDirectory) {
  throw new Error(
    `Usage: ${path.basename(process.argv[1])} <tesseract-source-directory>`,
  );
}

const cmakeFile = path.join(sourceDirectory, "CMakeLists.txt");
const originalCondition =
  'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm64|aarch64.*|AARCH64.*")';
const previousPatchedCondition =
  'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|arm64|aarch64.*|AARCH64.*")';
const patchedCondition =
  'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|arm64|aarch64.*|AARCH64.*" AND (NOT MSVC OR CLANG))';

let contents;
try {
  contents = await readFile(cmakeFile, "utf8");
} catch (error) {
  throw new Error(`Tesseract CMakeLists.txt was not found at ${cmakeFile}.`, {
    cause: error,
  });
}

const lines = contents.split("\n");
const conditionFor = (line) => line.replace(/\r$/, "");
const originalCount = lines.filter(
  (line) => conditionFor(line) === originalCondition,
).length;
const previousPatchedCount = lines.filter(
  (line) => conditionFor(line) === previousPatchedCondition,
).length;
const patchedCount = lines.filter(
  (line) => conditionFor(line) === patchedCondition,
).length;

if (originalCount === 1 && previousPatchedCount === 0 && patchedCount === 0) {
  const patchedContents = lines
    .map((line) => {
      if (conditionFor(line) !== originalCondition) return line;
      return `${patchedCondition}${line.endsWith("\r") ? "\r" : ""}`;
    })
    .join("\n");
  await writeFile(cmakeFile, patchedContents, "utf8");
} else if (originalCount !== 0 || previousPatchedCount !== 0 || patchedCount !== 1) {
  throw new Error(`Unexpected Tesseract ARM processor condition in ${cmakeFile}.`);
}
