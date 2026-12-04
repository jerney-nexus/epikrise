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
const originalArmCondition = 'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm.*")';
const patchedArmCondition =
  'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm.*" AND (NOT MSVC OR CLANG))';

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

if (originalCount + previousPatchedCount === 1 && patchedCount === 0) {
  const patchedContents = lines
    .map((line) => {
      if (![originalCondition, previousPatchedCondition].includes(conditionFor(line))) {
        return line;
      }
      return `${patchedCondition}${line.endsWith("\r") ? "\r" : ""}`;
    })
    .join("\n");
  contents = patchedContents;
} else if (originalCount !== 0 || previousPatchedCount !== 0 || patchedCount !== 1) {
  throw new Error(`Unexpected Tesseract ARM processor condition in ${cmakeFile}.`);
}

if (contents.includes(originalArmCondition)) {
  if (contents.split(originalArmCondition).length !== 2) {
    throw new Error(`Unexpected Tesseract ARM processor condition in ${cmakeFile}.`);
  }
  contents = contents.replace(originalArmCondition, patchedArmCondition);
} else if (contents.split(patchedArmCondition).length !== 2) {
  throw new Error(`Unexpected Tesseract ARM processor condition in ${cmakeFile}.`);
}
await writeFile(cmakeFile, contents, "utf8");

const simdFile = path.join(sourceDirectory, "src/arch/simddetect.cpp");
let simd = await readFile(simdFile, "utf8");
const originalSimdGuard = "#if defined(FAST_FLOAT) && defined(__ARM_ARCH_ISA_A64)";
const patchedSimdGuard =
  "#if defined(FAST_FLOAT) && defined(HAVE_NEON) && defined(__ARM_ARCH_ISA_A64)";
const originalSimdCount = simd.split(originalSimdGuard).length - 1;
const patchedSimdCount = simd.split(patchedSimdGuard).length - 1;
if (originalSimdCount === 2 && patchedSimdCount === 0) {
  simd = simd.replaceAll(originalSimdGuard, patchedSimdGuard);
  await writeFile(simdFile, simd, "utf8");
} else if (originalSimdCount !== 0 || patchedSimdCount !== 2) {
  throw new Error(`Unexpected Tesseract ARM SIMD guards in ${simdFile}.`);
}
