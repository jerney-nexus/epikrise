import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import TOML from "@iarna/toml";
import * as prettier from "prettier";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  assertGitCliffAvailable,
  assertStoreVersionAdvances,
  createReleasedChangelog,
  deriveReleaseVersions,
  formatReleaseArtifacts,
  hasGitTag,
  nextCalverVersion,
  prepareReleaseBuildInputs,
  releaseVersionFromProtocolVersion,
  updateSourceCargoLockVersions,
  updateWorkspaceLockVersions,
  validateCalverVersion,
} from "../scripts/prepare-release.mjs";
import {
  localesNeedingReleaseNotes,
  renderReleaseNotesChecklist,
} from "../scripts/check-store-release-notes.mjs";
import { assertSubmissionAcceptsMetadata } from "../scripts/check-store-submission-state.mjs";
import { assertStorePackageIdentity } from "../scripts/check-store-package-identity.mjs";
import {
  assertMetadataDraftContainsOnlyListingChanges,
  assertReviewedMetadataDraftUnchanged,
} from "../scripts/verify-store-metadata-draft.mjs";
import {
  createStoreReleaseContext,
  resolveManualStoreRelease,
  validateStoreReleaseContext,
} from "../scripts/store-release-context.mjs";
import {
  createClientAssertion,
  createTokenProvider,
  describeTokenError,
  fetchAccessToken,
  fetchSubmissionStatus,
  waitForPublished,
} from "../scripts/wait-store-submission.mjs";
import { assertReleaseAdvancesStoreVersions } from "../scripts/check-store-version.mjs";
import { redactFileUploadUrls } from "../scripts/redact-store-submission.mjs";
import { differingTopLevelKeys } from "../scripts/compare-store-base-metadata.mjs";
import { verifyStoreListings } from "../scripts/verify-store-listings.mjs";
import { prepareReleaseWorkspace } from "../scripts/prepare-release-workspace.mjs";
import {
  buildReleasePreparationWorkflowArgs,
  dispatchReleasePreparation,
} from "../scripts/release-prepare-workflow.mjs";
import { renderReleasePullRequestBody } from "../scripts/render-release-pr-body.mjs";
import { renderStoreMetadataPullRequestBody } from "../scripts/render-store-metadata-pr-body.mjs";
import {
  createAndPushReleaseTag,
  assertCleanReleaseWorktree,
  assertReleaseMainIsSynchronized,
  assertReleaseTagContextIsUnchanged,
  assertReleaseTagAvailable,
  resolveReleaseTagVersion,
} from "../scripts/release-start.mjs";
import {
  assertDispatchPreconditions,
  assertSuccessfulJobs,
  desktopTargets,
  selectMatchingRun,
  stagePackages,
  stageStoreReleaseAssets,
  verifyArtifactSet,
  verifyStoreReleaseAssets,
} from "../scripts/desktop-builds.mjs";
import {
  assertRecoverableReleaseDraft,
  createReleaseAssetEvidence,
  createLatestManifest,
  releaseTargets,
  shouldPromoteLatest,
  stageReleaseArtifacts,
  validateReleaseTag,
  verifyUploadedReleaseAssets,
} from "../scripts/release-artifacts.mjs";
import { createWindowsReleaseConfig } from "../scripts/windows-release-config.mjs";
import { resolveLinuxSessionBusAddress, runTauri } from "../scripts/tauri.mjs";
import { verifyBinaryArchitecture } from "../scripts/verify-binary-architecture.mjs";
import {
  assertResolvedLinuxDependencies,
  assertSystemOnlyMachODependencies,
  assertSystemOnlyPEDependencies,
} from "../scripts/verify-runtime-dependencies.mjs";
import {
  prepareStoreMsixLayout,
  verifyStoreMsixLayout,
} from "../scripts/store-msix.mjs";

const execFile = promisify(execFileCallback);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const runtimeDependenciesScriptPath = path.join(
  repoRoot,
  "scripts/verify-runtime-dependencies.mjs",
);

const windowsOcrTargets = [
  {
    target: "x86_64-pc-windows-msvc",
    archive: "pdfium-win-x64.tgz",
    checksum: "739a57d597d864297909cc40a2411eba728490c76a0fa25e3ea299c7f6b07020",
  },
  {
    target: "aarch64-pc-windows-msvc",
    archive: "pdfium-win-arm64.tgz",
    checksum: "5d04b6d0281e78613ef836dea2e0fefe6831f3ae92b3573e8fdf55330de67d3d",
  },
];

function createBinaryHeader(target: string) {
  const binary = Buffer.alloc(128);
  if (target.endsWith("-unknown-linux-gnu")) {
    binary.write("\x7fELF", 0, "binary");
    binary[4] = 2;
    binary[5] = 1;
    binary.writeUInt16LE(target.startsWith("x86_64-") ? 62 : 183, 18);
  } else if (target.endsWith("-apple-darwin")) {
    binary.set([0xcf, 0xfa, 0xed, 0xfe]);
    binary.writeUInt32LE(target.startsWith("x86_64-") ? 0x01000007 : 0x0100000c, 4);
  } else {
    binary.write("MZ", 0, "ascii");
    binary.writeUInt32LE(64, 0x3c);
    binary.write("PE\0\0", 64, "binary");
    binary.writeUInt16LE(target.startsWith("x86_64-") ? 0x8664 : 0xaa64, 68);
  }
  return binary;
}

async function writeWebViewModeRecord(
  directory: string,
  webviewMode: string,
  packageName: string,
) {
  const packageSha256 = createHash("sha256")
    .update(await readFile(path.join(directory, packageName)))
    .digest("hex");
  await writeFile(
    path.join(directory, "webview-mode.json"),
    `${JSON.stringify({
      schema_version: 1,
      webview_mode: webviewMode,
      package: packageName,
      package_sha256: packageSha256,
    })}\n`,
  );
}

function nativeBuildEvidence(
  target: string,
  buildMode: "diagnostic" | "signed-release" = "diagnostic",
) {
  const nativeTarget = target.startsWith("windows-")
    ? `${target.includes("aarch64") ? "aarch64" : "x86_64"}-pc-windows-msvc`
    : target;
  const runnerOS = nativeTarget.includes("unknown-linux")
    ? "Linux"
    : nativeTarget.includes("apple-darwin")
      ? "macOS"
      : "Windows";
  const runnerArch = nativeTarget.startsWith("aarch64-") ? "ARM64" : "X64";
  return {
    runnerOS,
    runnerArch,
    rustHost: nativeTarget,
    target: nativeTarget,
    buildMode,
  };
}

async function writeLinuxBundleFile(
  bundleRoot: string,
  name: string,
  content: string | Buffer,
) {
  const packageDirectory = name.endsWith(".deb")
    ? "deb"
    : name.endsWith(".rpm")
      ? "rpm"
      : name.endsWith(".AppImage") || name.endsWith(".AppImage.sig")
        ? "appimage"
        : undefined;
  if (!packageDirectory) throw new Error(`Unsupported Linux package fixture: ${name}`);

  const directory = path.join(bundleRoot, packageDirectory);
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, name);
  await writeFile(filePath, content);
  return filePath;
}

function syntheticBuildProvenance(commit: string) {
  return {
    source: {
      commit,
      archive_sha256: "b".repeat(64),
    },
    cache: {
      key: `synthetic-${commit}`,
      restored: false,
    },
    tool_versions: {
      rustc: "rustc synthetic",
      cargo: "cargo synthetic",
      node: "node synthetic",
      pnpm: "pnpm synthetic",
      tauri_cli: "tauri synthetic",
    },
  };
}

describe("binary architecture verification", () => {
  it.each([
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu",
    "x86_64-apple-darwin",
    "aarch64-apple-darwin",
    "x86_64-pc-windows-msvc",
    "aarch64-pc-windows-msvc",
  ])("accepts a matching %s binary header", async (target) => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-binary-header-"));
    const binaryPath = path.join(directory, "fixture.bin");
    try {
      await writeFile(binaryPath, createBinaryHeader(target));
      await expect(
        verifyBinaryArchitecture(target, binaryPath),
      ).resolves.toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: "ELF32",
      offset: 4,
      value: 1,
      message: "ELF binary must use the 64-bit class",
    },
    {
      label: "big-endian ELF",
      offset: 5,
      value: 2,
      message: "ELF binary must use little-endian byte order",
    },
  ])(
    "rejects $label headers for supported Linux targets",
    async ({ offset, value, message }) => {
      for (const target of ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]) {
        const directory = await mkdtemp(path.join(tmpdir(), "epikrise-binary-header-"));
        const binaryPath = path.join(directory, "fixture.bin");
        const binary = createBinaryHeader(target);
        binary[offset] = value;

        try {
          await writeFile(binaryPath, binary);
          await expect(verifyBinaryArchitecture(target, binaryPath)).rejects.toThrow(
            message,
          );
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    },
  );

  it("rejects a binary header for the wrong target architecture", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-binary-header-"));
    const binaryPath = path.join(directory, "fixture.exe");
    try {
      await writeFile(binaryPath, createBinaryHeader("x86_64-pc-windows-msvc"));
      await expect(
        verifyBinaryArchitecture("aarch64-pc-windows-msvc", binaryPath),
      ).rejects.toThrow("expects PE arm64; found PE x86_64");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("recognizes both architectures in a universal Mach-O header", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-universal-header-"));
    const binaryPath = path.join(directory, "universal.bin");
    const binary = Buffer.alloc(48);
    binary.set([0xca, 0xfe, 0xba, 0xbe]);
    binary.writeUInt32BE(2, 4);
    binary.writeUInt32BE(0x01000007, 8);
    binary.writeUInt32BE(3, 12);
    binary.writeUInt32BE(0x0100000c, 28);
    binary.writeUInt32BE(0, 32);

    try {
      await writeFile(binaryPath, binary);
      await expect(
        verifyBinaryArchitecture("x86_64-apple-darwin", binaryPath),
      ).resolves.toBeUndefined();
      await expect(
        verifyBinaryArchitecture("aarch64-apple-darwin", binaryPath),
      ).resolves.toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("Store MSIX layout validation", () => {
  async function createFixture(
    version = "2026.10.0",
    target = "x86_64-pc-windows-msvc",
  ) {
    const root = await mkdtemp(path.join(tmpdir(), "epikrise-store-msix-"));
    const buildDirectory = path.join(root, "build");
    const stageDirectory = path.join(root, "stage");
    const tauriDirectory = path.join(root, "src-tauri");
    await mkdir(buildDirectory);
    await mkdir(path.join(tauriDirectory, "msix"), { recursive: true });
    await mkdir(path.join(tauriDirectory, "binaries"), { recursive: true });
    await mkdir(path.join(tauriDirectory, "icons"), { recursive: true });
    await mkdir(path.join(tauriDirectory, "resources/ocr/pdfium"), {
      recursive: true,
    });
    await mkdir(path.join(tauriDirectory, "resources/ocr/tessdata"), {
      recursive: true,
    });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ version }));
    await writeFile(
      path.join(tauriDirectory, "msix/AppxManifest.xml"),
      await readFile(path.join(repoRoot, "src-tauri/msix/AppxManifest.xml")),
    );
    await writeFile(
      path.join(buildDirectory, "epikrise.exe"),
      createBinaryHeader(target),
    );
    await writeFile(
      path.join(tauriDirectory, `binaries/tesseract-${target}.exe`),
      createBinaryHeader(target),
    );
    await writeFile(
      path.join(tauriDirectory, "resources/ocr/pdfium/pdfium.dll"),
      createBinaryHeader(target),
    );
    await writeFile(
      path.join(tauriDirectory, "resources/ocr/tessdata/deu.traineddata"),
      "German OCR fixture",
    );
    await writeFile(
      path.join(tauriDirectory, "resources/ocr/tessdata/eng.traineddata"),
      "English OCR fixture",
    );
    for (const language of ["fra", "ita", "spa"]) {
      await writeFile(
        path.join(tauriDirectory, `resources/ocr/tessdata/${language}.traineddata`),
        `${language} OCR fixture`,
      );
    }
    for (const asset of [
      "StoreLogo.png",
      "Square150x150Logo.png",
      "Square44x44Logo.png",
    ]) {
      await writeFile(path.join(tauriDirectory, "icons", asset), "PNG fixture");
    }
    return {
      root,
      target,
      buildDirectory,
      stageDirectory,
      repoRoot: root,
      async cleanup() {
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  it("stages a complete x64 payload with the reserved identity and derived version", async () => {
    const fixture = await createFixture();
    try {
      const result = await prepareStoreMsixLayout({
        ...fixture,
        architecture: "x64",
      });
      expect(result.version).toBe("2026.10.0.0");
      await expect(
        verifyStoreMsixLayout({
          layoutDirectory: fixture.stageDirectory,
          architecture: "x64",
          target: fixture.target,
          version: result.version,
        }),
      ).resolves.toBeUndefined();
      const manifest = await readFile(
        path.join(fixture.stageDirectory, "AppxManifest.xml"),
        "utf8",
      );
      expect(manifest).toContain('Name="JerneyNexus.Epikrise"');
      expect(manifest).toContain('<Resource Language="de-CH" />');
      expect(manifest).toContain('<Resource Language="en-US" />');
    } finally {
      await fixture.cleanup();
    }
  });

  it("stages an ARM64 payload with an ARM64 manifest identity", async () => {
    const fixture = await createFixture("2026.10.0", "aarch64-pc-windows-msvc");
    try {
      const result = await prepareStoreMsixLayout({
        ...fixture,
        architecture: "arm64",
      });
      const manifest = await readFile(
        path.join(fixture.stageDirectory, "AppxManifest.xml"),
        "utf8",
      );
      expect(manifest).toContain('ProcessorArchitecture="arm64"');
      await expect(
        verifyStoreMsixLayout({
          layoutDirectory: fixture.stageDirectory,
          architecture: "arm64",
          target: fixture.target,
          version: result.version,
        }),
      ).resolves.toBeUndefined();
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects a missing OCR language resource", async () => {
    const fixture = await createFixture();
    try {
      await rm(
        path.join(fixture.repoRoot, "src-tauri/resources/ocr/tessdata/eng.traineddata"),
      );
      await expect(
        prepareStoreMsixLayout({ ...fixture, architecture: "x64" }),
      ).rejects.toThrow("Required MSIX source resource is missing");
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects a PE binary for the wrong architecture", async () => {
    const fixture = await createFixture();
    try {
      await writeFile(
        path.join(fixture.buildDirectory, "epikrise.exe"),
        createBinaryHeader("aarch64-pc-windows-msvc"),
      );
      await expect(
        prepareStoreMsixLayout({ ...fixture, architecture: "x64" }),
      ).rejects.toThrow("expects PE x86_64; found PE arm64");
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects an MSIX version component outside the supported range", async () => {
    const fixture = await createFixture("2026.10.65536");
    try {
      await expect(
        prepareStoreMsixLayout({ ...fixture, architecture: "x64" }),
      ).rejects.toThrow("65535");
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects a manifest whose logo reference is not in the staged payload", async () => {
    const fixture = await createFixture();
    try {
      const manifestPath = path.join(
        fixture.repoRoot,
        "src-tauri/msix/AppxManifest.xml",
      );
      const manifest = await readFile(manifestPath, "utf8");
      await writeFile(
        manifestPath,
        manifest.replace("Assets\\Square44x44Logo.png", "Assets\\MissingLogo.png"),
      );
      await expect(
        prepareStoreMsixLayout({ ...fixture, architecture: "x64" }),
      ).rejects.toThrow("MSIX manifest references an unexpected asset");
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    [
      "missing Resources element",
      (manifest: string) =>
        manifest.replace(
          '  <Resources>\n    <Resource Language="de-CH" />\n    <Resource Language="en-US" />\n    <Resource Language="fr-FR" />\n    <Resource Language="it-IT" />\n    <Resource Language="es-ES" />\n  </Resources>\n',
          "",
        ),
    ],
    [
      "a language not used by the manifest strings",
      (manifest: string) => manifest.replace('Language="en-US"', 'Language="fr-FR"'),
    ],
  ])("rejects MSIX manifests with %s", async (_label, updateManifest) => {
    const fixture = await createFixture();
    try {
      const manifestPath = path.join(
        fixture.repoRoot,
        "src-tauri/msix/AppxManifest.xml",
      );
      const manifest = await readFile(manifestPath, "utf8");
      await writeFile(manifestPath, updateManifest(manifest));
      await expect(
        prepareStoreMsixLayout({ ...fixture, architecture: "x64" }),
      ).rejects.toThrow("MSIX manifest must declare an en-US package resource");
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects a package version that does not advance the previous Store version", async () => {
    const fixture = await createFixture();
    try {
      await expect(
        prepareStoreMsixLayout({
          ...fixture,
          architecture: "x64",
          previousStoreVersion: "2026.10.0.0",
        }),
      ).rejects.toThrow("must be greater");
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("Linux runtime dependency verification", () => {
  it("accepts resolved and statically linked binaries", () => {
    expect(() =>
      assertResolvedLinuxDependencies(
        "app",
        "libc.so.6 => /lib/aarch64-linux-gnu/libc.so.6 (0x0)\nnot a dynamic executable",
      ),
    ).not.toThrow();
  });

  it("rejects unresolved runtime libraries", () => {
    expect(() =>
      assertResolvedLinuxDependencies("app", "libwebkit.so => not found"),
    ).toThrow("Unresolved runtime dependencies for app: libwebkit.so.");
  });

  it("rejects unavailable library versions when dependency paths resolve", () => {
    expect(() =>
      assertResolvedLinuxDependencies(
        "app",
        "libc.so.6 => /lib/libc.so.6 (0x0)\napp: /lib/libc.so.6: version 'GLIBC_2.38' not found (required by app)",
      ),
    ).toThrow("Unresolved runtime library versions for app:");
  });

  it("rejects ldd version diagnostics with a backtick and apostrophe", () => {
    expect(() =>
      assertResolvedLinuxDependencies(
        "app",
        "libc.so.6 => /lib/libc.so.6 (0x0)\napp: /lib/libc.so.6: version `GLIBC_2.38' not found (required by app)",
      ),
    ).toThrow("Unresolved runtime library versions for app:");
  });

  it.each(["", "ldd output format changed"])(
    "rejects empty or unrecognized ldd output: %s",
    (output) => {
      expect(() => assertResolvedLinuxDependencies("app", output)).toThrow(
        "Could not recognize ldd output for app.",
      );
    },
  );

  it.each(["statically linked", "app: not a dynamic executable"])(
    "accepts recognized static ldd diagnostics: %s",
    (output) => {
      expect(() => assertResolvedLinuxDependencies("app", output)).not.toThrow();
    },
  );
});

describe("macOS runtime dependency verification", () => {
  it("accepts dependencies from macOS system locations", () => {
    expect(() =>
      assertSystemOnlyMachODependencies(
        "Epikrise",
        "Epikrise:\n\t/System/Library/Frameworks/Cocoa.framework/Cocoa (compatibility version 1.0.0)\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)",
      ),
    ).not.toThrow();
  });

  it.each([
    ["empty output", ""],
    ["header-only output", "Epikrise:\n"],
    ["unrecognized output", "not otool output\n"],
    ["malformed dependency output", "Epikrise:\n\t/usr/lib/libSystem.B.dylib\n"],
  ])("rejects %s", (_description, output) => {
    expect(() => assertSystemOnlyMachODependencies("Epikrise", output)).toThrow(
      "Could not recognize otool output for Epikrise.",
    );
  });

  it("rejects dependencies outside system locations", () => {
    expect(() =>
      assertSystemOnlyMachODependencies(
        "Epikrise",
        "Epikrise:\n\t/opt/homebrew/lib/libexample.dylib (compatibility version 1.0.0)",
      ),
    ).toThrow(
      "Non-system runtime dependencies for Epikrise: /opt/homebrew/lib/libexample.dylib.",
    );
  });

  it("ignores a dylib's own install name but rejects other external libraries", () => {
    expect(() =>
      assertSystemOnlyMachODependencies(
        "/app/libpdfium.dylib",
        "/app/libpdfium.dylib:\n\t./libpdfium.dylib (compatibility version 1.0.0)\n\t/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation (compatibility version 1.0.0)",
      ),
    ).not.toThrow();

    expect(() =>
      assertSystemOnlyMachODependencies(
        "/app/libpdfium.dylib",
        "/app/libpdfium.dylib:\n\t./libpdfium.dylib (compatibility version 1.0.0)\n\t/opt/homebrew/lib/libexample.dylib (compatibility version 1.0.0)",
      ),
    ).toThrow(
      "Non-system runtime dependencies for /app/libpdfium.dylib: /opt/homebrew/lib/libexample.dylib.",
    );
  });
});

describe("Windows runtime dependency verification", () => {
  it("accepts system libraries and Windows API sets", () => {
    expect(() =>
      assertSystemOnlyPEDependencies(
        "Epikrise.exe",
        "Image has the following dependencies:\n    KERNEL32.dll\n    api-ms-win-core-file-l1-2-0.dll\n    ucrtbase.dll",
      ),
    ).not.toThrow();
  });

  it("rejects dependencies that must be bundled", () => {
    expect(() =>
      assertSystemOnlyPEDependencies(
        "pdfium.dll",
        "Image has the following dependencies:\n    KERNEL32.dll\n    VCRUNTIME140.dll",
      ),
    ).toThrow("Non-system runtime dependencies for pdfium.dll: vcruntime140.dll.");
  });

  it("rejects dependency output that cannot be parsed", () => {
    expect(() =>
      assertSystemOnlyPEDependencies("Epikrise.exe", "No dependency table found"),
    ).toThrow("Could not find PE runtime dependencies for Epikrise.exe.");
  });

  it.each([
    ["Linux", "x86_64-unknown-linux-gnu", "ldd"],
    ["macOS", "x86_64-apple-darwin", "otool"],
    ["Windows", "x86_64-pc-windows-msvc", "dumpbin"],
  ])("reports a missing %s inspection tool", async (_platform, target, tool) => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-missing-inspection-tool-"),
    );

    try {
      await expect(
        execFile(
          process.execPath,
          [runtimeDependenciesScriptPath, target, "fixture.bin"],
          {
            env: {
              ...process.env,
              PATH: directory,
            },
          },
        ),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          `Could not inspect runtime dependencies for fixture.bin: spawn ${tool} ENOENT`,
        ),
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("CalVer release versions", () => {
  it("increments the patch within the current month", () => {
    expect(nextCalverVersion("2026.10.2", new Date("2026-10-01T12:00:00Z"))).toBe(
      "2026.10.3",
    );
  });

  it("starts a new month at patch zero", () => {
    expect(nextCalverVersion("2026.9.4", new Date("2026-10-01T12:00:00Z"))).toBe(
      "2026.10.0",
    );
  });

  it("rejects invalid dates and versions earlier than the project version", () => {
    expect(() => validateCalverVersion("2026.13.0")).toThrow();
    expect(() => validateCalverVersion("2026.01.0")).toThrow();
    expect(() =>
      nextCalverVersion("2026.10.0", new Date("2026-09-30T12:00:00Z")),
    ).toThrow();
  });

  it.each([
    ["2026.1.0", "2026.1.0", "2026.1.0.0"],
    ["2026.9.4", "2026.9.4", "2026.9.4.0"],
    ["2026.10.0", "2026.10.0", "2026.10.0.0"],
    ["2027.1.0", "2027.1.0", "2027.1.0.0"],
  ])(
    "derives bounded protocol/package versions from %s without changing its tag",
    (releaseVersion, protocolVersion, msixVersion) => {
      expect(deriveReleaseVersions(releaseVersion)).toEqual({
        releaseVersion,
        updateProtocolVersion: protocolVersion,
        msixIdentityVersion: msixVersion,
      });
      expect(releaseVersionFromProtocolVersion(protocolVersion)).toBe(releaseVersion);
    },
  );

  it("requires the release to advance every Partner Center package version", () => {
    expect(
      assertReleaseAdvancesStoreVersions("2026.10.0", {
        applicationPackages: [{ version: "2026.9.4.0" }, { version: "2026.9.3.0" }],
      }),
    ).toBe("2026.10.0.0");
    expect(() =>
      assertReleaseAdvancesStoreVersions("2026.9.4", {
        applicationPackages: [{ version: "2026.9.4.0" }],
      }),
    ).toThrow("must be greater");
    expect(() =>
      assertReleaseAdvancesStoreVersions("2026.10.0", {
        applicationPackages: [{ version: "2026.10.0.0" }],
      }),
    ).toThrow("must be greater");
  });

  it("reads PascalCase package versions emitted by msstore", () => {
    expect(
      assertReleaseAdvancesStoreVersions("2026.10.0", {
        ApplicationPackages: [{ Version: "2026.9.4.0" }],
      }),
    ).toBe("2026.10.0.0");
    expect(() =>
      assertReleaseAdvancesStoreVersions("2026.9.4", {
        ApplicationPackages: [{ Version: "2026.9.4.0" }],
      }),
    ).toThrow("must be greater");
  });

  it("binds Store metadata runs to the exact package identity for their release tag", () => {
    const context = createStoreReleaseContext("v2026.11.10", "a".repeat(40));
    expect(context).toEqual({
      releaseSha: "a".repeat(40),
      releaseTag: "v2026.11.10",
      packageVersion: "2026.11.10.0",
    });
    expect(validateStoreReleaseContext(context)).toEqual(context);
    expect(() =>
      validateStoreReleaseContext({ ...context, packageVersion: "2026.11.9.0" }),
    ).toThrow("does not match its tag");
    expect(() => createStoreReleaseContext("main", "a".repeat(40))).toThrow(
      "Invalid Store release tag",
    );
  });

  it("resolves manual Store retries from main to a published release commit", () => {
    const dispatch = {
      ref: "refs/heads/main",
      refName: "main",
      sha: "a".repeat(40),
      releaseTag: "v2026.11.11",
    };
    const github = {
      getRelease: vi.fn(() => ({
        tagName: dispatch.releaseTag,
        isDraft: false,
        isPrerelease: false,
      })),
      getTagSha: vi.fn(() => "b".repeat(40)),
    };
    expect(resolveManualStoreRelease(dispatch, github)).toEqual({
      releaseTag: "v2026.11.11",
      releaseSha: "b".repeat(40),
      packageVersion: "2026.11.11.0",
    });
    expect(github.getRelease).toHaveBeenCalledWith("v2026.11.11");
    expect(github.getTagSha).toHaveBeenCalledWith("v2026.11.11");

    for (const tag of ["", "main", "v2026.11.11/other"]) {
      expect(() =>
        resolveManualStoreRelease({ ...dispatch, releaseTag: tag }, github),
      ).toThrow("Invalid Store release tag");
    }
    expect(() =>
      resolveManualStoreRelease({ ...dispatch, ref: "refs/heads/development" }, github),
    ).toThrow("must use main or a release tag");

    for (const release of [
      { tagName: dispatch.releaseTag, isDraft: true, isPrerelease: false },
      { tagName: dispatch.releaseTag, isDraft: false, isPrerelease: true },
      { tagName: "v2026.11.10", isDraft: false, isPrerelease: false },
      null,
    ]) {
      const getTagSha = vi.fn(() => "b".repeat(40));
      expect(() =>
        resolveManualStoreRelease(dispatch, { getRelease: () => release, getTagSha }),
      ).toThrow("published, non-prerelease");
      expect(getTagSha).not.toHaveBeenCalled();
    }
    expect(() =>
      resolveManualStoreRelease(dispatch, { ...github, getTagSha: () => "not-a-sha" }),
    ).toThrow("full lowercase SHA");
  });

  it("preserves tag-dispatched Store sync and rejects a conflicting tag input", () => {
    const github = {
      getRelease: vi.fn(),
      getTagSha: vi.fn(),
    };
    const dispatch = {
      ref: "refs/tags/v2026.11.11",
      refName: "v2026.11.11",
      sha: "a".repeat(40),
      releaseTag: "",
    };
    expect(resolveManualStoreRelease(dispatch, github)).toEqual(
      createStoreReleaseContext(dispatch.refName, dispatch.sha),
    );
    expect(() =>
      resolveManualStoreRelease({ ...dispatch, releaseTag: "v2026.11.10" }, github),
    ).toThrow("must match the dispatched tag");
    expect(github.getRelease).not.toHaveBeenCalled();
    expect(github.getTagSha).not.toHaveBeenCalled();
  });

  it("writes manual retry context using the release commit returned by GitHub", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-store-retry-"));
    const gh = path.join(directory, "gh");
    const output = path.join(directory, "release.json");
    try {
      await writeFile(
        gh,
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "release" ]]; then
  [[ "$2" == "view" && "$3" == "v2026.11.11" && "$4" == "--repo" && "$5" == "example/repo" ]]
  printf '%s\\n' '{"tagName":"v2026.11.11","isDraft":false,"isPrerelease":false}'
elif [[ "$1" == "api" ]]; then
  [[ "$2" == "repos/example/repo/commits/refs/tags/v2026.11.11" ]]
  printf '%s\\n' '${"b".repeat(40)}'
else
  exit 1
fi
`,
      );
      await chmod(gh, 0o755);
      await execFile(
        process.execPath,
        [
          path.join(repoRoot, "scripts/store-release-context.mjs"),
          "resolve-manual",
          "refs/heads/main",
          "main",
          "a".repeat(40),
          "v2026.11.11",
          "example/repo",
          output,
        ],
        { env: { ...process.env, PATH: `${directory}:${process.env.PATH}` } },
      );
      expect(JSON.parse(await readFile(output, "utf8"))).toEqual({
        releaseTag: "v2026.11.11",
        releaseSha: "b".repeat(40),
        packageVersion: "2026.11.11.0",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects Store submissions whose packages do not all match the release", () => {
    expect(() =>
      assertStorePackageIdentity(
        {
          ApplicationPackages: [
            { Version: "2026.11.10.0" },
            { Version: "2026.11.9.0" },
          ],
        },
        "2026.11.10.0",
      ),
    ).toThrow("does not match release package");
    expect(() =>
      assertStorePackageIdentity({ ApplicationPackages: [] }, "2026.11.10.0"),
    ).toThrow("no readable application packages");
  });

  it("allows only listing metadata to change in a newly created submission draft", () => {
    const published = {
      Id: "published",
      Status: "Published",
      ApplicationPackages: [{ Version: "2026.11.10.0" }],
      Listings: { "en-us": { Title: "Old" } },
      FileUploadUrl: "https://blob?sig=published",
    };
    const draft = {
      ...published,
      Id: "draft",
      Status: "PendingCommit",
      Listings: { "en-us": { Title: "New" } },
      FileUploadUrl: "https://blob?sig=draft",
    };

    expect(assertMetadataDraftContainsOnlyListingChanges(published, draft)).toBe(
      "draft",
    );
    expect(() =>
      assertMetadataDraftContainsOnlyListingChanges(published, {
        ...draft,
        ApplicationPackages: [{ Version: "2026.11.9.0" }],
      }),
    ).toThrow("outside listing metadata");
    expect(() =>
      assertMetadataDraftContainsOnlyListingChanges(published, {
        ...draft,
        Status: "Published",
      }),
    ).toThrow("did not create a PendingCommit draft");
  });

  it("accepts documented server-managed changes and incomplete readback for the same package", () => {
    const packageBefore = {
      Id: "package-1",
      FileName: "app.msixbundle",
      Version: "2026.11.11.0",
      Architecture: "Neutral",
      FileStatus: "Uploaded",
      TargetPlatform: "Windows10",
      TargetDeviceFamilies: ["Windows.Desktop min version 10.0.19041.0"],
    };
    const published = {
      Id: "published",
      Status: "Published",
      FriendlyName: "Submission 10",
      Pricing: { IsAdvancedPricingModel: true, PriceId: "Free" },
      PackageDeliveryOptions: {
        PackageRollout: { FallbackSubmissionId: "older", IsPackageRollout: false },
      },
      ApplicationPackages: [packageBefore],
    };
    const draft = {
      ...published,
      Id: "draft",
      Status: "PendingCommit",
      FriendlyName: "Submission 11",
      Pricing: { IsAdvancedPricingModel: false, PriceId: "Free" },
      PackageDeliveryOptions: {
        PackageRollout: { FallbackSubmissionId: "published", IsPackageRollout: false },
      },
      ApplicationPackages: [
        { ...packageBefore, TargetPlatform: null, TargetDeviceFamilies: [] },
      ],
    };

    expect(assertMetadataDraftContainsOnlyListingChanges(published, draft)).toBe(
      "draft",
    );
    expect(() =>
      assertMetadataDraftContainsOnlyListingChanges(published, {
        ...draft,
        ApplicationPackages: [{ ...draft.ApplicationPackages[0], Id: "other-package" }],
      }),
    ).toThrow("outside listing metadata");
    expect(() =>
      assertMetadataDraftContainsOnlyListingChanges(published, {
        ...draft,
        Pricing: { ...draft.Pricing, PriceId: "Tier2" },
      }),
    ).toThrow("outside listing metadata");
    expect(() =>
      assertMetadataDraftContainsOnlyListingChanges(published, {
        ...draft,
        PackageDeliveryOptions: {
          PackageRollout: {
            ...draft.PackageDeliveryOptions.PackageRollout,
            IsPackageRollout: true,
          },
        },
      }),
    ).toThrow("outside listing metadata");
    expect(() =>
      assertReviewedMetadataDraftUnchanged(
        draft,
        { ...draft, FriendlyName: "Changed" },
        "draft",
      ),
    ).toThrow("changed after human review");
    expect(() =>
      assertReviewedMetadataDraftUnchanged(
        draft,
        {
          ...draft,
          ApplicationPackages: [
            { ...draft.ApplicationPackages[0], TargetDeviceFamilies: ["Windows.Xbox"] },
          ],
        },
        "draft",
      ),
    ).toThrow("changed after human review");
  });

  it("rejects populated platform differences and incomplete package identities", () => {
    const pkg = {
      id: "package-1",
      fileName: "app.msixbundle",
      version: "2026.11.11.0",
      architecture: "Neutral",
      fileStatus: "Uploaded",
      targetPlatform: "Windows10",
      targetDeviceFamilies: ["Windows.Desktop"],
    };
    const published = { id: "old", status: "Published", applicationPackages: [pkg] };
    const draft = { id: "new", status: "PendingCommit", applicationPackages: [pkg] };
    const withPackage = (value: object) => ({ ...draft, applicationPackages: [value] });

    expect(() =>
      assertMetadataDraftContainsOnlyListingChanges(
        published,
        withPackage({ ...pkg, targetPlatform: "Windows8" }),
      ),
    ).toThrow("outside listing metadata");
    expect(() =>
      assertMetadataDraftContainsOnlyListingChanges(
        published,
        withPackage({ ...pkg, targetDeviceFamilies: ["Windows.Xbox"] }),
      ),
    ).toThrow("outside listing metadata");
    expect(() =>
      assertMetadataDraftContainsOnlyListingChanges(
        { ...published, applicationPackages: [{ ...pkg, id: "" }] },
        withPackage({ ...pkg, id: "", targetPlatform: null, targetDeviceFamilies: [] }),
      ),
    ).toThrow("outside listing metadata");
    expect(() =>
      assertMetadataDraftContainsOnlyListingChanges(
        published,
        withPackage({ ...pkg, targetPlatform: null, TargetPlatform: "Windows8" }),
      ),
    ).toThrow("outside listing metadata");
    expect(
      assertMetadataDraftContainsOnlyListingChanges(
        published,
        withPackage({ ...pkg, targetPlatform: null, targetDeviceFamilies: [] }),
      ),
    ).toBe("new");
  });

  it.each([
    ["verify-reviewed", "reviewed.json", "current.json"],
    ["unknown", "draft.json"],
    ["verify-new", "published.json", "draft.json", "extra.json"],
  ])("rejects malformed metadata draft verifier arguments: %s", async (...args) => {
    const verifier = path.join(repoRoot, "scripts", "verify-store-metadata-draft.mjs");

    await expect(execFile("node", [verifier, ...args])).rejects.toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringContaining("usage: verify-store-metadata-draft.mjs"),
    });
  });

  it("removes FileUploadUrl credentials at any depth from submission JSON", () => {
    const redacted = redactFileUploadUrls({
      Packages: [{ FileName: "a.msix", FileUploadUrl: "https://blob?sig=secret" }],
      Listings: { "en-us": { Images: [{ fileUploadUrl: "https://blob?sig=s2" }] } },
      Version: "1.0.0",
    });

    expect(JSON.stringify(redacted)).not.toContain("sig=");
    expect(redacted).toEqual({
      Packages: [{ FileName: "a.msix" }],
      Listings: { "en-us": { Images: [{}] } },
      Version: "1.0.0",
    });
  });

  it("reports top-level keys that differ between a submission and base metadata", () => {
    const base = {
      Id: "1",
      FriendlyName: "Submission 8",
      ApplicationPackages: [{ FileName: "a.msixbundle", Version: "1.0.0.0" }],
      Listings: { "en-us": { Title: "Epikrise" } },
      Status: "Published",
    };
    const submission = {
      ...base,
      Id: "2",
      FriendlyName: "Submission 10",
      ApplicationPackages: [{ FileName: "b.msixbundle", Version: "1.0.0.0" }],
      FileUploadUrl: "https://blob?sig=secret",
      Status: "PendingCommit",
    };

    expect(differingTopLevelKeys(submission, base)).toEqual([
      "ApplicationPackages",
      "FriendlyName",
      "Id",
    ]);
  });

  it("ignores FileUploadUrl and volatile status keys when comparing", () => {
    const base = { Id: "1", Listings: {}, Status: "Published" };
    const submission = {
      Id: "1",
      Listings: {},
      Status: "PendingCommit",
      StatusDetails: { Errors: [] },
      FileUploadUrl: "https://blob?sig=secret",
    };

    expect(differingTopLevelKeys(submission, base)).toEqual([]);
  });

  it("copies base metadata listings and images into the draft submission", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-store-metadata-"));
    const basePath = path.join(directory, "base-metadata.json");
    const submissionPath = path.join(directory, "submission.json");
    const script = path.join(process.cwd(), "scripts", "update-store-metadata.mjs");
    const image = (fileStatus: string) => ({
      FileName: "icon.png",
      FileStatus: fileStatus,
      ImageType: "StoreLogoSquare",
    });
    const base = (fileStatus: string) => ({
      Listings: {
        "en-us": {
          BaseListing: {
            Title: "Epikrise",
            Description: "Desc",
            ShortDescription: "Short",
            ReleaseNotes: "Notes",
            Images: [image(fileStatus)],
          },
        },
      },
    });
    const submission = {
      ApplicationPackages: [{ Version: "2026.11.5.0" }],
      Listings: {
        "en-us": { BaseListing: { Title: "Old", Images: [] } },
      },
    };

    try {
      await writeFile(submissionPath, JSON.stringify(submission));
      await writeFile(basePath, JSON.stringify(base("Uploaded")));
      const { stdout } = await execFile("node", [script, submissionPath, basePath]);
      const merged = JSON.parse(stdout);
      expect(merged.Listings["en-us"].BaseListing.Title).toBe("Epikrise");
      expect(merged.Listings["en-us"].BaseListing.ShortDescription).toBe("Short");
      expect(merged.Listings["en-us"].BaseListing.ReleaseNotes).toBe("Notes");
      expect(merged.Listings["en-us"].BaseListing.Images).toEqual([image("Uploaded")]);
      expect(merged.ApplicationPackages).toEqual([{ Version: "2026.11.5.0" }]);

      await writeFile(basePath, JSON.stringify(base("PendingUpload")));
      await expect(
        execFile("node", [script, submissionPath, basePath]),
      ).rejects.toMatchObject({ stderr: expect.stringContaining("icon.png") });

      await writeFile(basePath, JSON.stringify(base("Uploaded")));
      const emptyImages = JSON.parse(JSON.stringify(base("Uploaded")));
      emptyImages.Listings["en-us"].BaseListing.Images = [];
      await writeFile(basePath, JSON.stringify(emptyImages));
      await expect(
        execFile("node", [script, submissionPath, basePath]),
      ).rejects.toMatchObject({ stderr: expect.stringContaining("no listing images") });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("writes nothing when the base metadata already matches the submission", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-store-metadata-"));
    const script = path.join(process.cwd(), "scripts", "update-store-metadata.mjs");
    const listing = {
      BaseListing: {
        Title: "Epikrise",
        Images: [{ FileName: "icon.png", FileStatus: "Uploaded" }],
      },
    };

    try {
      const submissionPath = path.join(directory, "submission.json");
      const basePath = path.join(directory, "base-metadata.json");
      await writeFile(
        submissionPath,
        JSON.stringify({ Listings: { "en-us": listing } }),
      );
      await writeFile(basePath, JSON.stringify({ Listings: { "en-us": listing } }));
      const { stdout, stderr } = await execFile("node", [
        script,
        submissionPath,
        basePath,
      ]);
      expect(stdout).toBe("");
      expect(stderr).toContain("nothing to update");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  describe("Store listing read-back verification", () => {
    const verifier = path.join(process.cwd(), "scripts", "verify-store-listings.mjs");
    const images = [
      {
        Id: "image-1",
        FileName: "screen-one.png",
        FileStatus: "Uploaded",
        ImageType: "Screenshot",
      },
    ];
    const base = {
      Listings: {
        "en-us": {
          BaseListing: {
            Features: ["Feature one"],
            Keywords: ["keyword"],
            ReleaseNotes: "Notes",
            Images: images,
          },
        },
      },
    };

    async function runVerifier(
      listings: unknown,
      baseMetadata: unknown = base,
      publishedMetadata?: unknown,
    ) {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-store-verify-"));
      try {
        const listingsPath = path.join(directory, "listings.json");
        const basePath = path.join(directory, "base.json");
        await writeFile(listingsPath, JSON.stringify(listings));
        await writeFile(basePath, JSON.stringify(baseMetadata));
        const args = [verifier, listingsPath, basePath];
        if (publishedMetadata !== undefined) {
          const publishedPath = path.join(directory, "published.json");
          await writeFile(publishedPath, JSON.stringify(publishedMetadata));
          args.push(publishedPath);
        }
        try {
          const { stdout } = await execFile("node", args);
          return { code: 0, stdout, stderr: "" };
        } catch (error) {
          const failure = error as { code: number; stderr: string };
          return { code: failure.code, stdout: "", stderr: failure.stderr };
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }

    it("passes when every base text field matches the submission", async () => {
      const result = await runVerifier({
        Listings: {
          "en-us": {
            BaseListing: {
              Features: ["Feature one"],
              Keywords: ["keyword"],
              ReleaseNotes: "Notes",
              Images: images,
            },
          },
        },
      });

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("text and image read-back matches");
      expect(result.stdout).toContain("Screenshot review required");
      expect(result.stdout).toContain("screen-one.png");
    });

    it("reports screenshot changes against the published submission", async () => {
      const previousImages = [
        images[0],
        {
          Id: "image-2",
          FileName: "screen-two.png",
          FileStatus: "Uploaded",
          ImageType: "Screenshot",
        },
      ];
      const nextImages = [
        images[0],
        {
          Id: "image-3",
          FileName: "screen-three.png",
          FileStatus: "Uploaded",
          ImageType: "Screenshot",
        },
      ];
      const submissionWithImages = (screenshots: typeof images) => ({
        Listings: {
          "en-us": {
            BaseListing: { ...base.Listings["en-us"].BaseListing, Images: screenshots },
          },
        },
      });

      const result = await runVerifier(
        submissionWithImages(nextImages),
        submissionWithImages(nextImages),
        submissionWithImages(previousImages),
      );

      expect(result.code).toBe(0);
      expect(result.stdout).toContain(
        "| en-us | Unchanged | 1. screen-one.png (image-1)",
      );
      expect(result.stdout).toContain(
        "| en-us | Removed | 2. screen-two.png (image-2) | —",
      );
      expect(result.stdout).toContain(
        "| en-us | Added | — | 2. screen-three.png (image-3) |",
      );
    });

    it("names the stale field and locale without printing values", async () => {
      const result = await runVerifier({
        Listings: {
          "en-us": {
            BaseListing: {
              Features: ["Feature one"],
              Keywords: [],
              ReleaseNotes: "Old 2026.11.6 notes",
              Images: images,
            },
          },
        },
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("en-us Keywords");
      expect(result.stderr).toContain("en-us ReleaseNotes");
      expect(result.stderr).not.toContain("2026.11.6");
    });

    it("rejects unexpected BaseListing text without printing its value", async () => {
      const result = await runVerifier({
        Listings: {
          "en-us": {
            BaseListing: {
              ...base.Listings["en-us"].BaseListing,
              Description: "Unexpected Store text",
            },
          },
        },
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("en-us Description");
      expect(result.stderr).not.toContain("Unexpected Store text");
    });

    it("rejects missing expected BaseListing fields", async () => {
      const expected = {
        Listings: {
          "en-us": {
            BaseListing: {
              ...base.Listings["en-us"].BaseListing,
              Description: "Expected Store text",
            },
          },
        },
      };
      const result = await runVerifier(base, expected);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("en-us Description");
      expect(result.stderr).not.toContain("Expected Store text");
    });

    it("fails when a base locale is absent from the submission", async () => {
      const result = await runVerifier({ Listings: {} });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("en-us: missing listing");
    });

    it("rejects unexpected locales in the read-back", () => {
      const readback = {
        Listings: {
          ...base.Listings,
          "fr-fr": { BaseListing: { Features: ["Unexpected locale"] } },
        },
      };

      expect(verifyStoreListings(readback, base).mismatches).toContain(
        "fr-fr: unexpected listing",
      );
    });

    it("rejects changed locale metadata outside BaseListing", () => {
      const expected = {
        Listings: {
          "en-us": {
            ...base.Listings["en-us"],
            PlatformOverrides: { Windows: { Description: "Expected" } },
          },
        },
      };
      const readback = {
        Listings: {
          "en-us": {
            ...expected.Listings["en-us"],
            PlatformOverrides: { Windows: { Description: "Changed" } },
          },
        },
      };

      expect(verifyStoreListings(readback, expected).mismatches).toContain(
        "en-us PlatformOverrides",
      );
    });

    it("rejects missing, replaced, and reordered images", () => {
      const expected = {
        Listings: {
          "en-us": {
            BaseListing: {
              Images: [
                ...images,
                {
                  Id: "image-2",
                  FileName: "screen-two.png",
                  FileStatus: "Uploaded",
                  ImageType: "Screenshot",
                },
              ],
            },
          },
        },
      };
      const [first, second] = expected.Listings["en-us"].BaseListing.Images;
      const readback = (imageList: unknown[]) => ({
        Listings: { "en-us": { BaseListing: { Images: imageList } } },
      });

      expect(verifyStoreListings(readback([first]), expected).mismatches).toContain(
        "en-us Images (missing, changed, reordered, or not uploaded)",
      );
      expect(
        verifyStoreListings(
          readback([{ ...second, Id: "replacement-id" }, first]),
          expected,
        ).mismatches,
      ).toContain("en-us Images (missing, changed, reordered, or not uploaded)");
      expect(
        verifyStoreListings(readback([second, first]), expected).mismatches,
      ).toContain("en-us Images (missing, changed, reordered, or not uploaded)");
      const previous = {
        Listings: {
          "en-us": {
            BaseListing: { Images: [first, second] },
          },
        },
      };
      const desired = {
        Listings: {
          "en-us": {
            BaseListing: { Images: [first] },
          },
        },
      };
      expect(
        verifyStoreListings(readback([first]), desired, previous).screenshotRows,
      ).toEqual(
        expect.arrayContaining([
          expect.stringContaining("| en-us | Removed |"),
          expect.stringContaining("| en-us | Unchanged |"),
        ]),
      );
    });

    it("rejects a listing locale with no screenshots to review", () => {
      const expected = {
        Listings: {
          "en-us": {
            BaseListing: {
              Images: [
                {
                  Id: "logo-1",
                  FileName: "logo.png",
                  FileStatus: "Uploaded",
                  ImageType: "StoreLogoSquare",
                },
              ],
            },
          },
        },
      };
      expect(verifyStoreListings(expected, expected).mismatches).toContain(
        "en-us Screenshots (none configured)",
      );
    });

    it("rejects unuploaded images and detects changes after review", () => {
      const reviewed = {
        Id: "draft-1",
        Status: "PendingCommit",
        Listings: { "en-us": { BaseListing: { Images: images } } },
      };
      expect(
        verifyStoreListings(
          {
            Listings: {
              "en-us": {
                BaseListing: {
                  Images: [{ ...images[0], FileStatus: "PendingUpload" }],
                },
              },
            },
          },
          reviewed,
        ).mismatches,
      ).toContain("en-us Images (missing, changed, reordered, or not uploaded)");
      expect(() =>
        assertReviewedMetadataDraftUnchanged(
          reviewed,
          {
            ...reviewed,
            Listings: {
              "en-us": {
                BaseListing: {
                  Images: [{ ...images[0], Id: "different-image" }],
                },
              },
            },
          },
          "draft-1",
        ),
      ).toThrow("changed after human review");
    });

    it("ignores volatile state and upload URLs after human review", () => {
      const reviewed = {
        Id: "draft-1",
        Status: "PendingCommit",
        StatusDetails: { Errors: [] },
        FileUploadUrl: "https://blob?sig=before",
        Listings: { "en-us": { BaseListing: { Images: images } } },
      };
      const current = {
        ...reviewed,
        StatusDetails: { Errors: ["processing"] },
        FileUploadUrl: "https://blob?sig=after",
      };

      expect(() =>
        assertReviewedMetadataDraftUnchanged(reviewed, current, "draft-1"),
      ).not.toThrow();
    });

    it("fails closed when the base metadata has no locale listings", async () => {
      const result = await runVerifier(
        { Listings: { "en-us": { BaseListing: {} } } },
        { Listings: {} },
      );

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
    });
  });

  it("only updates metadata on a published Store submission", () => {
    expect(assertSubmissionAcceptsMetadata({ Status: "Published" })).toBe("Published");
    expect(() => assertSubmissionAcceptsMetadata({ Status: "PendingCommit" })).toThrow(
      "Resolve the existing draft",
    );
    expect(() => assertSubmissionAcceptsMetadata({ Status: "Certification" })).toThrow(
      "submission is Certification",
    );
    expect(() => assertSubmissionAcceptsMetadata({})).toThrow("no readable Status");
  });

  it("waits through certification until the captured submission is Published", async () => {
    const responses = [
      { id: "sub-2", status: "Certification" },
      { id: "sub-2", status: "Certification" },
      { id: "sub-2", status: "Published" },
    ];
    const sleeps: number[] = [];
    let clock = 0;

    const status = await waitForPublished({
      submissionId: "sub-2",
      fetchSubmission: async () =>
        responses.shift() ?? { id: "sub-2", status: undefined },
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      timeoutMs: 3_600_000,
      intervalMs: 60_000,
    });

    expect(status).toBe("Published");
    expect(sleeps).toEqual([60_000, 60_000]);
  });

  it("ignores an older Published submission while the captured one is in certification", async () => {
    const responses = [
      { id: "sub-1", status: "Published" },
      { id: "sub-1", status: "Published" },
      { id: "sub-2", status: "Published" },
    ];
    const sleeps: number[] = [];
    let clock = 0;

    const status = await waitForPublished({
      submissionId: "sub-2",
      fetchSubmission: async () =>
        responses.shift() ?? { id: "sub-2", status: undefined },
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      timeoutMs: 3_600_000,
      intervalMs: 60_000,
    });

    expect(status).toBe("Published");
    expect(sleeps).toEqual([60_000, 60_000]);
  });

  it("fails closed when the submission ID is missing from the response", async () => {
    await expect(
      waitForPublished({
        submissionId: "sub-2",
        fetchSubmission: async () => ({ id: undefined, status: "Published" }),
        sleep: async () => {},
        timeoutMs: 3_600_000,
      }),
    ).rejects.toThrow("no submission ID");
  });

  it("fails closed when no submission ID was captured before publish", async () => {
    await expect(
      waitForPublished({
        submissionId: "",
        fetchSubmission: async () => ({ id: "sub-2", status: "Published" }),
        sleep: async () => {},
        timeoutMs: 3_600_000,
      }),
    ).rejects.toThrow("No submission ID was captured");
  });

  it("fails when the submission is rejected", async () => {
    await expect(
      waitForPublished({
        submissionId: "sub-2",
        fetchSubmission: async () => ({ id: "sub-2", status: "Failed" }),
        sleep: async () => {},
        timeoutMs: 3_600_000,
      }),
    ).rejects.toThrow("submission is Failed");
  });

  it("times out when the submission never reaches Published", async () => {
    let clock = 0;

    await expect(
      waitForPublished({
        submissionId: "sub-2",
        fetchSubmission: async () => ({ id: "sub-2", status: "Certification" }),
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
        timeoutMs: 180_000,
        intervalMs: 60_000,
      }),
    ).rejects.toThrow("last status Certification");
  });

  it("signs a certificate client assertion that verifies with the certificate key", () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const raw = Buffer.from("certificate-der");

    const assertion = createClientAssertion({
      clientId: "client-1",
      tokenUrl: "https://login.example/tenant/oauth2/token",
      privateKey,
      certificate: { raw },
      nowMs: 1_700_000_000_000,
    });
    const [headerPart, payloadPart, signaturePart] = assertion.split(".");
    const decode = (part: string) =>
      JSON.parse(Buffer.from(part, "base64url").toString());

    expect(decode(headerPart)).toEqual({
      alg: "RS256",
      typ: "JWT",
      x5t: createHash("sha1").update(raw).digest("base64url"),
    });
    expect(decode(payloadPart)).toMatchObject({
      aud: "https://login.example/tenant/oauth2/token",
      iss: "client-1",
      sub: "client-1",
      nbf: 1_700_000_000,
      exp: 1_700_000_300,
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${headerPart}.${payloadPart}`),
        publicKey,
        Buffer.from(signaturePart, "base64url"),
      ),
    ).toBe(true);
  });

  it("reads the submission status for the captured ID and fails closed on errors", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    try {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "Published", statusDetails: {} }), {
          status: 200,
        }),
      );
      await expect(
        fetchSubmissionStatus({
          applicationId: "9NJKHXWSZ8LJ",
          submissionId: "sub-2",
          accessToken: "token-1",
        }),
      ).resolves.toEqual({ id: "sub-2", status: "Published" });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(
        "https://manage.devcenter.microsoft.com/v1.0/my/applications/9NJKHXWSZ8LJ/submissions/sub-2/status",
      );
      expect((init?.headers as Record<string, string>).Authorization).toBe(
        "Bearer token-1",
      );

      fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));
      await expect(
        fetchSubmissionStatus({
          applicationId: "9NJKHXWSZ8LJ",
          submissionId: "sub-2",
          accessToken: "token-1",
        }),
      ).rejects.toThrow("HTTP 404");

      fetchMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));
      await expect(
        fetchSubmissionStatus({
          applicationId: "9NJKHXWSZ8LJ",
          submissionId: "sub-2",
          accessToken: "token-1",
        }),
      ).rejects.toThrow("no status");
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("reuses the access token until it nears expiry", async () => {
    const requestToken = vi
      .fn()
      .mockResolvedValueOnce("first")
      .mockResolvedValueOnce("second");
    let clock = 0;
    const getToken = createTokenProvider(requestToken, () => clock);

    await expect(getToken()).resolves.toBe("first");
    clock = 49 * 60_000;
    await expect(getToken()).resolves.toBe("first");
    clock = 50 * 60_000;
    await expect(getToken()).resolves.toBe("second");
    expect(requestToken).toHaveBeenCalledTimes(2);
  });

  it("sends the RFC 7523 client assertion type when requesting a token", async () => {
    const requests: { url: string; body: string }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), body: String(init?.body) });
      return new Response(JSON.stringify({ access_token: "t" }), { status: 200 });
    };
    try {
      await fetchAccessToken({
        tenantId: "tenant",
        clientId: "client",
        assertion: "a",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    const params = new URLSearchParams(requests[0].body);
    expect(params.get("client_assertion_type")).toBe(
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    );
  });

  it("describes token rejections without echoing the response body", () => {
    expect(
      describeTokenError(
        JSON.stringify({
          error: "invalid_client",
          error_description: "AADSTS700027: secret eyJhbGciOi... rejected",
        }),
      ),
    ).toBe(" (invalid_client, AADSTS700027)");
    expect(describeTokenError("<html>gateway</html>")).toBe("");
    expect(describeTokenError(JSON.stringify({ error: "a b" }))).toBe("");
    expect(
      describeTokenError(JSON.stringify({ error: "synthetic_private_value" })),
    ).toBe("");
  });

  it("keeps the HTTP status when the token error body is unreadable", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new TypeError("body stream interrupted"));
          },
        }),
        { status: 400 },
      );
    try {
      await expect(
        fetchAccessToken({ tenantId: "tenant", clientId: "client", assertion: "a" }),
      ).rejects.toThrow("Partner Center token request failed with HTTP 400.");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("omits oversized token error bodies and oversized AADSTS numbers", async () => {
    const originalFetch = globalThis.fetch;
    const oversized = JSON.stringify({
      error: "invalid_client",
      error_description: "AADSTS700027 ".padEnd(9_000, "x"),
    });
    globalThis.fetch = async () => new Response(oversized, { status: 400 });
    try {
      await expect(
        fetchAccessToken({ tenantId: "tenant", clientId: "client", assertion: "a" }),
      ).rejects.toThrow("Partner Center token request failed with HTTP 400.");
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(
      describeTokenError(
        JSON.stringify({ error_description: `AADSTS${"7".repeat(1_000)}` }),
      ),
    ).toBe("");
  });

  it("rejects oversized token errors even when stream cancellation never settles", async () => {
    const originalFetch = globalThis.fetch;
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(9_000));
      },
      cancel() {
        return new Promise(() => {});
      },
    });
    globalThis.fetch = async () => new Response(body, { status: 400 });
    try {
      await expect(
        fetchAccessToken({ tenantId: "tenant", clientId: "client", assertion: "a" }),
      ).rejects.toThrow("Partner Center token request failed with HTTP 400.");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects a stalled token error body after five seconds without awaiting cancellation", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const stalled = new ReadableStream({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        return new Promise(() => {});
      },
    });
    globalThis.fetch = async () => new Response(stalled, { status: 400 });
    let rejection: string | undefined;
    const outcome = fetchAccessToken({
      tenantId: "tenant",
      clientId: "client",
      assertion: "a",
    }).catch((error: Error) => {
      rejection = error.message;
    });
    try {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(rejection).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await outcome;
      expect(rejection).toBe("Partner Center token request failed with HTTP 400.");
    } finally {
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("keeps draft images for locales without base images", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-store-metadata-draft-"),
    );
    const basePath = path.join(directory, "base-metadata.json");
    const submissionPath = path.join(directory, "submission.json");
    const script = path.join(process.cwd(), "scripts", "update-store-metadata.mjs");
    const uploaded = {
      FileName: "fr.png",
      FileStatus: "Uploaded",
      ImageType: "StoreLogoSquare",
    };
    const base = {
      Listings: { "fr-fr": { BaseListing: { Title: "Epikrise", Images: [] } } },
    };
    const submission = (fileStatus: string) => ({
      Listings: {
        "fr-fr": {
          BaseListing: {
            Title: "Ancien",
            Images: [{ ...uploaded, FileStatus: fileStatus }],
          },
        },
      },
    });

    try {
      await writeFile(basePath, JSON.stringify(base));
      await writeFile(submissionPath, JSON.stringify(submission("Uploaded")));
      const { stdout } = await execFile("node", [script, submissionPath, basePath]);
      const merged = JSON.parse(stdout);
      expect(merged.Listings["fr-fr"].BaseListing.Title).toBe("Epikrise");
      expect(merged.Listings["fr-fr"].BaseListing.Images).toEqual([uploaded]);

      await writeFile(submissionPath, JSON.stringify(submission("PendingUpload")));
      await expect(
        execFile("node", [script, submissionPath, basePath]),
      ).rejects.toMatchObject({ stderr: expect.stringContaining("fr.png") });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed when the submission lists no readable package versions", () => {
    expect(() => assertReleaseAdvancesStoreVersions("2026.10.0", {})).toThrow(
      "No package versions",
    );
    expect(() =>
      assertReleaseAdvancesStoreVersions("2026.10.0", {
        applicationPackages: [{ fileName: "x.msix" }],
      }),
    ).toThrow("No package versions");
  });

  it("enforces Store version bounds and rejects Store downgrades", () => {
    expect(() => deriveReleaseVersions("1999.12.0")).toThrow("at least 2000");
    expect(deriveReleaseVersions("2256.1.0").msixIdentityVersion).toBe("2256.1.0.0");
    expect(() => deriveReleaseVersions("2026.1.65536")).toThrow("65535");
    expect(() => releaseVersionFromProtocolVersion("2026.00.0")).toThrow();
    expect(() => releaseVersionFromProtocolVersion("2026.09.0")).toThrow();
    expect(() => releaseVersionFromProtocolVersion("0001.1.0")).toThrow();
    expect(() => releaseVersionFromProtocolVersion("2026.1.65536")).toThrow();
    expect(assertStoreVersionAdvances("2026.10.0", "2026.9.4.0")).toBe("2026.10.0.0");
    expect(() => assertStoreVersionAdvances("2026.9.4", "2026.9.4.0")).toThrow(
      "must be greater",
    );
    expect(() => assertStoreVersionAdvances("2026.10.0", "2026.9.65536.0")).toThrow(
      "Invalid published Store version",
    );
  });

  it.each([
    ["2026.1.0", "2026.1.0"],
    ["2026.9.4", "2026.9.4"],
    ["2026.10.0", "2026.10.0"],
  ])(
    "builds disposable Cargo and Tauri inputs with --locked for %s",
    async (releaseVersion, protocolVersion) => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-release-inputs-"));
      const tauriDirectory = path.join(directory, "src-tauri");
      const sourcePackage = JSON.parse(
        await readFile(path.join(repoRoot, "package.json"), "utf8"),
      );

      try {
        await expect(prepareReleaseBuildInputs(repoRoot)).rejects.toThrow(
          "disposable workspace",
        );
        await cp(
          path.join(repoRoot, "package.json"),
          path.join(directory, "package.json"),
        );
        await cp(path.join(repoRoot, "locales"), path.join(directory, "locales"), {
          recursive: true,
        });
        await cp(path.join(repoRoot, "src-tauri"), tauriDirectory, {
          recursive: true,
          filter: (source) =>
            !["target", "gen", "WixTools"].some((excluded) =>
              source.split(path.sep).includes(excluded),
            ),
        });

        const packagePath = path.join(directory, "package.json");
        const packageJson = JSON.parse(await readFile(packagePath, "utf8"));
        packageJson.version = releaseVersion;
        await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);

        const cargoManifestPath = path.join(tauriDirectory, "Cargo.toml");
        const cargoManifest = (await readFile(cargoManifestPath, "utf8")).replaceAll(
          sourcePackage.version,
          releaseVersion,
        );
        await writeFile(cargoManifestPath, cargoManifest);
        const tauriConfigPath = path.join(tauriDirectory, "tauri.conf.json");
        const tauriConfig = JSON.parse(await readFile(tauriConfigPath, "utf8"));
        tauriConfig.version = releaseVersion;
        await writeFile(tauriConfigPath, `${JSON.stringify(tauriConfig, null, 2)}\n`);

        await expect(prepareReleaseBuildInputs(directory)).resolves.toMatchObject({
          releaseVersion,
          updateProtocolVersion: protocolVersion,
        });
        const normalizedCargo = TOML.parse(await readFile(cargoManifestPath, "utf8"));
        expect(normalizedCargo).toMatchObject({
          package: { version: protocolVersion },
          workspace: { package: { version: protocolVersion } },
        });
        const normalizedLock = TOML.parse(
          await readFile(path.join(tauriDirectory, "Cargo.lock"), "utf8"),
        );
        expect(normalizedLock.package).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "epikrise", version: protocolVersion }),
            expect.objectContaining({
              name: "epikrise-core",
              version: protocolVersion,
            }),
            expect.objectContaining({
              name: "epikrise-ingest",
              version: protocolVersion,
            }),
            expect.objectContaining({ name: "epikrise-llm", version: protocolVersion }),
          ]),
        );
        expect(JSON.parse(await readFile(tauriConfigPath, "utf8"))).toMatchObject({
          version: protocolVersion,
        });

        const { stdout: rustcInfo } = await execFile("rustc", ["-vV"]);
        const host = rustcInfo.match(/^host: (.+)$/m)?.[1];
        expect(host).toBeDefined();
        await execFile(
          "cargo",
          [
            "check",
            "--locked",
            "--offline",
            "--manifest-path",
            cargoManifestPath,
            "--package",
            "epikrise",
            "--lib",
          ],
          {
            cwd: directory,
            env: {
              ...process.env,
              CARGO_TARGET_DIR: path.join(repoRoot, "src-tauri/target", `host-${host}`),
            },
            maxBuffer: 10 * 1024 * 1024,
          },
        );

        expect(
          JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"))
            .version,
        ).toBe(sourcePackage.version);
        expect(
          await readFile(path.join(repoRoot, "src-tauri/Cargo.toml"), "utf8"),
        ).toContain(`version = "${sourcePackage.version}"`);
        expect(
          JSON.parse(
            await readFile(path.join(repoRoot, "src-tauri/tauri.conf.json"), "utf8"),
          ).version,
        ).toBe(sourcePackage.version);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    300_000,
  );

  it("rewrites only workspace version lines in Cargo.lock", () => {
    const lockText = [
      "# This file is automatically @generated by Cargo.",
      "# It is not intended for manual editing.",
      "version = 4",
      "",
      "[[package]]",
      'name = "app"',
      'version = "2026.10.2"',
      'dependencies = [ "serde" ]',
      "",
      "[[package]]",
      'name = "serde"',
      'version = "1.0.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      'checksum = "abc"',
      "",
      "[[package]]",
      'name = "app-core"',
      'version = "2026.10.2"',
      "",
    ].join("\n");

    const updated = updateWorkspaceLockVersions(
      lockText,
      new Set(["app", "app-core"]),
      "2026.10.3",
      "Test",
    );

    expect(updated).toBe(
      lockText
        .replace(
          'name = "app"\nversion = "2026.10.2"',
          'name = "app"\nversion = "2026.10.3"',
        )
        .replace(
          'name = "app-core"\nversion = "2026.10.2"',
          'name = "app-core"\nversion = "2026.10.3"',
        ),
    );
  });

  it("rejects a Cargo.lock that is missing a workspace package", () => {
    const lockText = ["[[package]]", 'name = "app"', 'version = "2026.10.2"', ""].join(
      "\n",
    );

    expect(() =>
      updateWorkspaceLockVersions(
        lockText,
        new Set(["app", "app-core"]),
        "2026.10.3",
        "Test",
      ),
    ).toThrow("Test Cargo.lock is missing workspace packages.");
  });

  it("updates source Cargo.lock workspace entries alongside the manifests", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-release-lock-"));
    const tauriDirectory = path.join(directory, "src-tauri");
    try {
      await cp(path.join(repoRoot, "src-tauri"), tauriDirectory, {
        recursive: true,
        filter: (source) =>
          !["target", "gen", "WixTools"].some((excluded) =>
            source.split(path.sep).includes(excluded),
          ),
      });

      const sourcePackage = JSON.parse(
        await readFile(path.join(repoRoot, "package.json"), "utf8"),
      );
      const [year, month, patch] = sourcePackage.version.split(".");
      const releaseVersion = `${year}.${month}.${Number(patch) + 1}`;
      const cargoManifestPath = path.join(tauriDirectory, "Cargo.toml");
      const cargoManifest = (await readFile(cargoManifestPath, "utf8")).replaceAll(
        sourcePackage.version,
        releaseVersion,
      );
      await writeFile(cargoManifestPath, cargoManifest);

      const originalPackages = TOML.parse(
        await readFile(path.join(tauriDirectory, "Cargo.lock"), "utf8"),
      ).package as unknown as Array<{ name: string; version: string }>;
      const serdeVersion = originalPackages.find(
        (entry) => entry.name === "serde",
      )?.version;
      expect(serdeVersion).toBeDefined();

      await updateSourceCargoLockVersions(directory, releaseVersion);

      const updatedLock = TOML.parse(
        await readFile(path.join(tauriDirectory, "Cargo.lock"), "utf8"),
      );
      expect(updatedLock.package).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "epikrise", version: releaseVersion }),
          expect.objectContaining({ name: "epikrise-core", version: releaseVersion }),
          expect.objectContaining({ name: "epikrise-ingest", version: releaseVersion }),
          expect.objectContaining({ name: "epikrise-llm", version: releaseVersion }),
          expect.objectContaining({ name: "serde", version: serdeVersion }),
        ]),
      );
      await execFile(
        "cargo",
        [
          "metadata",
          "--format-version",
          "1",
          "--no-deps",
          "--locked",
          "--offline",
          "--manifest-path",
          path.join(tauriDirectory, "Cargo.toml"),
        ],
        { cwd: directory, maxBuffer: 10 * 1024 * 1024 },
      );

      const sourceLock = TOML.parse(
        await readFile(path.join(repoRoot, "src-tauri/Cargo.lock"), "utf8"),
      );
      expect(sourceLock.package).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "epikrise",
            version: sourcePackage.version,
          }),
        ]),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("moves unreleased and generated notes into a dated release section", () => {
    const changelog = [
      "# Changelog",
      "",
      "## [Unreleased]",
      "",
      "### Added",
      "",
      "- Authored release note.",
      "",
      "[Unreleased]: https://github.com/jerney-nexus/epikrise/compare/HEAD",
      "",
    ].join("\n");
    const generatedNotes = [
      "## [2026.10.1] - 2026-10-01",
      "",
      "### Fixed",
      "",
      "- Generated release note.",
    ].join("\n");

    const result = createReleasedChangelog(
      changelog,
      generatedNotes,
      "2026.10.1",
      "2026.10.0",
      true,
    );

    expect(result).toMatch(/## \[2026\.10\.1\] - \d{4}-\d{2}-\d{2}/);
    expect(result).toContain("- Authored release note.");
    expect(result).toContain("- Generated release note.");
    expect(result).toContain(
      "[2026.10.1]: https://github.com/jerney-nexus/epikrise/compare/v2026.10.0...v2026.10.1",
    );
    expect(result).toContain(
      "[Unreleased]: https://github.com/jerney-nexus/epikrise/compare/v2026.10.1...HEAD",
    );
  });

  it("links the first release to its GitHub release page", () => {
    const changelog = [
      "# Changelog",
      "",
      "## [Unreleased]",
      "",
      "- First release note.",
      "",
      "[Unreleased]: https://github.com/jerney-nexus/epikrise/compare/HEAD",
      "",
    ].join("\n");
    const generatedNotes = [
      "## [2026.10.1] - 2026-10-01",
      "",
      "- Generated release note.",
    ].join("\n");

    const result = createReleasedChangelog(
      changelog,
      generatedNotes,
      "2026.10.1",
      "2026.10.0",
      false,
    );

    expect(result).toContain(
      "[2026.10.1]: https://github.com/jerney-nexus/epikrise/releases/tag/v2026.10.1",
    );
    expect(result).not.toContain(
      "[2026.10.1]: https://github.com/jerney-nexus/epikrise/compare/",
    );
  });

  it("detects an exact prior release tag", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-release-tag-"));
    const tag = "v2026.10.0";
    try {
      await execFile("git", ["init", "--quiet"], { cwd: directory });
      await writeFile(path.join(directory, "fixture.txt"), "fixture\n");
      await execFile("git", ["add", "fixture.txt"], { cwd: directory });
      await execFile(
        "git",
        [
          "-c",
          "user.name=Epikrise Test",
          "-c",
          "user.email=epikrise-test@example.invalid",
          "commit",
          "--quiet",
          "-m",
          "fixture",
        ],
        { cwd: directory },
      );

      expect(await hasGitTag(tag, directory)).toBe(false);
      await execFile("git", ["tag", tag], { cwd: directory });
      expect(await hasGitTag(tag, directory)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("formats generated release metadata with Prettier", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-release-format-"));
    try {
      const changelogPath = path.join(directory, "CHANGELOG.md");
      const configPath = path.join(directory, "src-tauri/tauri.conf.json");
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(changelogPath, "# Changelog\n\n## [Unreleased]\n- note\n");
      await writeFile(
        configPath,
        '{"version":"2026.10.1","bundle":{"targets":["dmg","app"]}}',
      );

      await formatReleaseArtifacts(directory);

      for (const relativePath of ["CHANGELOG.md", "src-tauri/tauri.conf.json"]) {
        const filePath = path.join(directory, relativePath);
        const content = await readFile(filePath, "utf8");
        const config = await prettier.resolveConfig(path.join(repoRoot, relativePath));
        expect(
          await prettier.check(content, {
            ...(config ?? {}),
            filepath: filePath,
          }),
        ).toBe(true);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("limits generated release notes to unreleased commits", async () => {
    const script = await readFile(
      path.join(repoRoot, "scripts/prepare-release.mjs"),
      "utf8",
    );
    const invocation = script.match(/"git-cliff",\s*\n\s*\[([^\]]+)\]/)?.[1];

    expect(invocation).toBeDefined();
    expect(invocation).toContain('"--unreleased"');
    expect(invocation).toContain('"--tag"');
  });

  it("checks the pinned git-cliff before any release file is written", async () => {
    const script = await readFile(
      path.join(repoRoot, "scripts/prepare-release.mjs"),
      "utf8",
    );
    const body = script.slice(script.indexOf("async function prepareRelease("));
    const check = body.indexOf("await assertGitCliffAvailable()");
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(body.indexOf("writeFile(packagePath"));
  });

  it("fails with an actionable error when git-cliff is missing from PATH", async () => {
    const emptyPath = await mkdtemp(path.join(tmpdir(), "epikrise-no-cliff-"));
    try {
      await expect(
        assertGitCliffAvailable({ env: { PATH: emptyPath } }),
      ).rejects.toThrow(
        /git-cliff is not installed.*cargo install git-cliff --version 2\.10\.1 --locked/,
      );
    } finally {
      await rm(emptyPath, { recursive: true, force: true });
    }
  });

  it("leaves every release file unchanged when git-cliff is missing", async () => {
    const fixtureRoot = await mkdtemp(path.join(tmpdir(), "epikrise-prepare-fail-"));
    const releaseFiles = [
      "package.json",
      "CHANGELOG.md",
      "src-tauri/tauri.conf.json",
      "src-tauri/Cargo.toml",
      "src-tauri/Cargo.lock",
    ];
    try {
      await cp(path.join(repoRoot, "scripts"), path.join(fixtureRoot, "scripts"), {
        recursive: true,
      });
      for (const file of releaseFiles) {
        await mkdir(path.dirname(path.join(fixtureRoot, file)), { recursive: true });
        await cp(path.join(repoRoot, file), path.join(fixtureRoot, file));
      }
      await symlink(
        path.join(repoRoot, "node_modules"),
        path.join(fixtureRoot, "node_modules"),
        "dir",
      );
      const before = new Map(
        await Promise.all(
          releaseFiles.map(
            async (file) =>
              [file, await readFile(path.join(fixtureRoot, file))] as const,
          ),
        ),
      );

      const emptyPath = path.join(fixtureRoot, "empty-bin");
      await mkdir(emptyPath);
      const error = await execFile(
        process.execPath,
        [path.join(fixtureRoot, "scripts/prepare-release.mjs"), "2099.1.1"],
        { cwd: fixtureRoot, env: { PATH: emptyPath } },
      ).then(
        () => {
          throw new Error("prepare-release should fail without git-cliff");
        },
        (failure) => failure,
      );
      expect(`${error.stdout}${error.stderr}`).toMatch(
        /git-cliff is not installed.*cargo install git-cliff --version 2\.10\.1 --locked/,
      );

      for (const file of releaseFiles) {
        const after = await readFile(path.join(fixtureRoot, file));
        const original = before.get(file);
        if (original === undefined) {
          throw new Error(`Missing original contents for ${file}`);
        }
        expect(after.equals(original), `${file} changed`).toBe(true);
      }
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  if (process.platform !== "win32") {
    it("rejects a git-cliff binary that does not match the workflow pin", async () => {
      const binDirectory = await mkdtemp(path.join(tmpdir(), "epikrise-fake-cliff-"));
      const fakeCliff = path.join(binDirectory, "git-cliff");
      try {
        await writeFile(fakeCliff, "#!/bin/sh\necho 'git-cliff 1.0.0'\n");
        await chmod(fakeCliff, 0o755);
        await expect(
          assertGitCliffAvailable({ env: { ...process.env, PATH: binDirectory } }),
        ).rejects.toThrow(/git-cliff 2\.10\.1 is required, found 1\.0\.0/);
      } finally {
        await rm(binDirectory, { recursive: true, force: true });
      }
    });

    it("accepts the pinned git-cliff version", async () => {
      const binDirectory = await mkdtemp(path.join(tmpdir(), "epikrise-pinned-cliff-"));
      const fakeCliff = path.join(binDirectory, "git-cliff");
      try {
        await writeFile(fakeCliff, "#!/bin/sh\necho 'git-cliff 2.10.1'\n");
        await chmod(fakeCliff, 0o755);
        await expect(
          assertGitCliffAvailable({ env: { ...process.env, PATH: binDirectory } }),
        ).resolves.toBeUndefined();
      } finally {
        await rm(binDirectory, { recursive: true, force: true });
      }
    });
  }
});

describe("release workspace preparation", () => {
  async function withTemporaryWorkspace(
    test: (temporaryRoot: string, commit: string) => Promise<void>,
  ) {
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "epikrise-release-workspace-test-"),
    );
    const { stdout } = await execFile("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
    });

    try {
      await test(temporaryRoot, stdout.trim());
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
      await execFile("git", ["worktree", "prune"], { cwd: repoRoot });
    }
  }

  it("requires a full lowercase commit SHA and a new separate workspace", async () => {
    await withTemporaryWorkspace(async (temporaryRoot, commit) => {
      const workspace = path.join(temporaryRoot, "workspace");
      await expect(
        prepareReleaseWorkspace(commit.slice(0, 7), workspace),
      ).rejects.toThrow("full lowercase Git SHA");
      await expect(lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });

      await mkdir(workspace);
      await expect(prepareReleaseWorkspace(commit, workspace)).rejects.toThrow(
        "already exists",
      );
      await expect(prepareReleaseWorkspace(commit, repoRoot)).rejects.toThrow(
        "separate from the source checkout",
      );
    });
  });

  it("verifies the requested commit and removes the Git metadata marker", async () => {
    await withTemporaryWorkspace(async (temporaryRoot, commit) => {
      const workspace = path.join(temporaryRoot, "workspace");
      const archiveHash = await prepareReleaseWorkspace(commit, workspace, {
        prepareReleaseBuildInputs: async () => {},
      });

      expect(archiveHash).toMatch(/^[0-9a-f]{64}$/);
      const { stdout: expectedPackageJson } = await execFile(
        "git",
        ["show", `${commit}:package.json`],
        { cwd: repoRoot },
      );
      expect(await readFile(path.join(workspace, "package.json"), "utf8")).toBe(
        expectedPackageJson,
      );
      await expect(lstat(path.join(workspace, ".git"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  it("removes the worktree when build-input preparation fails", async () => {
    await withTemporaryWorkspace(async (temporaryRoot, commit) => {
      const workspace = path.join(temporaryRoot, "workspace");
      const preparationError = new Error("Build-input preparation failed.");

      await expect(
        prepareReleaseWorkspace(commit, workspace, {
          prepareReleaseBuildInputs: async () => {
            throw preparationError;
          },
        }),
      ).rejects.toBe(preparationError);
      await expect(lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});

describe("release start shortcuts", () => {
  it("rejects a dirty worktree", () => {
    expect(() => assertCleanReleaseWorktree(" M package.json\n")).toThrow(
      "worktree is dirty",
    );
    expect(() => assertCleanReleaseWorktree("")).not.toThrow();
  });

  it("requires main to match origin/main exactly", () => {
    expect(() => assertReleaseMainIsSynchronized("feature", "abc", "abc")).toThrow(
      "requires main",
    );
    expect(() => assertReleaseMainIsSynchronized("main", "abc", "def")).toThrow(
      "not synchronized",
    );
    expect(() => assertReleaseMainIsSynchronized("main", "abc", "abc")).not.toThrow();
  });

  it("revalidates the release context after confirmation", () => {
    expect(() =>
      assertReleaseTagContextIsUnchanged(
        "main",
        "abc",
        "abc",
        "",
        "abc",
        "2026.10.2",
        "2026.10.2",
      ),
    ).not.toThrow();
    expect(() =>
      assertReleaseTagContextIsUnchanged(
        "main",
        "def",
        "def",
        "",
        "abc",
        "2026.10.2",
        "2026.10.2",
      ),
    ).toThrow("HEAD changed during confirmation");
    expect(() =>
      assertReleaseTagContextIsUnchanged(
        "main",
        "abc",
        "abc",
        "",
        "abc",
        "2026.10.2",
        "2026.10.3",
      ),
    ).toThrow("Project version changed during confirmation");
    expect(() =>
      assertReleaseTagContextIsUnchanged(
        "feature",
        "abc",
        "abc",
        "",
        "abc",
        "2026.10.2",
        "2026.10.2",
      ),
    ).toThrow("requires main");
    expect(() =>
      assertReleaseTagContextIsUnchanged(
        "main",
        "abc",
        "abc",
        " M package.json\n",
        "abc",
        "2026.10.2",
        "2026.10.2",
      ),
    ).toThrow("worktree is dirty");
  });

  it("defaults to the project version and rejects a different requested version", () => {
    expect(resolveReleaseTagVersion("2026.10.2")).toBe("2026.10.2");
    expect(resolveReleaseTagVersion("2026.10.2", "2026.10.2")).toBe("2026.10.2");
    expect(() => resolveReleaseTagVersion("2026.10.2", "2026.10.3")).toThrow(
      "does not match package.json version",
    );
  });

  it("enforces release version bounds before tagging", () => {
    expect(() => resolveReleaseTagVersion("1999.12.0")).toThrow("at least 2000");
    expect(() => resolveReleaseTagVersion("2026.1.65536")).toThrow("65535");
    expect(() => resolveReleaseTagVersion("2026.1.0", "2026.1.65536")).toThrow("65535");
  });

  it("rejects an origin/main advance during confirmation", () => {
    expect(() =>
      assertReleaseTagContextIsUnchanged(
        "main",
        "checked-head",
        "new-remote-head",
        "",
        "checked-head",
        "2026.10.2",
        "2026.10.2",
      ),
    ).toThrow("not synchronized");
  });

  it("uses distinct version prompts for preparation and tagging", async () => {
    const tasks = JSON.parse(
      await readFile(path.join(repoRoot, ".vscode/tasks.json"), "utf8"),
    );
    expect(tasks.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          args: ["release:prepare", "${input:releaseVersion}"],
        }),
        expect.objectContaining({
          args: ["release:prepare:workflow", "${input:releaseVersion}"],
        }),
        expect.objectContaining({
          args: ["release:tag", "${input:releaseTagVersion}"],
        }),
      ]),
    );
    expect(tasks.inputs).toContainEqual(
      expect.objectContaining({
        id: "releaseTagVersion",
        description: expect.stringContaining("current package.json version"),
      }),
    );
  });

  it.each([
    [true, false, "locally"],
    [false, true, "on origin"],
  ])("rejects an existing tag (%s, %s)", (localExists, remoteExists, location) => {
    expect(() =>
      assertReleaseTagAvailable("v2026.10.2", localExists, remoteExists),
    ).toThrow(location);
  });
});

describe("release preparation workflow dispatch", () => {
  it("builds the gh workflow run command with an optional version", () => {
    expect(buildReleasePreparationWorkflowArgs()).toEqual([
      "workflow",
      "run",
      "release-preparation.yml",
      "--repo",
      "jerney-nexus/epikrise",
      "--ref",
      "main",
    ]);
    expect(buildReleasePreparationWorkflowArgs("2026.10.3")).toEqual([
      "workflow",
      "run",
      "release-preparation.yml",
      "--repo",
      "jerney-nexus/epikrise",
      "--ref",
      "main",
      "-f",
      "version=2026.10.3",
    ]);
  });

  it("rejects an invalid version before calling gh", async () => {
    const run = vi.fn();
    await expect(dispatchReleasePreparation("2026.13.0", run)).rejects.toThrow(
      "Invalid CalVer version",
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("dispatches the workflow on main with gh", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "" });
    await dispatchReleasePreparation("", run);
    expect(run).toHaveBeenCalledWith("gh", [
      "workflow",
      "run",
      "release-preparation.yml",
      "--repo",
      "jerney-nexus/epikrise",
      "--ref",
      "main",
    ]);
  });

  it("explains how to install gh when it is missing", async () => {
    const run = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }),
      );
    await expect(dispatchReleasePreparation("", run)).rejects.toThrow(
      /GitHub CLI \(gh\) is not installed.*gh auth login/,
    );
  });

  it("reports gh authentication or permission failures with gh's output", async () => {
    const run = vi.fn().mockRejectedValue(
      Object.assign(new Error("exit 1"), {
        stderr: "HTTP 403: Resource not accessible",
      }),
    );
    await expect(dispatchReleasePreparation("2026.10.3", run)).rejects.toThrow(
      /gh auth status.*HTTP 403/s,
    );
  });

  it("is wired to the pnpm release script", async () => {
    const packageJson = JSON.parse(
      await readFile(path.join(repoRoot, "package.json"), "utf8"),
    );
    expect(packageJson.scripts["release:prepare:workflow"]).toBe(
      "node scripts/release-shortcuts.mjs prepare-workflow",
    );
  });
});

describe("release tag integration", () => {
  async function withRepository(
    test: (
      root: string,
      remote: string,
      git: (args: string[], cwd?: string) => Promise<string>,
    ) => Promise<void>,
  ) {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-tag-integration-"));
    const root = path.join(directory, "checkout");
    const remote = path.join(directory, "origin.git");
    const git = async (args: string[], cwd = root) =>
      (
        await execFile(
          "git",
          cwd === remote ? [`--git-dir=${remote}`, ...args] : args,
          { cwd },
        )
      ).stdout.trim();
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await mkdir(root);
      await git(["init", "--bare", remote]);
      await git(["init", "--initial-branch=main"]);
      await git(["config", "user.name", "Epikrise Test"]);
      await git(["config", "user.email", "epikrise-test@example.invalid"]);
      await writeFile(path.join(root, "package.json"), '{"version":"2026.10.2"}\n');
      await git(["add", "package.json"]);
      await git(["commit", "-m", "fixture"]);
      await git(["remote", "add", "origin", remote]);
      await git(["push", "--no-follow-tags", "-u", "origin", "main"]);
      await test(root, remote, git);
    } finally {
      stdout.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }

  it("pushes one annotated tag at the confirmed SHA even with followTags enabled", async () => {
    await withRepository(async (root, remote, git) => {
      const head = await git(["rev-parse", "HEAD"]);
      await git(["tag", "-a", "unrelated", "-m", "unrelated"]);
      await git(["config", "push.followTags", "true"]);
      const confirm = vi.fn(async () => true);
      await createAndPushReleaseTag("", { root, confirm });

      expect(confirm).toHaveBeenCalledWith("v2026.10.2", "2026.10.2");
      expect(await git(["cat-file", "-t", "refs/tags/v2026.10.2"], remote)).toBe("tag");
      expect(await git(["rev-parse", "v2026.10.2^{}"], remote)).toBe(head);
      expect(await git(["tag", "--list"], remote)).toBe("v2026.10.2");
    });
  });

  it("does not create or push a tag after cancellation", async () => {
    await withRepository(async (root, remote, git) => {
      await createAndPushReleaseTag("", { root, confirm: async () => false });
      expect(await git(["tag", "--list"])).toBe("");
      expect(await git(["tag", "--list"], remote)).toBe("");
    });
  });

  it("rejects a remote tag created during confirmation without leaving a local tag", async () => {
    await withRepository(async (root, remote, git) => {
      const head = await git(["rev-parse", "HEAD"]);
      await expect(
        createAndPushReleaseTag("", {
          root,
          confirm: async () => {
            await git(["update-ref", "refs/tags/v2026.10.2", head], remote);
            return true;
          },
        }),
      ).rejects.toThrow("already exists");
      expect(await git(["tag", "--list"])).toBe("");
      expect(await git(["rev-parse", "refs/tags/v2026.10.2"], remote)).toBe(head);
    });
  });

  it("rejects a changed HEAD before creating any tag", async () => {
    await withRepository(async (root, remote, git) => {
      await expect(
        createAndPushReleaseTag("", {
          root,
          confirm: async () => {
            await git(["commit", "--allow-empty", "-m", "concurrent commit"]);
            return true;
          },
        }),
      ).rejects.toThrow("not synchronized");
      expect(await git(["tag", "--list"])).toBe("");
      expect(await git(["tag", "--list"], remote)).toBe("");
    });
  });

  it("propagates a push failure rather than reporting success", async () => {
    await withRepository(async (root, remote, git) => {
      await git(["config", "remote.origin.pushurl", path.join(root, "missing.git")]);
      await expect(
        createAndPushReleaseTag("", { root, confirm: async () => true }),
      ).rejects.toThrow();
      expect(await git(["tag", "--list"], remote)).toBe("");
    });
  });

  it("refuses to push a tag from tests when origin is a non-local remote", async () => {
    await withRepository(async (root, remote, git) => {
      await git([
        "remote",
        "set-url",
        "origin",
        "https://example.invalid/epikrise.git",
      ]);
      const confirm = vi.fn(async () => true);
      await expect(createAndPushReleaseTag("", { root, confirm })).rejects.toThrow(
        "non-local remote",
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(await git(["tag", "--list"])).toBe("");
    });
  });

  it("refuses when any configured push URL is non-local", async () => {
    await withRepository(async (root, remote, git) => {
      await git(["config", "--add", "remote.origin.pushurl", remote]);
      await git([
        "config",
        "--add",
        "remote.origin.pushurl",
        "https://example.invalid/epikrise.git",
      ]);
      const confirm = vi.fn(async () => true);
      await expect(createAndPushReleaseTag("", { root, confirm })).rejects.toThrow(
        "non-local remote",
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(await git(["tag", "--list"])).toBe("");
      expect(await git(["tag", "--list"], remote)).toBe("");
    });
  });

  it("revalidates the push target after confirmation and before tagging", async () => {
    await withRepository(async (root, remote, git) => {
      await expect(
        createAndPushReleaseTag("", {
          root,
          confirm: async () => {
            await git([
              "config",
              "remote.origin.pushurl",
              "https://example.invalid/epikrise.git",
            ]);
            return true;
          },
        }),
      ).rejects.toThrow("non-local remote");
      expect(await git(["tag", "--list"])).toBe("");
      expect(await git(["tag", "--list"], remote)).toBe("");
    });
  });
});

describe("Windows cross-build versions", () => {
  it("uses the same available CRT version for setup and builds", async () => {
    const setupScript = await readFile(
      path.join(repoRoot, "scripts/windows-setup.sh"),
      "utf8",
    );
    const buildScript = await readFile(
      path.join(repoRoot, "scripts/build-windows.sh"),
      "utf8",
    );
    const setupSdkVersion = setupScript.match(/sdk_version="([^"]+)"/)?.[1];
    const setupCrtVersion = setupScript.match(/crt_version="([^"]+)"/)?.[1];

    expect(setupSdkVersion).toBe("10.0.26100");
    expect(setupCrtVersion).toBe("14.44.17.14");
    expect(buildScript).toContain(`sdk_version="${setupSdkVersion}"`);
    expect(buildScript).toContain(`crt_version="${setupCrtVersion}"`);
  });

  it("does not expose the former CI license-bypass setup path", async () => {
    const setupScript = path.join(repoRoot, "scripts/windows-setup.sh");
    const source = await readFile(setupScript, "utf8");

    await expect(
      execFile("bash", [setupScript, "--ci"], {
        env: clearCiEnvironment({
          ...process.env,
          EPIKRISE_WINDOWS_SDK_LICENSE_APPROVED: "true",
        }),
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("Usage:"),
    });
    expect(source).not.toContain("--ci");
    expect(source).not.toContain("EPIKRISE_WINDOWS_SDK_LICENSE_APPROVED");
  });
});

describe("Windows setup noninteractive behavior", () => {
  it.each(["x86_64", "aarch64"])(
    "reaches the interactive license prompt on Linux %s without downloading",
    async (hostArch) => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-setup-"));
      const binDir = path.join(directory, "bin");
      const setupScript = path.join(directory, "windows-setup.sh");
      const headerPath = path.join(directory, "RestartManager.nsh");
      const cargoLog = path.join(directory, "cargo.log");
      const cacheRoot = path.join(directory, "cache");

      try {
        await mkdir(binDir);
        await writeFile(headerPath, "synthetic header");
        const source = await readFile(
          path.join(repoRoot, "scripts/windows-setup.sh"),
          "utf8",
        );
        await writeFile(
          setupScript,
          source.replace("/usr/share/nsis/Include/Win/RestartManager.nsh", headerPath),
        );
        await writeMockUname(binDir, `${hostArch}-unknown-linux-gnu`);
        await writeExecutable(
          path.join(binDir, "rustc"),
          `#!/usr/bin/env bash\nprintf 'host: ${hostArch}-unknown-linux-gnu\\n'\n`,
        );
        await writeExecutable(
          path.join(binDir, "cargo"),
          '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CARGO_LOG"\n',
        );
        for (const tool of [
          "rustup",
          "clang",
          "llvm-rc",
          "llvm-ar",
          "lld-link",
          "cmake",
          "ninja",
          "makensis",
        ]) {
          await writeExecutable(
            path.join(binDir, tool),
            "#!/usr/bin/env bash\nexit 0\n",
          );
        }
        const env = clearCiEnvironment({
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
          XDG_CACHE_HOME: cacheRoot,
          CARGO_LOG: cargoLog,
          EPIKRISE_WINDOWS_SDK_LICENSE_APPROVED: "true",
        });

        await expect(execFile("bash", [setupScript], { env })).rejects.toMatchObject({
          stderr: expect.stringContaining("interactive terminal"),
          stdout: expect.stringContaining("Type ACCEPT"),
        });
        await expect(readFile(cargoLog, "utf8")).rejects.toThrow();
        await expect(
          readFile(
            path.join(
              cacheRoot,
              "epikrise/windows/sdk-license-accepted-17-10.0.26100-14.44.17.14",
            ),
            "utf8",
          ),
        ).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["CI=true", { CI: "true" }],
    ["CI=1", { CI: "1" }],
    ["CI=yes", { CI: "yes" }],
    ["CI=YES", { CI: "YES" }],
    ["CI=On", { CI: "On" }],
    ["GitHub Actions", { GITHUB_ACTIONS: "true" }],
    ["GitLab CI", { GITLAB_CI: "true" }],
  ])("rejects %s even when SDK approval is supplied", async (_name, ciEnvironment) => {
    const setupScript = path.join(repoRoot, "scripts/windows-setup.sh");
    await expect(
      execFile("bash", [setupScript], {
        env: {
          ...clearCiEnvironment({ ...process.env }),
          ...ciEnvironment,
          EPIKRISE_WINDOWS_SDK_LICENSE_APPROVED: "true",
        },
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("cannot run in CI"),
    });
  });
});

describe("manual Linux NSIS cross-build guards", () => {
  it.each(["x86_64", "aarch64"])(
    "routes both Windows NSIS targets through the opted-in Linux %s host",
    async (hostArch) => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-build-"));
      try {
        const fixture = await createWindowsCrossBuildFixture(directory, { hostArch });
        await execFile("bash", [fixture.scriptPath, "all"], {
          cwd: fixture.repoRoot,
          env: fixture.environment,
        });

        const prepareLog = await readFile(fixture.prepareLog, "utf8");
        expect(prepareLog).toContain(
          `--target x86_64-pc-windows-msvc|nsis|${hostArch}|true`,
        );
        expect(prepareLog).toContain(
          `--target aarch64-pc-windows-msvc|nsis|${hostArch}|true`,
        );
        const buildLog = await readFile(fixture.buildLog, "utf8");
        expect(buildLog).toContain('--config {"bundle":{"targets":["nsis"]}}');
        expect(
          buildLog.match(/--target (x86_64|aarch64)-pc-windows-msvc/g),
        ).toHaveLength(2);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    [
      "missing opt-in",
      { EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD: "" },
      "EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD=true",
    ],
    ["CI=true", { CI: "true" }, "cannot run in CI"],
    ["CI=1", { CI: "1" }, "cannot run in CI"],
    ["CI=yes", { CI: "yes" }, "cannot run in CI"],
    ["CI=YES", { CI: "YES" }, "cannot run in CI"],
    ["CI=On", { CI: "On" }, "cannot run in CI"],
    ["GitHub Actions", { GITHUB_ACTIONS: "true" }, "cannot run in CI"],
    ["GitLab CI", { GITLAB_CI: "true" }, "cannot run in CI"],
    ["release mode", {}, "diagnostic NSIS packages only"],
    ["MSI", { EPIKRISE_WINDOWS_INSTALLER_FAMILY: "msi" }, "NSIS packages only"],
    ["MSIX", { EPIKRISE_WINDOWS_INSTALLER_FAMILY: "msix" }, "NSIS packages only"],
    [
      "other package",
      { EPIKRISE_WINDOWS_INSTALLER_FAMILY: "appimage" },
      "NSIS packages only",
    ],
    ["unsupported OS", { TEST_HOST_OS: "Darwin" }, "only from Linux x64 or ARM64"],
    [
      "unsupported architecture",
      { TEST_HOST_ARCH: "s390x" },
      "native Linux x64 or ARM64",
    ],
  ])(
    "rejects %s before OCR preparation or compilation",
    async (name, environmentOverrides, message) => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-build-"));
      try {
        const fixture = await createWindowsCrossBuildFixture(directory);
        const environment = {
          ...fixture.environment,
          EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD: "true",
          ...environmentOverrides,
        };
        const args = [fixture.scriptPath, "x64"];
        if (name === "release mode") args.push("release");

        await expect(
          execFile("bash", args, {
            cwd: fixture.repoRoot,
            env: environment,
          }),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining(message),
        });
        await expect(readFile(fixture.prepareLog, "utf8")).rejects.toThrow();
        await expect(readFile(fixture.buildLog, "utf8")).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

describe("Linux Windows OCR cross-build toolchain", () => {
  it.each([
    [
      "x86_64",
      "llvm-mingw-20260922-ucrt-ubuntu-22.04-x86_64.tar.xz",
      "bb7bb7654b33d5aa8712acb837c963b2e0c56352560c76105270a3268c665c21",
    ],
    [
      "aarch64",
      "llvm-mingw-20260922-ucrt-ubuntu-22.04-aarch64.tar.xz",
      "07d21263c56bfe9a713db6fdb3f7434bf4c121a005e40397d3b4c0170fb06769",
    ],
  ])(
    "selects the pinned %s-host LLVM-MinGW archive and host/target cache",
    async (hostArch, archive, checksum) => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-ocr-"));
      const repoRoot = path.join(directory, "repo");
      const scriptsDir = path.join(repoRoot, "scripts");
      const binDir = path.join(directory, "bin");
      const cacheRoot = path.join(directory, "ocr-cache");
      const curlLog = path.join(directory, "curl.log");
      const scriptPath = path.join(scriptsDir, "build-windows-ocr.sh");
      const target = "x86_64-pc-windows-msvc";

      try {
        await Promise.all([
          mkdir(scriptsDir, { recursive: true }),
          mkdir(binDir, { recursive: true }),
        ]);
        await writeFile(
          scriptPath,
          await readFile(
            path.join(repoRootForTests(), "scripts/build-windows-ocr.sh"),
            "utf8",
          ),
          "utf8",
        );
        await writeMockUname(binDir, `${hostArch}-unknown-linux-gnu`);
        await writeExecutable(
          path.join(binDir, "rustc"),
          `#!/usr/bin/env bash\nprintf 'host: ${hostArch}-unknown-linux-gnu\\n'\n`,
        );
        await writeExecutable(
          path.join(binDir, "curl"),
          '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CURL_LOG"\nexit 74\n',
        );
        const environment = clearCiEnvironment({
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          CURL_LOG: curlLog,
          EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD: "true",
          EPIKRISE_WINDOWS_CROSS_BUILD_PACKAGE: "nsis",
          EPIKRISE_WINDOWS_HOST_ARCH: hostArch,
          EPIKRISE_WINDOWS_OCR_CACHE: cacheRoot,
          EPIKRISE_OCR_BINARY_DIR: path.join(directory, "binaries"),
        });

        await expect(
          execFile("bash", [scriptPath, target], {
            cwd: repoRoot,
            env: environment,
          }),
        ).rejects.toMatchObject({ code: 1 });
        expect(await readFile(curlLog, "utf8")).toContain(archive);
        const source = await readFile(scriptPath, "utf8");
        expect(source).toContain(checksum);
        await expect(
          lstat(path.join(cacheRoot, `host-${hostArch}`, "build", target)),
        ).resolves.toBeDefined();
        await expect(lstat(path.join(cacheRoot, "build", target))).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("patches zlib and Tesseract's Windows CMake conditions idempotently", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-zlib-cmake-"));
    const zlibSource = path.join(directory, "zlib");
    const tesseractSource = path.join(directory, "tesseract");
    const zlibCmakeFile = path.join(zlibSource, "CMakeLists.txt");
    const tesseractCmakeFile = path.join(tesseractSource, "CMakeLists.txt");
    const patchScript = path.join(repoRoot, "scripts/patch-windows-ocr-cmake.sh");
    const buildScript = await readFile(
      path.join(repoRoot, "scripts/build-windows-ocr.sh"),
      "utf8",
    );
    const original = [
      "if(UNIX)",
      '  set_target_properties(zlib PROPERTIES LINK_FLAGS "-Wl,--version-script,zlib.map")',
      "endif()",
      "",
    ].join("\n");
    const patchedZlib = original.replace(
      "if(UNIX)",
      'if(UNIX AND NOT CMAKE_SYSTEM_NAME STREQUAL "Windows")',
    );
    const originalTesseract = [
      "elseif(UNIX)",
      "  set(LIB_pthread pthread)",
      "elseif(WIN32)",
      "  set(LIB_Ws2_32 Ws2_32)",
      "",
    ].join("\n");
    const patchedTesseract = originalTesseract.replace(
      "elseif(UNIX)",
      "elseif(UNIX AND NOT WIN32)",
    );

    try {
      await Promise.all([
        mkdir(zlibSource, { recursive: true }),
        mkdir(tesseractSource, { recursive: true }),
      ]);
      expect(buildScript).toContain(
        'bash "$repo_root/scripts/patch-windows-ocr-cmake.sh" "$zlib_source" "$tesseract_source"',
      );
      await Promise.all([
        writeFile(zlibCmakeFile, original, "utf8"),
        writeFile(tesseractCmakeFile, originalTesseract, "utf8"),
      ]);

      await execFile("bash", [patchScript, zlibSource, tesseractSource]);
      await expect(readFile(zlibCmakeFile, "utf8")).resolves.toBe(patchedZlib);
      await expect(readFile(tesseractCmakeFile, "utf8")).resolves.toBe(
        patchedTesseract,
      );

      await execFile("bash", [patchScript, zlibSource, tesseractSource]);
      await expect(readFile(zlibCmakeFile, "utf8")).resolves.toBe(patchedZlib);
      await expect(readFile(tesseractCmakeFile, "utf8")).resolves.toBe(
        patchedTesseract,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails when zlib's expected platform condition changes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-zlib-cmake-"));
    const zlibSource = path.join(directory, "zlib");
    const tesseractSource = path.join(directory, "tesseract");
    const patchScript = path.join(repoRoot, "scripts/patch-windows-ocr-cmake.sh");

    try {
      await Promise.all([
        mkdir(zlibSource, { recursive: true }),
        mkdir(tesseractSource, { recursive: true }),
      ]);
      await Promise.all([
        writeFile(
          path.join(zlibSource, "CMakeLists.txt"),
          "if(UNIX)\nif(UNIX)\n",
          "utf8",
        ),
        writeFile(
          path.join(tesseractSource, "CMakeLists.txt"),
          "elseif(UNIX)\n",
          "utf8",
        ),
      ]);

      await expect(
        execFile("bash", [patchScript, zlibSource, tesseractSource]),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Unexpected zlib CMake platform condition"),
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["\n", false],
    ["\r\n", false],
    ["\n", true],
  ])(
    "patches Tesseract's ARM processor selection idempotently with %s line endings, previous patch=%s",
    async (lineEnding, previousPatch) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "epikrise-tesseract-processor-"),
      );
      const tesseractSource = path.join(directory, "tesseract");
      const cmakeFile = path.join(tesseractSource, "CMakeLists.txt");
      const patchScript = path.join(
        repoRoot,
        "scripts/patch-windows-ocr-processor.mjs",
      );
      const buildScript = await readFile(
        path.join(repoRoot, "scripts/build-native-windows-ocr.sh"),
        "utf8",
      );
      const originalCondition = previousPatch
        ? 'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|arm64|aarch64.*|AARCH64.*")'
        : 'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm64|aarch64.*|AARCH64.*")';
      const patchedCondition =
        'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|arm64|aarch64.*|AARCH64.*" AND (NOT MSVC OR CLANG))';
      const originalArmCondition = 'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm.*")';
      const patchedArmCondition =
        'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm.*" AND (NOT MSVC OR CLANG))';
      const simdFile = path.join(tesseractSource, "src/arch/simddetect.cpp");
      const originalSimdGuard =
        "#if defined(FAST_FLOAT) && defined(__ARM_ARCH_ISA_A64)";
      const patchedSimdGuard =
        "#if defined(FAST_FLOAT) && defined(HAVE_NEON) && defined(__ARM_ARCH_ISA_A64)";

      try {
        await mkdir(path.dirname(simdFile), { recursive: true });
        const original = `if(FALSE)${lineEnding}${originalCondition}${lineEnding}${originalArmCondition}${lineEnding}endif()${lineEnding}`;
        const patched = original
          .replace(originalCondition, patchedCondition)
          .replace(originalArmCondition, patchedArmCondition);
        await writeFile(cmakeFile, original, "utf8");
        await writeFile(simdFile, `${originalSimdGuard}\n${originalSimdGuard}\n`);
        const patchInvocation = buildScript.indexOf(
          'node "$repo_root/scripts/patch-windows-ocr-processor.mjs" "$tesseract_source"',
        );
        const tesseractConfiguration = buildScript.indexOf(
          'build_and_install tesseract "$tesseract_source"',
        );
        expect(patchInvocation).toBeGreaterThanOrEqual(0);
        expect(patchInvocation).toBeLessThan(tesseractConfiguration);

        await execFile(process.execPath, [patchScript, tesseractSource]);
        await expect(readFile(cmakeFile, "utf8")).resolves.toBe(patched);
        await expect(readFile(simdFile, "utf8")).resolves.toBe(
          `${patchedSimdGuard}\n${patchedSimdGuard}\n`,
        );
        await execFile(process.execPath, [patchScript, tesseractSource]);
        await expect(readFile(cmakeFile, "utf8")).resolves.toBe(patched);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM|UNKNOWN")',
    [
      'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm64|aarch64.*|AARCH64.*")',
      'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm64|aarch64.*|AARCH64.*")',
    ].join("\n"),
    [
      'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm64|aarch64.*|AARCH64.*")',
      'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|arm64|aarch64.*|AARCH64.*")',
    ].join("\n"),
    [
      'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|arm64|aarch64.*|AARCH64.*")',
      'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|arm64|aarch64.*|AARCH64.*")',
    ].join("\n"),
    [
      'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|arm64|aarch64.*|AARCH64.*" AND (NOT MSVC OR CLANG))',
      'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|arm64|aarch64.*|AARCH64.*" AND (NOT MSVC OR CLANG))',
    ].join("\n"),
  ])("rejects unexpected Tesseract ARM processor declarations", async (declaration) => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-tesseract-processor-"),
    );
    const tesseractSource = path.join(directory, "tesseract");
    const patchScript = path.join(repoRoot, "scripts/patch-windows-ocr-processor.mjs");

    try {
      await mkdir(tesseractSource, { recursive: true });
      await writeFile(
        path.join(tesseractSource, "CMakeLists.txt"),
        `${declaration}\n`,
        "utf8",
      );
      await expect(
        execFile(process.execPath, [patchScript, tesseractSource]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("Unexpected Tesseract ARM processor condition"),
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["ARM64", "TRUE", "FALSE", false],
    ["ARM64", "TRUE", "TRUE", true],
    ["ARM64", "FALSE", "FALSE", true],
    ["arm64", "TRUE", "FALSE", false],
    ["aarch64", "FALSE", "FALSE", true],
    ["AMD64", "FALSE", "FALSE", false],
  ])(
    "selects NEON for processor %s with MSVC=%s and CLANG=%s",
    async (processor, msvc, clang, hasNeon) => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-tesseract-neon-"));
      const sourceDirectory = path.join(directory, "source");
      const buildDirectory = path.join(directory, "build");
      const processorPattern = "ARM64|arm64|aarch64.*|AARCH64.*";

      try {
        await mkdir(sourceDirectory, { recursive: true });
        await writeFile(
          path.join(sourceDirectory, "CMakeLists.txt"),
          [
            "cmake_minimum_required(VERSION 3.10)",
            "project(TesseractProcessorFixture NONE)",
            'set(CMAKE_SYSTEM_PROCESSOR "${TEST_PROCESSOR}")',
            'set(MSVC "${TEST_MSVC}")',
            'set(CLANG "${TEST_CLANG}")',
            "set(HAVE_NEON FALSE)",
            `if(CMAKE_SYSTEM_PROCESSOR MATCHES "${processorPattern}" AND (NOT MSVC OR CLANG))`,
            "  set(HAVE_NEON TRUE)",
            'elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "arm.*" AND (NOT MSVC OR CLANG))',
            "  set(HAVE_NEON TRUE)",
            "endif()",
            'file(WRITE "${CMAKE_BINARY_DIR}/neon.txt" "${HAVE_NEON}")',
            "",
          ].join("\n"),
          "utf8",
        );
        await execFile("cmake", [
          "-S",
          sourceDirectory,
          "-B",
          buildDirectory,
          `-DTEST_PROCESSOR=${processor}`,
          `-DTEST_MSVC=${msvc}`,
          `-DTEST_CLANG=${clang}`,
        ]);
        await expect(
          readFile(path.join(buildDirectory, "neon.txt"), "utf8"),
        ).resolves.toBe(hasNeon ? "TRUE" : "FALSE");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("does not enter the cross-builder from CI or without manual NSIS context", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-ocr-guard-"));
    const scriptsDir = path.join(directory, "scripts");
    const binDir = path.join(directory, "bin");
    const curlLog = path.join(directory, "curl.log");
    const scriptPath = path.join(scriptsDir, "build-windows-ocr.sh");

    try {
      await Promise.all([
        mkdir(scriptsDir, { recursive: true }),
        mkdir(binDir, { recursive: true }),
      ]);
      await writeFile(
        scriptPath,
        await readFile(
          path.join(repoRootForTests(), "scripts/build-windows-ocr.sh"),
          "utf8",
        ),
        "utf8",
      );
      await writeMockUname(binDir, "x86_64-unknown-linux-gnu");
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: x86_64-unknown-linux-gnu\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "curl"),
        '#!/usr/bin/env bash\nprintf "called\\n" >> "$CURL_LOG"\n',
      );
      const baseEnvironment = clearCiEnvironment({
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        CURL_LOG: curlLog,
        EPIKRISE_WINDOWS_OCR_CACHE: path.join(directory, "cache"),
      });
      const contextEnvironment = {
        ...baseEnvironment,
        EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD: "true",
        EPIKRISE_WINDOWS_CROSS_BUILD_PACKAGE: "nsis",
        EPIKRISE_WINDOWS_HOST_ARCH: "x86_64",
      };

      await expect(
        execFile("bash", [scriptPath, "x86_64-pc-windows-msvc"], {
          cwd: directory,
          env: baseEnvironment,
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("explicitly opted-in manual NSIS build"),
      });
      await expect(
        execFile("bash", [scriptPath, "x86_64-pc-windows-msvc"], {
          cwd: directory,
          env: { ...contextEnvironment, GITHUB_ACTIONS: "true" },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("cannot run in CI"),
      });
      await expect(readFile(curlLog, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["yes", "YES", "On", "tRuE", "1"])(
    "rejects CI=%s in the direct cross-builder before downloads",
    async (ciValue) => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-ocr-ci-"));
      const scriptsDir = path.join(directory, "scripts");
      const binDir = path.join(directory, "bin");
      const curlLog = path.join(directory, "curl.log");
      const scriptPath = path.join(scriptsDir, "build-windows-ocr.sh");

      try {
        await Promise.all([
          mkdir(scriptsDir, { recursive: true }),
          mkdir(binDir, { recursive: true }),
        ]);
        await writeFile(
          scriptPath,
          await readFile(
            path.join(repoRootForTests(), "scripts/build-windows-ocr.sh"),
            "utf8",
          ),
          "utf8",
        );
        await writeMockUname(binDir, "x86_64-unknown-linux-gnu");
        await writeExecutable(
          path.join(binDir, "rustc"),
          "#!/usr/bin/env bash\nprintf 'host: x86_64-unknown-linux-gnu\\n'\n",
        );
        await writeExecutable(
          path.join(binDir, "curl"),
          '#!/usr/bin/env bash\nprintf "called\\n" >> "$CURL_LOG"\n',
        );

        const environment = clearCiEnvironment({
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          CURL_LOG: curlLog,
          EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD: "true",
          EPIKRISE_WINDOWS_CROSS_BUILD_PACKAGE: "nsis",
          EPIKRISE_WINDOWS_HOST_ARCH: "x86_64",
        });
        environment.CI = ciValue;
        await expect(
          execFile("bash", [scriptPath, "x86_64-pc-windows-msvc"], {
            cwd: directory,
            env: environment,
          }),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining("cannot run in CI"),
        });
        await expect(readFile(curlLog, "utf8")).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

describe("six-target desktop build tooling", () => {
  const commit = "a".repeat(40);
  const requestId = "12345678-1234-4234-8234-123456789abc";

  it("requires a clean, pushed branch or tag containing the workflow", () => {
    const valid = {
      clean: true,
      branch: "development",
      tag: "",
      commit,
      workflowPresent: true,
      pushedCommit: commit,
    };
    expect(() => assertDispatchPreconditions(valid)).not.toThrow();
    expect(() => assertDispatchPreconditions({ ...valid, clean: false })).toThrow(
      "worktree must be clean",
    );
    expect(() => assertDispatchPreconditions({ ...valid, branch: "" })).toThrow(
      "pushed branch or tag",
    );
    expect(() =>
      assertDispatchPreconditions({ ...valid, workflowPresent: false }),
    ).toThrow("does not contain");
    expect(() =>
      assertDispatchPreconditions({ ...valid, pushedCommit: "b".repeat(40) }),
    ).toThrow("must be pushed");
    expect(() =>
      assertDispatchPreconditions({ ...valid, branch: "", tag: "v2026.10.0" }),
    ).not.toThrow();
    expect(() =>
      assertDispatchPreconditions({ ...valid, branch: "", tag: "" }),
    ).toThrow("pushed branch or tag");
  });

  it("selects only the unique manually dispatched run for its request and commit", () => {
    const title = `Desktop builds ${requestId} @ ${commit}`;
    const run = {
      databaseId: 42,
      displayTitle: title,
      headSha: commit,
      event: "workflow_dispatch",
    };
    expect(
      selectMatchingRun(
        [{ ...run, databaseId: 41, displayTitle: "older build" }, run],
        requestId,
        commit,
      ),
    ).toEqual(run);
    expect(selectMatchingRun([], requestId, commit)).toBeNull();
    expect(() =>
      selectMatchingRun([{ ...run, headSha: "b".repeat(40) }], requestId, commit),
    ).toThrow("different commit");
    expect(() => selectMatchingRun([run, run], requestId, commit)).toThrow(
      "More than one Actions run",
    );
    expect(() =>
      selectMatchingRun([{ ...run, event: "push" }], requestId, commit),
    ).toThrow("not manually dispatched");
  });

  it("requires all six target jobs to succeed", () => {
    const jobs = desktopTargets.map((target) => ({
      name: `Build ${target}`,
      conclusion: "success",
    }));
    expect(() => assertSuccessfulJobs(jobs)).not.toThrow();
    expect(() =>
      assertSuccessfulJobs([
        ...jobs,
        { name: "Build Store MSIX packages", conclusion: "success" },
        { name: "Bundle Store packages", conclusion: "success" },
      ]),
    ).not.toThrow();
    const groupedJobs = jobs.map((job) => ({
      ...job,
      name: `Build desktop diagnostic packages / ${job.name}`,
    }));
    expect(() => assertSuccessfulJobs(groupedJobs)).not.toThrow();
    expect(() => assertSuccessfulJobs(groupedJobs.slice(1))).toThrow("did not succeed");
    expect(() =>
      assertSuccessfulJobs(
        groupedJobs.map((job) => ({ ...job, conclusion: "failure" })),
      ),
    ).toThrow("did not succeed");
    expect(() =>
      assertSuccessfulJobs([...jobs, { ...groupedJobs[0], conclusion: "failure" }]),
    ).toThrow("did not succeed");
    expect(() =>
      assertSuccessfulJobs([...jobs, { ...groupedJobs[0], conclusion: null }]),
    ).toThrow("did not succeed");
    expect(() => assertSuccessfulJobs(jobs.slice(1))).toThrow("did not succeed");
    expect(() =>
      assertSuccessfulJobs(jobs.map((job) => ({ ...job, conclusion: "failure" }))),
    ).toThrow("did not succeed");
  });

  it.each(desktopTargets.slice(0, 2))(
    "stages only final packages for %s with a commit and checksum manifest",
    async (target) => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-desktop-stage-"));
      const bundleRoot = path.join(directory, "bundle");
      const stageRoot = path.join(directory, "stage");
      const packageContents = ["deb", "rpm", "AppImage"];

      try {
        await mkdir(bundleRoot, { recursive: true });
        for (const extension of packageContents) {
          await writeLinuxBundleFile(
            bundleRoot,
            `epikrise.${extension}`,
            `synthetic ${extension}`,
          );
        }
        const appimageDirectory = path.join(bundleRoot, "appimage");
        const toolsDirectory = path.join(appimageDirectory, "tools");
        await Promise.all([
          mkdir(toolsDirectory, { recursive: true }),
          mkdir(path.join(appimageDirectory, "AppDir"), { recursive: true }),
        ]);
        await Promise.all([
          writeFile(
            path.join(toolsDirectory, "linuxdeploy-ARCH.AppImage"),
            "linuxdeploy helper",
          ),
          writeFile(
            path.join(toolsDirectory, "linuxdeploy-plugin-appimage-ARCH.AppImage"),
            "linuxdeploy plugin helper",
          ),
          writeFile(
            path.join(appimageDirectory, "AppDir", "epikrise.AppImage"),
            "nested AppDir fixture",
          ),
        ]);
        if (process.platform !== "win32") {
          await symlink(
            path.join(toolsDirectory, "linuxdeploy-ARCH.AppImage"),
            path.join(appimageDirectory, "linuxdeploy-link.AppImage"),
          );
        }

        const manifest = await stagePackages({
          target,
          commit,
          requestId,
          bundleRoot,
          stageRoot,
          packageFamily: "desktop",
          nativeBuild: nativeBuildEvidence(target),
          sourceArchiveSha256: "b".repeat(64),
          cacheKey: `synthetic-${commit}`,
          cacheRestored: false,
        });

        expect(manifest).toMatchObject({
          schema_version: 3,
          request_id: requestId,
          commit,
          target,
          package_family: "desktop",
          native_build: {
            runner_os: "Linux",
            runner_arch: target.startsWith("aarch64-") ? "ARM64" : "X64",
            rust_host: target,
            target,
            build_mode: "diagnostic",
          },
          source: {
            commit,
            archive_sha256: "b".repeat(64),
          },
          cache: {
            key: `synthetic-${commit}`,
            restored: false,
          },
          signed: false,
        });
        expect(manifest.files).toHaveLength(3);
        expect(manifest.files.map((file) => path.basename(file.path)).sort()).toEqual([
          "epikrise.AppImage",
          "epikrise.deb",
          "epikrise.rpm",
        ]);
        expect(manifest.files.map((file) => file.sha256).sort()).toEqual(
          packageContents
            .map((extension) =>
              createHash("sha256").update(`synthetic ${extension}`).digest("hex"),
            )
            .sort(),
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each(desktopTargets.slice(0, 2))(
    "rejects missing and ambiguous final packages for %s",
    async (target) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "epikrise-desktop-package-count-"),
      );
      const bundleRoot = path.join(directory, "bundle");
      const appimageTools = path.join(bundleRoot, "appimage", "tools");
      const stageOptions = {
        target,
        commit,
        requestId,
        bundleRoot,
        packageFamily: "desktop" as const,
        nativeBuild: nativeBuildEvidence(target),
        sourceArchiveSha256: "b".repeat(64),
        cacheKey: `synthetic-${commit}`,
        cacheRestored: false,
      };

      try {
        await Promise.all([
          mkdir(path.join(bundleRoot, "deb", "nested"), { recursive: true }),
          mkdir(path.join(bundleRoot, "rpm"), { recursive: true }),
          mkdir(appimageTools, { recursive: true }),
        ]);
        await Promise.all([
          writeFile(path.join(bundleRoot, "deb", "nested", "epikrise.deb"), "nested"),
          writeFile(path.join(bundleRoot, "rpm", "epikrise.rpm"), "rpm"),
          writeFile(path.join(appimageTools, "linuxdeploy-ARCH.AppImage"), "helper"),
          writeFile(
            path.join(appimageTools, "linuxdeploy-plugin-appimage-ARCH.AppImage"),
            "plugin helper",
          ),
        ]);
        await expect(
          stagePackages({
            ...stageOptions,
            stageRoot: path.join(directory, "missing"),
          }),
        ).rejects.toThrow(`Expected exactly one .deb package for ${target}, found 0.`);

        await writeLinuxBundleFile(bundleRoot, "epikrise.deb", "deb");
        await writeLinuxBundleFile(bundleRoot, "duplicate.deb", "duplicate deb");
        await writeLinuxBundleFile(bundleRoot, "epikrise.rpm", "rpm");
        await writeLinuxBundleFile(bundleRoot, "epikrise.AppImage", "AppImage");
        await expect(
          stagePackages({
            ...stageOptions,
            stageRoot: path.join(directory, "ambiguous"),
          }),
        ).rejects.toThrow(`Expected exactly one .deb package for ${target}, found 2.`);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("stages Store MSIX separately with target-bound integrity evidence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-store-msix-stage-"));
    const bundleRoot = path.join(directory, "msix");
    const stageRoot = path.join(directory, "stage");
    const target = "aarch64-pc-windows-msvc";

    try {
      await mkdir(bundleRoot, { recursive: true });
      await writeFile(path.join(bundleRoot, "epikrise-arm64.msix"), "unsigned-msix");
      const manifest = await stagePackages({
        target,
        commit,
        requestId,
        bundleRoot,
        stageRoot,
        packageFamily: "store-msix",
        nativeBuild: nativeBuildEvidence(target),
        sourceArchiveSha256: "b".repeat(64),
        cacheKey: `synthetic-${commit}`,
        cacheRestored: false,
      });

      expect(manifest).toMatchObject({
        package_family: "store-msix",
        target,
        native_build: {
          runner_arch: "ARM64",
          rust_host: target,
          target,
        },
        files: [
          {
            path: "files/epikrise-arm64.msix",
            sha256: createHash("sha256").update("unsigned-msix").digest("hex"),
          },
        ],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("stages and verifies standalone Store release assets for both architectures", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-store-release-assets-"),
    );
    const version = JSON.parse(
      await readFile(path.join(repoRoot, "package.json"), "utf8"),
    ).version;
    const msixVersion = deriveReleaseVersions(version).msixIdentityVersion;
    const targets = [
      {
        architecture: "x64",
        target: "x86_64-pc-windows-msvc",
        content: "unsigned-x64-msix",
      },
      {
        architecture: "arm64",
        target: "aarch64-pc-windows-msvc",
        content: "unsigned-arm64-msix",
      },
    ] as const;
    const artifactRoots = {
      x64: path.join(directory, "epikrise-store-msix-x64"),
      arm64: path.join(directory, "epikrise-store-msix-arm64"),
    };
    const outputRoot = path.join(directory, "release-assets");

    try {
      for (const target of targets) {
        const bundleRoot = path.join(directory, `${target.architecture}-bundle`);
        await mkdir(bundleRoot, { recursive: true });
        await writeFile(
          path.join(bundleRoot, `Epikrise_${msixVersion}_${target.architecture}.msix`),
          target.content,
        );
        await stagePackages({
          target: target.target,
          commit,
          requestId,
          bundleRoot,
          stageRoot: artifactRoots[target.architecture],
          packageFamily: "store-msix",
          nativeBuild: nativeBuildEvidence(target.target),
          sourceArchiveSha256: "b".repeat(64),
          cacheKey: `synthetic-${commit}`,
          cacheRestored: false,
        });
      }

      await stageStoreReleaseAssets({
        x64Root: artifactRoots.x64,
        arm64Root: artifactRoots.arm64,
        outputRoot,
        tag: `v${version}`,
        commit,
        requestId,
      });
      await expect(readdir(outputRoot)).resolves.toEqual(
        expect.arrayContaining([
          `Epikrise_${msixVersion}_x64.msix`,
          `Epikrise_${msixVersion}_x64.msix.manifest.json`,
          `Epikrise_${msixVersion}_arm64.msix`,
          `Epikrise_${msixVersion}_arm64.msix.manifest.json`,
        ]),
      );

      const manifest = JSON.parse(
        await readFile(
          path.join(outputRoot, `Epikrise_${msixVersion}_x64.msix.manifest.json`),
          "utf8",
        ),
      );
      expect(manifest).toMatchObject({
        tag: `v${version}`,
        commit,
        architecture: "x64",
        package: {
          file: `Epikrise_${msixVersion}_x64.msix`,
          sha256: createHash("sha256").update("unsigned-x64-msix").digest("hex"),
        },
        artifact_manifest: {
          package_family: "store-msix",
          files: [{ path: `Epikrise_${msixVersion}_x64.msix` }],
        },
      });
      await expect(
        verifyStoreReleaseAssets(outputRoot, {
          tag: `v${version}`,
          commit,
          requestId,
        }),
      ).resolves.toBeUndefined();

      const manifestPath = path.join(
        outputRoot,
        `Epikrise_${msixVersion}_x64.msix.manifest.json`,
      );
      const originalManifest = await readFile(manifestPath, "utf8");
      const releaseManifest = JSON.parse(originalManifest);
      for (const nativeBuild of [
        {
          ...releaseManifest.artifact_manifest.native_build,
          target: "aarch64-pc-windows-msvc",
        },
        {
          ...releaseManifest.artifact_manifest.native_build,
          build_mode: "signed-release",
        },
      ]) {
        await writeFile(
          manifestPath,
          JSON.stringify({
            ...releaseManifest,
            artifact_manifest: {
              ...releaseManifest.artifact_manifest,
              native_build: nativeBuild,
            },
          }),
        );
        await expect(
          verifyStoreReleaseAssets(outputRoot, {
            tag: `v${version}`,
            commit,
            requestId,
          }),
        ).rejects.toThrow("native build evidence does not match the diagnostic target");
      }
      await writeFile(manifestPath, originalManifest);

      await writeFile(
        path.join(outputRoot, `Epikrise_${msixVersion}_x64.msix`),
        "tampered-x64-msix",
      );
      await expect(
        verifyStoreReleaseAssets(outputRoot, {
          tag: `v${version}`,
          commit,
          requestId,
        }),
      ).rejects.toThrow("SHA-256 verification failed");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects missing, stale, tampered, and unmanifested downloads", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-desktop-download-"));
    const version = JSON.parse(
      await readFile(path.join(repoRoot, "package.json"), "utf8"),
    ).version;

    try {
      for (const target of desktopTargets) {
        const targetDirectory = path.join(directory, target);
        const filesDirectory = path.join(targetDirectory, "files");
        await mkdir(filesDirectory, { recursive: true });
        const extensions = target.includes("unknown-linux")
          ? ["deb", "rpm", "AppImage"]
          : target.includes("apple-darwin")
            ? ["dmg"]
            : ["exe"];
        const files = [];
        for (const extension of extensions) {
          const name = `${target}.${extension}`;
          const contents = `synthetic ${target} ${extension}`;
          const filePath = path.join(filesDirectory, name);
          await writeFile(filePath, contents);
          files.push({
            path: `files/${name}`,
            size_bytes: Buffer.byteLength(contents),
            sha256: createHash("sha256").update(contents).digest("hex"),
          });
        }
        await writeFile(
          path.join(targetDirectory, "manifest.json"),
          JSON.stringify({
            schema_version: 3,
            request_id: requestId,
            commit,
            ...syntheticBuildProvenance(commit),
            target,
            package_family: "desktop",
            native_build: {
              runner_os: nativeBuildEvidence(target).runnerOS,
              runner_arch: nativeBuildEvidence(target).runnerArch,
              rust_host: target,
              target,
              build_mode: "diagnostic",
            },
            version,
            signed: false,
            files,
          }),
        );

        if (target.endsWith("-pc-windows-msvc")) {
          const storeDirectory = path.join(directory, `${target}-store-msix`);
          const storeFilesDirectory = path.join(storeDirectory, "files");
          const contents = `synthetic ${target} msix`;
          const fileName = `${target}.msix`;
          await mkdir(storeFilesDirectory, { recursive: true });
          await writeFile(path.join(storeFilesDirectory, fileName), contents);
          await writeFile(
            path.join(storeDirectory, "manifest.json"),
            JSON.stringify({
              schema_version: 3,
              request_id: requestId,
              commit,
              ...syntheticBuildProvenance(commit),
              target,
              package_family: "store-msix",
              native_build: {
                runner_os: "Windows",
                runner_arch: target.startsWith("aarch64-") ? "ARM64" : "X64",
                rust_host: target,
                target,
                build_mode: "diagnostic",
              },
              version,
              signed: false,
              files: [
                {
                  path: `files/${fileName}`,
                  size_bytes: Buffer.byteLength(contents),
                  sha256: createHash("sha256").update(contents).digest("hex"),
                },
              ],
            }),
          );
        }
      }

      const expected = { requestId, commit, version };
      expect(await verifyArtifactSet(directory, expected)).toHaveLength(6);
      await expect(
        verifyArtifactSet(path.join(directory, "missing"), expected),
      ).rejects.toThrow();

      const firstManifestPath = path.join(
        directory,
        desktopTargets[0],
        "manifest.json",
      );
      const firstManifest: {
        files: Array<{ path: string }>;
        source: { commit: string; archive_sha256: string };
        [key: string]: unknown;
      } = JSON.parse(await readFile(firstManifestPath, "utf8"));
      await writeFile(
        firstManifestPath,
        JSON.stringify({ ...firstManifest, commit: "b".repeat(40) }),
      );
      await expect(verifyArtifactSet(directory, expected)).rejects.toThrow(
        "commit SHA does not match",
      );
      await writeFile(firstManifestPath, JSON.stringify(firstManifest));

      await writeFile(
        firstManifestPath,
        JSON.stringify({
          ...firstManifest,
          source: { ...firstManifest.source, archive_sha256: "invalid" },
        }),
      );
      await expect(verifyArtifactSet(directory, expected)).rejects.toThrow(
        "Source evidence is invalid",
      );
      await writeFile(firstManifestPath, JSON.stringify(firstManifest));

      const firstManifestFiles: Array<{ path: string }> = firstManifest.files;
      const incompleteManifest = {
        ...firstManifest,
        files: firstManifestFiles.filter((file) => !file.path.endsWith(".rpm")),
      };
      await writeFile(firstManifestPath, JSON.stringify(incompleteManifest));
      await expect(verifyArtifactSet(directory, expected)).rejects.toThrow(
        "missing the required .rpm",
      );
      await writeFile(firstManifestPath, JSON.stringify(firstManifest));

      const tamperedFile = path.join(
        directory,
        desktopTargets[0],
        "files",
        `${desktopTargets[0]}.deb`,
      );
      const originalContents = `synthetic ${desktopTargets[0]} deb`;
      await writeFile(tamperedFile, originalContents.replace("synthetic", "tamperedd"));
      await expect(verifyArtifactSet(directory, expected)).rejects.toThrow(
        "SHA-256 verification failed",
      );
      await writeFile(tamperedFile, originalContents);
      await writeFile(
        path.join(directory, desktopTargets[0], "files", "extra.txt"),
        "unlisted",
      );
      await expect(verifyArtifactSet(directory, expected)).rejects.toThrow(
        "not declared in its manifest",
      );
      await rm(path.join(directory, desktopTargets[0], "files", "extra.txt"));

      const storeDirectory = path.join(directory, "x86_64-pc-windows-msvc-store-msix");
      const storeManifestPath = path.join(storeDirectory, "manifest.json");
      const storeManifest = JSON.parse(await readFile(storeManifestPath, "utf8"));
      const storePackagePath = path.join(
        storeDirectory,
        "files",
        "x86_64-pc-windows-msvc.msix",
      );
      const storeContents = "synthetic x86_64-pc-windows-msvc msix";
      await writeFile(
        storePackagePath,
        storeContents.replace("synthetic", "tamperedd"),
      );
      await expect(verifyArtifactSet(directory, expected)).rejects.toThrow(
        "SHA-256 verification failed",
      );
      await writeFile(storePackagePath, storeContents);

      await writeFile(
        storeManifestPath,
        JSON.stringify({
          ...storeManifest,
          target: "aarch64-pc-windows-msvc",
        }),
      );
      await expect(verifyArtifactSet(directory, expected)).rejects.toThrow(
        "Artifact target does not match its download slot",
      );
      await writeFile(storeManifestPath, JSON.stringify(storeManifest));

      await rm(path.join(directory, "x86_64-pc-windows-msvc-store-msix"), {
        recursive: true,
      });
      await expect(verifyArtifactSet(directory, expected)).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps the workflow manual, read-only, and fixed to the six planned runners", async () => {
    const dispatchWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/desktop-builds.yml"),
      "utf8",
    );
    const buildWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/desktop-diagnostic-build.yml"),
      "utf8",
    );
    const workflow = `${dispatchWorkflow}\n${buildWorkflow}`;
    expect(dispatchWorkflow).toContain("workflow_dispatch:");
    expect(dispatchWorkflow).not.toMatch(/^\s+(push|pull_request):/m);
    expect(dispatchWorkflow).toMatch(
      /\n {2}build:\s+name: Build desktop diagnostic packages\s+uses: \.\/\.github\/workflows\/desktop-diagnostic-build\.yml\s+permissions:\s+contents: read\s+with:\s+request_id: \$\{\{ inputs\.request_id \}\}\s+expected_sha: \$\{\{ inputs\.expected_sha \}\}\s+windows_arm64_symbols: \$\{\{ inputs\.windows_arm64_symbols \}\}/,
    );
    expect(dispatchWorkflow).toMatch(
      /\n {2}store-msix:[\s\S]*?commit: \$\{\{ inputs\.expected_sha \}\}\s+request_id: \$\{\{ inputs\.request_id \}\}\s+previous_store_version: \$\{\{ inputs\.previous_store_version \|\| '' \}\}/,
    );
    expect(buildWorkflow).toMatch(
      /workflow_call:\s+inputs:\s+request_id:\s+description: [^\n]+\s+required: true\s+type: string\s+expected_sha:\s+description: [^\n]+\s+required: true\s+type: string\s+windows_arm64_symbols:\s+description: [^\n]+\s+required: false\s+default: false\s+type: boolean/,
    );
    expect(workflow).toContain("contents: read");
    expect(workflow).toContain("ref: ${{ inputs.expected_sha }}");
    expect(workflow).toContain("EPIKRISE_RUNNER_ARCH: ${{ runner.arch }}");
    expect(workflow).toContain("EPIKRISE_RUNNER_OS: ${{ runner.os }}");
    expect(workflow).toContain("EPIKRISE_NATIVE_BUILD_TARGET: ${{ matrix.target }}");
    expect(workflow).toContain("EPIKRISE_BUILD_MODE: diagnostic");
    expect(workflow).toContain(
      'pnpm tauri build --target "$TARGET" --bundles "${bundles[@]}" --no-sign',
    );
    expect(workflow).not.toContain("pnpm exec tauri build");
    expect(workflow).toContain(
      "src-tauri/target/host-$host_target/$TARGET/release/bundle",
    );
    expect(workflow).toContain("windows-2025");
    expect(workflow).toContain("windows-11-vs2026-arm");
    expect(workflow).toContain("build-native-windows.cmd");
    expect(workflow).not.toContain("~/.cache/epikrise/windows\n");
    expect(workflow).toContain("actions/upload-artifact@v7");
    expect(workflow).toContain("${{ runner.arch }}");
    expect(workflow).toContain("ubuntu-24.04-arm");
    expect(workflow).toContain("ubuntu-24.04");
    expect(workflow).toContain("macos-15-intel");
    expect(workflow).toContain("macos-15");
    for (const target of desktopTargets) expect(workflow).toContain(target);
    const rustToolchainStep = workflow.indexOf("uses: dtolnay/rust-toolchain@stable");
    const nativeGuardStep = workflow.indexOf(
      "- name: Verify native build host and target",
    );
    const cacheStep = workflow.indexOf("- name: Cache native OCR and Cargo inputs");
    const dependencyInstallStep = workflow.indexOf("- name: Install dependencies");
    const nativeDependencySetupStep = workflow.indexOf(
      "- name: Install Linux build dependencies",
    );
    expect(nativeGuardStep).toBeGreaterThan(rustToolchainStep);
    expect(nativeGuardStep).toBeGreaterThan(cacheStep);
    expect(nativeGuardStep).toBeGreaterThan(dependencyInstallStep);
    expect(nativeGuardStep).toBeLessThan(nativeDependencySetupStep);
    expect(workflow).not.toContain("cargo-xwin");
    expect(workflow).not.toContain("EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD");
    const windowsBuildStep = workflow.indexOf("- name: Build Windows installer");
    const verifyOcrStep = workflow.indexOf("- name: Verify staged OCR architectures");
    expect(windowsBuildStep).toBeGreaterThanOrEqual(0);
    expect(verifyOcrStep).toBeGreaterThan(windowsBuildStep);
    expect(workflow).toContain("scripts/tauri-build-output.sh");
    expect(workflow).toContain("verify-binary-architecture.mjs");
    expect(workflow).toContain("x86_64-pc-windows-msvc|aarch64-pc-windows-msvc)");
    const storeMsixWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/store-msix.yml"),
      "utf8",
    );
    expect(storeMsixWorkflow).toContain("--package-family store-msix");
    expect(storeMsixWorkflow).toContain("fetch-tags: true");
    expect(workflow).toContain("--package-family desktop");
    expect(storeMsixWorkflow).toContain("Stage Store MSIX with integrity manifest");
    expect(storeMsixWorkflow).toContain("artifact-staging/store-msix-artifact/");
    expect(storeMsixWorkflow).toContain(
      "epikrise-store-msix-${{ matrix.architecture }}",
    );
    expect(workflow).toContain('--runner-os "$RUNNER_OS"');
    expect(workflow).toContain('--runner-arch "$RUNNER_ARCH"');
    expect(workflow).toContain('--rust-host "$host_target"');
    expect(storeMsixWorkflow).toMatch(
      /Create unsigned Store MSIX[\s\S]*Stage Store MSIX with integrity manifest[\s\S]*epikrise-store-msix-/,
    );
  });

  it("checks Visual Studio paths outside parenthesized CMD blocks", async () => {
    const buildScript = await readFile(
      path.join(repoRoot, "scripts/build-native-windows.cmd"),
      "utf8",
    );
    expect(buildScript).toContain('if exist "%vswhere%" goto vswhere_found');
    expect(buildScript).toContain(
      'set "vs_component=Microsoft.VisualStudio.Component.VC.Tools.x86.x64"',
    );
    expect(buildScript).toContain(
      'set "vs_component=Microsoft.VisualStudio.Component.VC.Tools.ARM64"',
    );
    expect(buildScript).toContain(
      '"%vswhere%" -latest -products * -requires %vs_component% -property installationPath',
    );
    expect(buildScript).toContain('if exist "%vcvarsall%" goto vcvarsall_found');
    expect(buildScript).not.toContain('set "EPIKRISE_RUNNER_ARCH=');
    expect(buildScript).toContain(
      'where.exe /r "%VSINSTALLDIR%\\VC\\Tools\\MSVC" link.exe 2>nul | findstr /i /c:"\\Host%VSCMD_ARG_HOST_ARCH%\\%VSCMD_ARG_TGT_ARCH%\\link.exe"',
    );
    expect(buildScript).toContain(
      'set "CARGO_TARGET_AARCH64_PC_WINDOWS_MSVC_LINKER=%EPIKRISE_MSVC_LINK_EXE%"',
    );
    expect(buildScript).toContain(
      'set "vs_cmake_bin=%VSINSTALLDIR%\\Common7\\IDE\\CommonExtensions\\Microsoft\\CMake\\CMake\\bin"',
    );
    expect(buildScript).toContain('set "PATH=%vs_cmake_bin%;%PATH%"');
    expect(buildScript).toContain("where.exe cmake.exe >nul 2>&1");
    expect(buildScript).toContain(
      'set "INCLUDE=%msvc_toolset_dir%\\include;%INCLUDE%"',
    );
    expect(buildScript).toContain(
      'set "LIB=%msvc_toolset_dir%\\lib\\%windows_arch%;%LIB%"',
    );
    expect(buildScript).toContain('where.exe clang.exe > "%clang_file%" 2>nul');
    expect(buildScript).toContain(
      'where.exe /r "%VSINSTALLDIR%\\VC\\Tools\\Llvm" clang.exe > "%clang_file%" 2>nul',
    );
    const clangArchitectureCheck = buildScript.indexOf(
      "node scripts\\verify-binary-architecture.mjs aarch64-pc-windows-msvc",
    );
    expect(clangArchitectureCheck).toBeGreaterThan(buildScript.indexOf(":clang_found"));
    expect(clangArchitectureCheck).toBeLessThan(
      buildScript.indexOf('set "PATH=%clang_bin%;%PATH%"'),
    );
    expect(buildScript).toContain("Clang is required to build ring for Windows ARM64.");
    expect(buildScript).toContain(
      "Clang must be an ARM64 executable for native Windows ARM64 builds:",
    );
    expect(buildScript).toContain(
      'where.exe /r "%VSINSTALLDIR%\\VC\\Tools\\MSVC" cl.exe 2>nul | findstr /i /c:"\\Host%VSCMD_ARG_HOST_ARCH%\\%VSCMD_ARG_TGT_ARCH%\\cl.exe"',
    );
    expect(buildScript).toContain('set /p "EPIKRISE_MSVC_CL_EXE="<"%msvc_cl_file%"');
    expect(buildScript).toContain("if defined EPIKRISE_MSVC_CL_EXE goto msvc_cl_found");
    expect(buildScript).toContain('set "MSYS2_ENV_CONV_EXCL=INCLUDE=;LIB=;LIBPATH="');
    expect(buildScript).toContain('node scripts\\git-bash.mjs > "%git_bash_output%"');
    expect(buildScript).toContain(
      'call "%EPIKRISE_GIT_BASH_EXE%" scripts/build-native-windows.sh "%windows_arch%" "%build_mode%"',
    );
    expect(buildScript).toContain('set "EPIKRISE_NATIVE_WINDOWS_ENV_INITIALIZED=1"');
    expect(buildScript).toContain('if /I "%build_mode%"=="tauri" goto tauri_launcher');
    expect(buildScript).toContain("node scripts\\tauri.mjs --run-with-msvc-env");
    expect(buildScript).not.toContain("call bash scripts/build-native-windows.sh");
    expect(buildScript).not.toMatch(/if\s+not exist\s+"%(?:vswhere|vcvarsall)%"\s*\(/i);

    const tauriScript = await readFile(path.join(repoRoot, "scripts/tauri.sh"), "utf8");
    expect(tauriScript).toContain("native_guard_args=(--native-only --tauri-cli)");
    expect(tauriScript).toContain("native_guard_args=(--native-only --tauri-build)");
    expect(tauriScript).toContain("native_guard_args=(--native-only --tauri-dev)");
    expect(tauriScript.match(/\$\{native_guard_args\[@\]\}/g)).toHaveLength(2);

    const ocrBuildScript = await readFile(
      path.join(repoRoot, "scripts/build-native-windows-ocr.sh"),
      "utf8",
    );
    expect(ocrBuildScript).toContain('msvc_include_dir="$msvc_toolset_dir/include"');
    expect(ocrBuildScript).toContain('"$msvc_include_dir/vcruntime.h"');
    expect(ocrBuildScript).toContain(
      'INCLUDE="$msvc_include_dir_windows${INCLUDE:+;$INCLUDE}"',
    );
    expect(ocrBuildScript).toContain('-DCMAKE_C_COMPILER="$msvc_cl_cmake"');
    expect(ocrBuildScript).toContain('-DCMAKE_CXX_COMPILER="$msvc_cl_cmake"');
  });

  it("signs Windows release updater artifacts instead of skipping signing", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-windows-release-sign-"),
    );
    const binDir = path.join(directory, "bin");
    const buildLog = path.join(directory, "build.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "pnpm"),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" "${TAURI_SIGNING_PRIVATE_KEY:-unset}" > "$BUILD_LOG"\n',
      );

      await execFile("bash", ["scripts/build-native-windows.sh", "x64", "release"], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
          BUILD_LOG: buildLog,
          EPIKRISE_WINDOWS_WEBVIEW_MODE: "embedBootstrapper",
          TAURI_SIGNING_PRIVATE_KEY: "test-private-key",
          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "test-password",
        },
      });

      const [command, signingKey] = (await readFile(buildLog, "utf8"))
        .trimEnd()
        .split(/\r?\n/);
      expect(command).toContain("tauri build --target x86_64-pc-windows-msvc");
      expect(command).toContain("--features updater-windows-x86_64-nsis");
      expect(command).not.toContain("--no-sign");
      expect(signingKey).toBe("test-private-key");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses a lower-memory release profile for native Windows diagnostic builds", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-windows-diagnostic-"),
    );
    const binDir = path.join(directory, "bin");
    const buildLog = path.join(directory, "build.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "pnpm"),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$CARGO_PROFILE_RELEASE_CODEGEN_UNITS" "$CARGO_PROFILE_RELEASE_LTO" "$CARGO_PROFILE_RELEASE_OPT_LEVEL" "$*" > "$BUILD_LOG"\n',
      );

      await execFile(
        "bash",
        ["scripts/build-native-windows.sh", "arm64", "diagnostic"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            BUILD_LOG: buildLog,
          },
        },
      );

      expect((await readFile(buildLog, "utf8")).trimEnd().split(/\r?\n/)).toEqual([
        "16",
        "false",
        "2",
        "tauri build --target aarch64-pc-windows-msvc",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("signed release artifacts", () => {
  const targetSuffixes: Record<string, string[]> = {
    "x86_64-unknown-linux-gnu": [".deb", ".rpm", ".AppImage", ".AppImage.sig"],
    "aarch64-unknown-linux-gnu": [".deb", ".rpm", ".AppImage", ".AppImage.sig"],
    "x86_64-apple-darwin": [".dmg", ".app.tar.gz", ".app.tar.gz.sig"],
    "aarch64-apple-darwin": [".dmg", ".app.tar.gz", ".app.tar.gz.sig"],
    "x86_64-pc-windows-msvc": [
      "-offline.exe",
      "-offline.exe.sig",
      "-bootstrapper.exe",
      "-bootstrapper.exe.sig",
    ],
    "aarch64-pc-windows-msvc": [
      "-offline.exe",
      "-offline.exe.sig",
      "-bootstrapper.exe",
      "-bootstrapper.exe.sig",
    ],
  };
  const releaseCommit = "0123456789abcdef0123456789abcdef01234567";

  it("runs the macOS updater smoke check for every pull request", async () => {
    const workflow = await readFile(
      path.join(repoRoot, ".github/workflows/macos-updater-bundle-smoke.yml"),
      "utf8",
    );
    const pullRequestTrigger = (
      parseYaml(workflow) as { on?: { pull_request?: object | null } }
    ).on?.pull_request;

    expect(pullRequestTrigger).not.toBeUndefined();
    expect(Object.keys(pullRequestTrigger ?? {})).not.toContain("paths");
    expect(Object.keys(pullRequestTrigger ?? {})).not.toContain("paths-ignore");
    // The YAML merge key is not expanded by default, so a path filter could hide under it.
    expect(Object.keys(pullRequestTrigger ?? {})).not.toContain("<<");
    expect(Object.keys(pullRequestTrigger ?? {})).not.toContain("branches");
    expect(Object.keys(pullRequestTrigger ?? {})).not.toContain("branches-ignore");
    expect((pullRequestTrigger as { types?: string[] } | null)?.types ?? []).toEqual(
      expect.arrayContaining(["opened", "synchronize", "reopened", "edited"]),
    );
  });

  it("requests updater-enabled app bundles for both macOS release targets", async () => {
    const workflow = await readFile(
      path.join(repoRoot, ".github/workflows/updater-build.yml"),
      "utf8",
    );
    for (const target of ["x86_64-apple-darwin", "aarch64-apple-darwin"]) {
      const targetConfig = workflow
        .split("\n          - target: ")
        .find((section) => section.startsWith(target));
      expect(targetConfig).toContain("bundles: app dmg");
    }
  });

  async function createOcrFixture(root: string, target: string) {
    const nativeTarget = nativeBuildEvidence(target).target;
    const resourceRoot = path.join(root, "resources", "ocr");
    const binaryRoot = path.join(root, "binaries");
    const pdfiumName = nativeTarget.includes("apple-darwin")
      ? "libpdfium.dylib"
      : nativeTarget.includes("windows-msvc")
        ? "pdfium.dll"
        : "libpdfium.so";
    const tesseractName = nativeTarget.includes("windows-msvc")
      ? `tesseract-${nativeTarget}.exe`
      : `tesseract-${nativeTarget}`;

    await mkdir(path.join(resourceRoot, "pdfium"), { recursive: true });
    await mkdir(path.join(resourceRoot, "tessdata"), { recursive: true });
    await mkdir(binaryRoot, { recursive: true });
    await writeFile(
      path.join(resourceRoot, "pdfium", pdfiumName),
      `pdfium-${nativeTarget}`,
    );
    await writeFile(
      path.join(resourceRoot, "tessdata", "deu.traineddata"),
      `deu-${nativeTarget}`,
    );
    for (const language of ["eng", "fra", "ita", "spa"]) {
      await writeFile(
        path.join(resourceRoot, "tessdata", `${language}.traineddata`),
        `${language}-${nativeTarget}`,
      );
    }
    await writeFile(path.join(binaryRoot, tesseractName), `tesseract-${nativeTarget}`);
    return { resourceRoot, binaryRoot };
  }

  it("requires an unpadded tag to match the package version", () => {
    expect(validateReleaseTag("v2026.9.4", "2026.9.4")).toEqual({
      tag: "v2026.9.4",
      releaseVersion: "2026.9.4",
      updateProtocolVersion: "2026.9.4",
    });
    expect(() => validateReleaseTag("v2026.09.4", "2026.9.4")).toThrow("vYYYY.M.MICRO");
    expect(() => validateReleaseTag("v2026.9.4", "2026.9.3")).toThrow(
      "match package.json",
    );
  });

  it("promotes only releases that are not older than the current latest", () => {
    expect(shouldPromoteLatest("v2026.10.0", undefined)).toBe(true);
    expect(shouldPromoteLatest("v2026.10.0", "v2026.9.99")).toBe(true);
    expect(shouldPromoteLatest("v2027.1.0", "v2026.12.99")).toBe(true);
    expect(shouldPromoteLatest("v2026.9.4", "v2026.9.4")).toBe(true);
    expect(shouldPromoteLatest("v2026.9.3", "v2026.9.4")).toBe(false);
    expect(() => shouldPromoteLatest("v2026.09.4", "v2026.9.4")).toThrow(
      "not unpadded CalVer",
    );
  });

  it("recovers only drafts created for the same tag and commit", () => {
    const tag = "v2026.10.0";
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const release = {
      isDraft: true,
      tagName: tag,
      body: `<!-- epikrise-signed-release-commit:${commit} -->\nRelease notes`,
    };

    expect(() => assertRecoverableReleaseDraft(release, tag, commit)).not.toThrow();
    expect(() =>
      assertRecoverableReleaseDraft({ ...release, isDraft: false }, tag, commit),
    ).toThrow("Only an existing draft release can be recovered.");
    expect(() =>
      assertRecoverableReleaseDraft({ ...release, tagName: "v2026.9.4" }, tag, commit),
    ).toThrow("Existing draft tag does not match.");
    expect(() =>
      assertRecoverableReleaseDraft(
        { ...release, body: "<!-- epikrise-signed-release-commit:other -->" },
        tag,
        commit,
      ),
    ).toThrow("Existing draft was not created for this commit.");
  });

  it("runs feature-gated updater tests in Rust CI", async () => {
    const packageJson = JSON.parse(
      await readFile(path.join(repoRoot, "package.json"), "utf8"),
    );
    const rustWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/rust-tests.yml"),
      "utf8",
    );

    expect(rustWorkflow).toMatch(/^[ \t]+run: pnpm test:rust[ \t]*$/m);
    expect(packageJson.scripts["test:rust"]).toContain("pnpm test:rust:updater");
    expect(packageJson.scripts["test:rust:updater"]).toContain(
      "--features direct-release-updater updater::tests",
    );
  });

  it("configures Linux application menu categories for deb and rpm", async () => {
    const config = JSON.parse(
      await readFile(path.join(repoRoot, "src-tauri/tauri.linux.conf.json"), "utf8"),
    );
    const template = await readFile(
      path.join(repoRoot, "src-tauri/linux.desktop"),
      "utf8",
    );

    expect(config.bundle.category).toBe("Medical");
    expect(config.bundle.linux.deb.desktopTemplate).toBe("linux.desktop");
    expect(config.bundle.linux.rpm.desktopTemplate).toBe("linux.desktop");
    expect(template).toMatch(
      /^Categories=Office;Science;MedicalSoftware;ArtificialIntelligence;$/m,
    );
  });

  it("keeps signed release publication separate from diagnostic builds", async () => {
    // The matrix build lives in the reusable workflow; prepend it so the signed-release
    // job slices below stay contiguous.
    const updaterBuildWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/updater-build.yml"),
      "utf8",
    );
    const signedReleaseWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/signed-release.yml"),
      "utf8",
    );
    const releaseWorkflow = `${updaterBuildWorkflow}\n${signedReleaseWorkflow}`;
    const diagnosticDispatchWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/desktop-builds.yml"),
      "utf8",
    );
    const diagnosticBuildWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/desktop-diagnostic-build.yml"),
      "utf8",
    );
    const diagnosticWorkflow = `${diagnosticDispatchWorkflow}\n${diagnosticBuildWorkflow}`;
    const qualityWorkflows = [
      "frontend-tests.yml",
      "rust-tests.yml",
      "security-audit.yml",
      "quality-checks.yml",
    ];
    const qualityWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/quality-checks.yml"),
      "utf8",
    );
    const cargoManifest = TOML.parse(
      await readFile(path.join(repoRoot, "src-tauri/Cargo.toml"), "utf8"),
    );
    const tauriConfig = JSON.parse(
      await readFile(path.join(repoRoot, "src-tauri/tauri.conf.json"), "utf8"),
    );
    const releaseTauriConfig = JSON.parse(
      await readFile(path.join(repoRoot, "src-tauri/tauri.release.conf.json"), "utf8"),
    );

    expect(releaseWorkflow).toContain('      - "v*"');
    expect(releaseWorkflow).toContain("ref: ${{ github.sha }}");
    expect(releaseWorkflow).toContain("EPIKRISE_RUNNER_OS: ${{ runner.os }}");
    expect(releaseWorkflow).toContain("EPIKRISE_RUNNER_ARCH: ${{ runner.arch }}");
    expect(releaseWorkflow).toContain(
      "EPIKRISE_NATIVE_BUILD_TARGET: ${{ matrix.target }}",
    );
    expect(releaseWorkflow).toContain("EPIKRISE_BUILD_MODE: signed-release");
    expect(releaseWorkflow).toContain("EPIKRISE_SOURCE_ARCHIVE_SHA256");
    expect(releaseWorkflow).toContain("EPIKRISE_NATIVE_CACHE_KEY");
    expect(releaseWorkflow).toContain("EPIKRISE_WINDOWS_CACHE_KEY");
    expect(releaseWorkflow).toContain('--cache-restored "$cache_restored"');
    expect(diagnosticWorkflow).toContain("Capture cache restore details");
    expect(diagnosticWorkflow).toContain("EPIKRISE_SOURCE_ARCHIVE_SHA256");
    expect(diagnosticWorkflow).toContain(
      '--source-archive-sha256 "$EPIKRISE_SOURCE_ARCHIVE_SHA256"',
    );
    expect(diagnosticWorkflow).toContain('--cache-restored "$EPIKRISE_CACHE_RESTORED"');
    const rustToolchainStep = releaseWorkflow.indexOf(
      "uses: dtolnay/rust-toolchain@stable",
    );
    const nativeGuardStep = releaseWorkflow.indexOf(
      "- name: Verify native build host and target",
    );
    const sourceInstallStep = releaseWorkflow.indexOf("- name: Install source tooling");
    const workspaceSetupStep = releaseWorkflow.indexOf(
      "- name: Prepare normalized release workspace",
    );
    expect(nativeGuardStep).toBeGreaterThan(rustToolchainStep);
    expect(nativeGuardStep).toBeGreaterThan(sourceInstallStep);
    expect(nativeGuardStep).toBeLessThan(workspaceSetupStep);
    expect(releaseWorkflow).toContain("--native-only --tauri-build");
    expect(releaseWorkflow).not.toContain("cargo-xwin");
    expect(releaseWorkflow).not.toContain("EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD");
    expect(releaseWorkflow).toMatch(
      /approve-builds:\s+[\s\S]*?needs:\s+- validate\s+- verify-frontend\s+- verify-rust\s+- verify-security\s+- verify-quality/,
    );
    expect(signedReleaseWorkflow).toMatch(
      /\n {2}build:\s+name: Build signed updater packages\s+needs:\s+- validate\s+- verify-frontend\s+- verify-rust\s+- verify-security\s+- verify-quality\s+permissions:\s+contents: read\s+uses: \.\/\.github\/workflows\/updater-build\.yml\s+secrets: inherit/,
    );
    expect(releaseWorkflow).not.toMatch(/build:\s+needs: approve-builds/);
    expect(releaseWorkflow).toMatch(/store-msix:\s+[\s\S]*?needs: \[approve-builds\]/);
    const frontendWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/frontend-tests.yml"),
      "utf8",
    );
    expect(frontendWorkflow).toContain("name: UI and i18n");
    expect(frontendWorkflow).toContain('name: "Playwright browser tests"');
    expect(frontendWorkflow).toContain("name: playwright-report");
    expect(frontendWorkflow).toContain("run: pnpm test:e2e");
    expect(frontendWorkflow).toContain("run: pnpm test:ui && pnpm test:i18n");
    expect(qualityWorkflow).toContain(
      "run: pnpm lint && pnpm format:check && pnpm build",
    );
    expect(qualityWorkflow).toMatch(/pull_request:\s+branches:\s+\[main\]/);
    expect(qualityWorkflow).toMatch(
      /push:\s+branches:\s+\[main, development, documentation\]/,
    );
    for (const workflow of qualityWorkflows) {
      const workflowSource = await readFile(
        path.join(repoRoot, ".github/workflows", workflow),
        "utf8",
      );
      expect(releaseWorkflow).toContain(`uses: ./.github/workflows/${workflow}`);
      expect(workflowSource).toContain("workflow_call:");
      expect(workflowSource).toContain("ref: ${{ github.sha }}");
      expect(workflowSource).toMatch(/pull_request:\s+branches:\s+\[main\]/);
      if (workflow === "quality-checks.yml") {
        expect(workflowSource).toMatch(
          /push:\s+branches:\s+\[main, development, documentation\]/,
        );
      } else {
        expect(workflowSource).toMatch(/push:\s+branches:\s+\[main, development\]/);
      }
    }
    expect(releaseWorkflow).toContain(
      "TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}",
    );
    expect(releaseWorkflow).toContain("environment: release");
    const stageJobStart = releaseWorkflow.indexOf("\n  stage:");
    const approveJobStart = releaseWorkflow.indexOf("\n  approve:");
    const publishJobStart = releaseWorkflow.indexOf("\n  publish:");
    expect(stageJobStart).toBeGreaterThan(-1);
    expect(approveJobStart).toBeGreaterThan(stageJobStart);
    expect(publishJobStart).toBeGreaterThan(stageJobStart);
    expect(publishJobStart).toBeGreaterThan(approveJobStart);
    const stageJob = releaseWorkflow.slice(stageJobStart, approveJobStart);
    const approveJob = releaseWorkflow.slice(approveJobStart, publishJobStart);
    const publishJob = releaseWorkflow.slice(publishJobStart);
    expect(stageJob).toContain("needs: [build, store-msix]");
    expect(stageJob).toContain("attestations: read");
    expect(stageJob).toContain('gh attestation verify "${bundles[0]}"');
    expect(stageJob).toContain("node scripts/desktop-builds.mjs stage-store-release");
    expect(stageJob.indexOf("gh attestation verify")).toBeLessThan(
      stageJob.indexOf("gh release create"),
    );
    expect(stageJob).toContain("Create or recover draft and verify release assets");
    expect(stageJob).toContain("verify-uploaded");
    expect(stageJob).not.toContain("-F draft=false");
    expect(stageJob).toContain("asset-evidence");
    expect(stageJob).toContain("name: acceptance-evidence-${{ github.run_id }}");
    expect(stageJob).toContain("overwrite: true");
    expect(approveJob).toContain("needs: [stage, store-msix]");
    expect(approveJob).toContain("environment:\n      name: release");
    expect(approveJob).not.toContain("concurrency:");
    expect(publishJob).toContain("needs: [stage, approve, store-msix]");
    expect(publishJob).not.toContain("environment:");
    expect(publishJob).toContain("validate-draft");
    expect(publishJob).toContain("actions/download-artifact@v8");
    expect(publishJob).toContain("name: acceptance-evidence-${{ github.run_id }}");
    expect(publishJob).toContain(
      "--evidence-file release-evidence/release-assets.json",
    );
    expect(publishJob.indexOf("--evidence-file")).toBeLessThan(
      publishJob.indexOf("-F draft=false"),
    );
    expect(publishJob).toContain("-F draft=false");
    expect(releaseWorkflow).toContain("group: updater-release-${{ github.ref_name }}");
    expect(publishJob).toMatch(
      /concurrency:\s+group: updater-release\s+queue: max\s+cancel-in-progress: false/,
    );
    expect(publishJob).toContain(
      'gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$GITHUB_REF_NAME"',
    );
    expect(publishJob).toContain('gh api "repos/$GITHUB_REPOSITORY/git/tags/$tag_sha"');
    expect(publishJob).toContain(
      '[[ "$tag_type" != "commit" || "$tag_sha" != "$GITHUB_SHA" ]]',
    );
    expect(publishJob.indexOf("Release tag no longer points")).toBeLessThan(
      publishJob.indexOf("-F draft=false"),
    );
    expect(releaseWorkflow).toContain("--bundles appimage");
    expect(releaseWorkflow).toContain("--bundles deb rpm");
    expect(releaseWorkflow).toContain('"features":[]');
    expect(releaseWorkflow).toMatch(/features":\[\]\}\}' \\\s*--bundles deb rpm/);
    expect(cargoManifest).toMatchObject({ features: { default: [] } });
    expect(tauriConfig.build.features ?? []).not.toContain("direct-release-updater");
    expect(releaseTauriConfig.plugins.updater.requireSignedVersion).toBe(true);
    expect(diagnosticWorkflow).not.toContain("tauri.release.conf.json");
    expect(diagnosticWorkflow).not.toContain("--features");
    expect(releaseWorkflow).toContain("release-bundles/nsis/offlineInstaller");
    expect(releaseWorkflow).toContain("embedBootstrapper");
    expect(releaseWorkflow).toContain("offlineInstaller");
    expect(releaseWorkflow).not.toContain("windows-x86_64-msi");
    expect(releaseWorkflow).not.toContain("windows-aarch64-msi");
    expect(releaseWorkflow).toContain("--draft");
    expect(releaseWorkflow).toContain("validate-draft");
    expect(releaseWorkflow).toContain("--clobber");
    expect(releaseWorkflow).toContain("epikrise-signed-release-commit:");
    expect(releaseWorkflow).toContain("Verify staged OCR architectures");
    expect(releaseWorkflow).toContain("scripts/tauri-build-output.sh");
    expect(releaseWorkflow).toContain("verify-runtime-dependencies.mjs");
    expect(releaseWorkflow).toContain('--runner-os "$RUNNER_OS"');
    expect(releaseWorkflow).toContain('--runner-arch "$RUNNER_ARCH"');
    expect(releaseWorkflow).toContain('--rust-host "$host_target"');
    expect(releaseWorkflow).toContain(
      "x86_64-pc-windows-msvc|aarch64-pc-windows-msvc)",
    );
    expect(releaseWorkflow).toMatch(
      /Verify staged OCR architectures[\s\S]*Stage and verify updater packages/,
    );
    expect(releaseWorkflow).toContain("--resource-root src-tauri/resources/ocr");
    expect(releaseWorkflow).toContain("--binary-root src-tauri/binaries");
    expect(releaseWorkflow).toContain("Install Minisign verifier");
    expect(releaseWorkflow).toContain("should-promote-latest");
    expect(releaseWorkflow).toContain(
      "gh release list --json tagName,isDraft --limit 1000",
    );
    expect(releaseWorkflow).toContain(
      "if (releases.some((release) => !release.isDraft))",
    );
    expect(releaseWorkflow).toContain(
      "Could not determine the latest published release.",
    );
    expect(releaseWorkflow).toContain("make_latest=");
    expect(releaseWorkflow).toContain("-F draft=false");
    expect(releaseWorkflow).toContain('--raw-field "make_latest=$make_latest"');
    expect(releaseWorkflow).not.toContain('-F "make_latest=$make_latest"');
    expect(releaseWorkflow).toContain("gh release download");
    expect(releaseWorkflow).toContain("verify-uploaded");
    expect(releaseWorkflow).toMatch(
      /verify-uploaded[\s\S]*should-promote-latest[\s\S]*gh api --method PATCH/,
    );
    expect(releaseWorkflow).not.toContain("--draft=false --latest");
    expect(releaseWorkflow).toContain("gh api --method PATCH");
    expect(releaseWorkflow).toContain("contents: write");
    expect(diagnosticWorkflow).toContain("contents: read");
    expect(diagnosticWorkflow).not.toContain("TAURI_SIGNING_PRIVATE_KEY");
    expect(diagnosticWorkflow).not.toContain("gh release create");
  });

  it("reports Store release notes that still match the previous release", () => {
    const metadata = (notes: Record<string, string>) => ({
      Listings: Object.fromEntries(
        Object.entries(notes).map(([locale, ReleaseNotes]) => [
          locale,
          { BaseListing: { ReleaseNotes } },
        ]),
      ),
    });
    const previous = metadata({ "de-ch": "alt", "en-us": "old", "fr-fr": "ancien" });
    const current = metadata({ "de-ch": "neu", "en-us": "old", "fr-fr": " " });
    expect(localesNeedingReleaseNotes(current, previous)).toEqual(["en-us", "fr-fr"]);
    expect(localesNeedingReleaseNotes(metadata({ "de-ch": "neu" }), previous)).toEqual(
      [],
    );

    const checklist = renderReleaseNotesChecklist({
      locales: ["de-ch", "en-us", "fr-fr"],
      needing: ["en-us"],
      previousTag: "v2026.11.6",
    });
    expect(checklist).toContain("- [ ] Update `ReleaseNotes`");
    expect(checklist).toContain("<!-- Please tick all applicable checkboxes. -->");
    expect(checklist).toContain("unchanged since `v2026.11.6`: `en-us`");
  });

  it("adds the Store release notes checklist to the release pull request", async () => {
    const workflow = await readFile(
      path.join(repoRoot, ".github/workflows/release-preparation.yml"),
      "utf8",
    );
    expect(workflow).toContain("node scripts/check-store-release-notes.mjs");
    expect(workflow).toContain("body-path: ${{ runner.temp }}/release-pr-body.md");
    const branchCheck = workflow.indexOf("Check release branch does not already exist");
    const pullRequestAction = workflow.indexOf("peter-evans/create-pull-request@v8");
    expect(branchCheck).toBeGreaterThan(-1);
    expect(branchCheck).toBeLessThan(pullRequestAction);
    expect(workflow).toContain(
      'git ls-remote --exit-code --heads origin "refs/heads/release/$RELEASE_VERSION"',
    );
    expect(workflow).toContain('if [[ "$status" -ne 2 ]]; then');
  });

  it("uses dedicated PR templates and renders Store metadata workflow links", async () => {
    const genericTemplate = await readFile(
      path.join(repoRoot, ".github/pull_request_template.md"),
      "utf8",
    );
    const selectableGenericTemplate = await readFile(
      path.join(repoRoot, ".github/PULL_REQUEST_TEMPLATE/generic.md"),
      "utf8",
    );
    expect(selectableGenericTemplate).toBe(genericTemplate);
    expect(
      genericTemplate.match(/<!-- Please tick all applicable checkboxes\. -->/g),
    ).toHaveLength(2);
    expect(genericTemplate).toContain(
      "If this PR should close the linked issue, use a closing keyword such as `Closes`, `Fixes`, or `Resolves` before the issue reference.",
    );
    expect(genericTemplate).toContain(
      "See [CONTRIBUTING.md](https://github.com/jerney-nexus/epikrise/blob/main/CONTRIBUTING.md) and the [Epikrise wiki](https://github.com/jerney-nexus/epikrise/wiki) for contributor guidance and quality gates.",
    );
    expect(genericTemplate).toContain(
      "and the [Epikrise wiki](https://github.com/jerney-nexus/epikrise/wiki)",
    );

    const releaseTemplate = await readFile(
      path.join(repoRoot, ".github/PULL_REQUEST_TEMPLATE/release.md"),
      "utf8",
    );
    const releaseWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/release-preparation.yml"),
      "utf8",
    );
    expect(releaseTemplate).toContain("## Summary");
    expect(releaseTemplate).toContain("## Release review checklist");
    expect(releaseTemplate).toContain("## Validation");
    expect(releaseTemplate).toContain("## Safety and privacy");
    expect(
      releaseTemplate.match(/<!-- Please tick all applicable checkboxes\. -->/g),
    ).toHaveLength(2);
    expect(releaseTemplate).toContain("{{RELEASE_VERSION}}");
    expect(releaseTemplate).toContain("{{STORE_RELEASE_NOTES_CHECKLIST}}");
    const releaseChecklist = renderReleaseNotesChecklist({
      locales: ["de-ch", "en-us"],
      needing: ["en-us"],
      previousTag: "v2026.11.6",
    });
    const releaseBody = renderReleasePullRequestBody({
      template: releaseTemplate,
      version: "2026.11.12",
      storeReleaseNotesChecklist: releaseChecklist,
    });
    expect(releaseBody).toContain("Automated CalVer version bump to `2026.11.12`");
    expect(releaseBody).toContain("## Release review checklist");
    expect(releaseBody).toContain("## Store listing release notes");
    expect(releaseBody).toContain("unchanged since `v2026.11.6`: `en-us`");
    expect(releaseBody).toContain(releaseChecklist);
    expect(releaseBody).toContain("## Safety and privacy");
    expect(
      releaseBody.match(/<!-- Please tick all applicable checkboxes\. -->/g),
    ).toHaveLength(3);
    expect(releaseBody).toContain("## Validation");
    expect(releaseBody).toContain("## AI assistance");
    expect(() =>
      renderReleasePullRequestBody({
        template: releaseTemplate,
        version: "not-a-version",
        storeReleaseNotesChecklist: "## Store listing release notes",
      }),
    ).toThrow("Release PR version must use YYYY.M.MICRO format.");
    expect(() =>
      renderReleasePullRequestBody({
        template: "no placeholders",
        version: "2026.11.12",
        storeReleaseNotesChecklist: "## Store listing release notes",
      }),
    ).toThrow(
      "Release PR template must contain one version and one release-notes placeholder.",
    );
    expect(releaseWorkflow).toContain("scripts/render-release-pr-body.mjs");
    expect(releaseWorkflow).toContain("node scripts/check-store-release-notes.mjs");
    expect(releaseWorkflow).toContain("$RUNNER_TEMP/store-release-notes-checklist.md");
    expect(releaseWorkflow).toContain(
      "body-path: ${{ runner.temp }}/release-pr-body.md",
    );

    const storeMetadataTemplate = await readFile(
      path.join(repoRoot, ".github/PULL_REQUEST_TEMPLATE/store-metadata.md"),
      "utf8",
    );
    expect(storeMetadataTemplate).toContain("## Summary");
    expect(storeMetadataTemplate).toContain("## Review checklist");
    expect(storeMetadataTemplate).toContain("## Validation");
    expect(storeMetadataTemplate).toContain("## Safety and privacy");
    expect(
      storeMetadataTemplate.match(/<!-- Please tick all applicable checkboxes\. -->/g),
    ).toHaveLength(2);
    expect(storeMetadataTemplate.match(/\{\{RUN_ID\}\}/g)).toHaveLength(2);
    const renderedStoreMetadataBody = renderStoreMetadataPullRequestBody({
      template: storeMetadataTemplate,
      runId: "123456789",
    });
    expect(renderedStoreMetadataBody).not.toContain("{{RUN_ID}}");
    expect(renderedStoreMetadataBody).toContain(
      "workflow run 123456789](https://github.com/jerney-nexus/epikrise/actions/runs/123456789)",
    );
    expect(renderedStoreMetadataBody.match(/runs\/123456789/g)).toHaveLength(1);
    expect(renderedStoreMetadataBody).toContain(
      "including unreleased Store release notes",
    );
    expect(renderedStoreMetadataBody).toContain("## Review checklist");
    expect(renderedStoreMetadataBody).toContain("## Safety and privacy");
    expect(
      renderedStoreMetadataBody.match(
        /<!-- Please tick all applicable checkboxes\. -->/g,
      ),
    ).toHaveLength(2);
    expect(renderedStoreMetadataBody).toContain(
      "and the [Epikrise wiki](https://github.com/jerney-nexus/epikrise/wiki/Releasing)",
    );
    expect(() =>
      renderStoreMetadataPullRequestBody({
        template: storeMetadataTemplate,
        runId: "not-a-run-id",
      }),
    ).toThrow("Store metadata workflow run ID must be numeric.");
    expect(() =>
      renderStoreMetadataPullRequestBody({
        template: "no placeholders",
        runId: "123456789",
      }),
    ).toThrow(
      "Store metadata PR template must contain exactly two RUN_ID placeholders.",
    );

    const storeMetadataWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/store-metadata.yml"),
      "utf8",
    );
    const pullRequestJob = storeMetadataWorkflow.slice(
      storeMetadataWorkflow.indexOf("  open-pull-request:"),
    );
    expect(pullRequestJob).toContain("STORE_METADATA_RUN_ID: ${{ github.run_id }}");
    expect(pullRequestJob).toContain("scripts/render-store-metadata-pr-body.mjs");
    expect(pullRequestJob).toContain(
      "body-path: ${{ runner.temp }}/store-metadata-pr-body.md",
    );
    expect(pullRequestJob).not.toContain("body: |");
  });

  it("syncs Store metadata, commits it, and refreshes the base metadata pull request", async () => {
    const workflow = await readFile(
      path.join(repoRoot, ".github/workflows/store-metadata.yml"),
      "utf8",
    );

    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("release_tag:");
    expect(workflow).toContain("refresh_base_metadata:");
    expect(workflow).not.toContain("workflow_call");
    expect(workflow).toContain("needs.resolve-release-commit.outputs.sha");
    expect(workflow).toContain("gh run download");
    expect(workflow).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(workflow).toContain("--name epikrise-store-release-context");
    expect(workflow).toContain(
      "package_version: ${{ steps.resolve.outputs.package_version }}",
    );
    expect(workflow).toContain(
      "node tooling/scripts/store-release-context.mjs read release-context/release.json",
    );
    expect(workflow).toContain("mkdir -p release-context");
    expect(workflow).toContain(
      'resolve-manual "$GITHUB_REF" "$GITHUB_REF_NAME" "$GITHUB_SHA" "$RELEASE_TAG" "$GITHUB_REPOSITORY" release-context/release.json',
    );
    expect(workflow).toContain("ref: ${{ github.workflow_sha }}");
    expect(workflow).toContain(
      "node tooling/scripts/update-store-metadata.mjs submission.json store-assets/base-metadata.json",
    );
    expect(workflow).toContain("node tooling/scripts/wait-store-submission.mjs");
    expect(workflow).toContain("node tooling/scripts/compare-store-base-metadata.mjs");
    expect(workflow).not.toContain("inputs.commit");
    expect(workflow).toContain("- Store submission packages");
    expect(workflow).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(workflow).toContain("group: store-partner-center-submission");
    expect(workflow).toContain("environment:\n      name: store-partner-center\n");
    expect(workflow).not.toContain("store-partner-center-metadata");
    expect(workflow).toContain(
      "node tooling/scripts/check-store-submission-state.mjs submission.json",
    );
    expect(workflow).toContain(
      "node tooling/scripts/check-store-package-identity.mjs submission.json",
    );
    expect(workflow).toContain(
      "node tooling/scripts/check-store-package-identity.mjs submission-updated-readback.json",
    );
    expect(workflow).toContain("node tooling/scripts/verify-store-metadata-draft.mjs");
    expect(workflow).toContain("updateMetadata $env:STORE_PRODUCT_ID - 2>&1");
    const snapshotListingsVerification =
      "node tooling/scripts/verify-store-listings.mjs submission-updated-readback.json submission-updated.json submission.json";
    expect(workflow).toContain(snapshotListingsVerification);
    expect(workflow.indexOf(snapshotListingsVerification)).toBeLessThan(
      workflow.indexOf(
        "$draftId = node tooling/scripts/verify-store-metadata-draft.mjs verify-new",
      ),
    );
    expect(workflow).toContain(
      "node tooling/scripts/verify-store-listings.mjs listings-readback.json submission-updated.json submission.json",
    );
    expect(workflow).toContain(
      "msstore submission get $env:STORE_PRODUCT_ID -m listings",
    );
    expect(workflow).not.toContain("msstore publish");
    expect(workflow).not.toContain("env.SUBMISSION_STATUS == 'PendingCommit'");
    expect(workflow).toContain("epikrise-store-metadata-approval");
    expect(workflow).toContain("Human screenshot review required before publication");
    expect(workflow).toContain("Approve the **Publish Store metadata draft**");
    expect(workflow).toContain(
      "verify-reviewed store-metadata-approval/pending-submission.json",
    );
    expect(workflow).toContain("name: Publish Store metadata draft");
    expect(workflow).toContain("needs.sync-metadata.outputs.submission_id");
    expect(workflow).toContain("id: commit");
    expect(workflow).toContain(
      '"published=true" | Out-File -FilePath $env:GITHUB_OUTPUT',
    );
    expect(workflow).toContain("id: drift");
    expect(workflow).toContain(
      "if: env.DRY_RUN != 'true' && steps.published_submission.outputs.status == 'Published' && steps.merge_metadata.outputs.changed != 'true'",
    );
    expect(workflow).toContain("compare-store-base-metadata.mjs submission.json");
    expect(workflow).toContain('"stale=true" | Out-File -FilePath $env:GITHUB_OUTPUT');

    const publishJob = workflow.slice(
      workflow.indexOf("  publish-metadata:"),
      workflow.indexOf("  get-base-metadata:"),
    );
    expect(publishJob).toContain("environment:\n      name: store-partner-center\n");
    expect(publishJob).toContain("actions/download-artifact@v8");
    expect(publishJob).toContain(
      "verify-reviewed store-metadata-approval/pending-submission.json",
    );
    expect(publishJob).toContain("submission-final-check.json");

    const exportJob = workflow.slice(
      workflow.indexOf("  get-base-metadata:"),
      workflow.indexOf("  open-pull-request:"),
    );
    expect(exportJob).toContain("- sync-metadata");
    expect(exportJob).toContain("- publish-metadata");
    expect(exportJob).toContain("needs.publish-metadata.outputs.published == 'true'");
    expect(exportJob).toContain(
      "needs.sync-metadata.outputs.base_metadata_stale == 'true'",
    );
    expect(exportJob).toContain("environment:\n      name: store-partner-center\n");
    expect(exportJob).toContain("redact-store-submission.mjs submission-raw.json");
    expect(exportJob).toContain("$status -ne 'Published'");
    expect(exportJob).toContain("inputs.refresh_base_metadata && !inputs.dry_run");

    const pullRequestJob = workflow.slice(workflow.indexOf("  open-pull-request:"));
    expect(pullRequestJob).toContain("needs: get-base-metadata");
    expect(pullRequestJob).toContain(
      "if: ${{ !cancelled() && needs.get-base-metadata.result == 'success' }}",
    );
    expect(pullRequestJob).not.toContain("environment:");
    expect(pullRequestJob).not.toContain("AZURE_AD");
    expect(pullRequestJob).toContain("peter-evans/create-pull-request@v8");
    expect(pullRequestJob).toContain("add-paths: store-assets/base-metadata.json");
    expect(pullRequestJob).toContain("fileuploadurl");
  });

  it("builds and attaches Store packages after successful tagged updater releases", async () => {
    const workflow = await readFile(
      path.join(repoRoot, ".github/workflows/store-submission.yml"),
      "utf8",
    );

    expect(workflow).toContain("workflow_run:");
    expect(workflow).not.toContain("updateMetadata");
    expect(workflow).toContain("name: epikrise-store-release-context");
    expect(workflow).toContain("ref: ${{ github.workflow_sha }}");
    expect(workflow).toContain("path: tooling");
    expect(workflow).toContain("node tooling/scripts/store-release-context.mjs create");
    expect(workflow).not.toContain("update-store-metadata");
    expect(workflow).toContain("msstore submission publish");
    expect(workflow).toContain("node scripts/wait-store-submission.mjs");
    expect(workflow).not.toContain("msstore submission poll");
    expect(workflow).toContain("- Signed updater release");
    expect(workflow).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(workflow).toContain(
      "startsWith(github.event.workflow_run.head_branch, 'v')",
    );
    expect(workflow).toContain("windows-latest");
    expect(workflow).toContain("environment:\n      name: store-partner-center");
    const storeMsixWorkflow = await readFile(
      path.join(repoRoot, ".github/workflows/store-msix.yml"),
      "utf8",
    );
    expect(storeMsixWorkflow).toContain("windows-2025");
    expect(storeMsixWorkflow).toContain("windows-11-vs2026-arm");
    expect(storeMsixWorkflow).toContain("x86_64-pc-windows-msvc");
    expect(storeMsixWorkflow).toContain("aarch64-pc-windows-msvc");
    expect(workflow).not.toContain("x86_64-unknown-linux-gnu");
    expect(workflow).not.toContain("aarch64-unknown-linux-gnu");
    expect(workflow).not.toContain("desktop-builds.yml");
    expect(storeMsixWorkflow).toContain("--package-family store-msix");
    expect(workflow).toContain("stage-store-release");
    expect(workflow).not.toContain("gh release upload");
    expect(workflow).toContain("gh release download");
    expect(workflow).toContain("verify-store-release");
    expect(workflow).toContain('cmp "${bundles[0]}" "$downloaded/$bundle_name"');
    expect(workflow).toContain("release.body.includes(marker)");

    const publishJob = workflow.slice(workflow.indexOf("  publish:"));
    expect(publishJob).toContain("uses: pnpm/setup@v3");
    expect(publishJob).toContain("cache: pnpm");
    expect(publishJob.indexOf("run: pnpm install --frozen-lockfile")).toBeLessThan(
      publishJob.indexOf(
        "- name: Validate release and stage downloadable Store packages",
      ),
    );
  });

  it("stages all platform packages and builds a signed static updater manifest", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-signed-release-"));
    const artifactsRoot = path.join(directory, "artifacts");
    const pubDate = "2026-10-03T12:00:00.000Z";

    try {
      for (const target of releaseTargets) {
        const isWindows = target.includes("windows-msvc");
        const bundleRoot = path.join(
          directory,
          "bundles",
          target,
          isWindows ? "offline" : "bundle",
        );
        await mkdir(bundleRoot, { recursive: true });
        const bootstrapperRoot = path.join(
          directory,
          "bundles",
          target,
          "bootstrapper",
        );
        if (isWindows) await mkdir(bootstrapperRoot, { recursive: true });
        const sourceSuffixes = isWindows
          ? [".exe", ".exe.sig"]
          : targetSuffixes[target];
        for (const suffix of sourceSuffixes) {
          const fileName = `epikrise${suffix}`;
          const content = suffix.endsWith(".sig")
            ? `signature-${target}`
            : isWindows
              ? createBinaryHeader(target)
              : `bundle-${target}`;
          if (target.endsWith("-unknown-linux-gnu")) {
            await writeLinuxBundleFile(bundleRoot, fileName, content);
          } else {
            await writeFile(path.join(bundleRoot, fileName), content);
          }
          if (isWindows) {
            await writeFile(
              path.join(bootstrapperRoot, `epikrise${suffix}`),
              suffix.endsWith(".sig")
                ? `bootstrapper-signature-${target}`
                : createBinaryHeader(target),
            );
          }
        }
        if (target.endsWith("-unknown-linux-gnu")) {
          const toolsDirectory = path.join(bundleRoot, "appimage", "tools");
          await mkdir(toolsDirectory, { recursive: true });
          await Promise.all([
            writeFile(
              path.join(toolsDirectory, "linuxdeploy-ARCH.AppImage"),
              "linuxdeploy helper",
            ),
            writeFile(
              path.join(toolsDirectory, "linuxdeploy-plugin-appimage-ARCH.AppImage"),
              "linuxdeploy plugin helper",
            ),
          ]);
        }
        if (isWindows) {
          await writeWebViewModeRecord(bundleRoot, "offlineInstaller", "epikrise.exe");
          await writeWebViewModeRecord(
            bootstrapperRoot,
            "embedBootstrapper",
            "epikrise.exe",
          );
        }
        const { resourceRoot, binaryRoot } = await createOcrFixture(directory, target);
        await stageReleaseArtifacts({
          target,
          bundleRoot,
          ...(isWindows ? { bootstrapperRoot } : {}),
          stageRoot: path.join(artifactsRoot, `release-${target}`),
          commit: releaseCommit,
          version: "2026.9.4",
          resourceRoot,
          binaryRoot,
          nativeBuild: nativeBuildEvidence(target, "signed-release"),
          sourceArchiveSha256: "b".repeat(64),
          cacheKey: `synthetic-${target}-cache`,
          cacheRestored: false,
        });
      }

      const verifiedSignatures: string[] = [];
      const manifest = await createLatestManifest({
        tag: "v2026.9.4",
        packageVersion: "2026.9.4",
        repository: "owner/repo",
        artifactsRoot,
        commit: releaseCommit,
        pubDate,
        signatureVerifier: async (_bundlePath, signature, publicKey) => {
          verifiedSignatures.push(signature);
          expect(publicKey).toContain("minisign public key");
        },
      });

      expect(manifest.version).toBe("2026.9.4");
      expect(manifest.pub_date).toBe(pubDate);
      expect(manifest.platforms).toMatchObject({
        "linux-x86_64": {
          signature: "signature-x86_64-unknown-linux-gnu",
          url: expect.stringContaining("v2026.9.4/"),
        },
        "linux-aarch64": {
          signature: "signature-aarch64-unknown-linux-gnu",
        },
        "darwin-x86_64": {
          signature: "signature-x86_64-apple-darwin",
        },
        "darwin-aarch64": {
          signature: "signature-aarch64-apple-darwin",
        },
        "windows-x86_64-nsis": {
          signature: "signature-x86_64-pc-windows-msvc",
          url: expect.stringContaining("windows-x86_64-nsis-offline.exe"),
        },
        "windows-aarch64-nsis": {
          signature: "signature-aarch64-pc-windows-msvc",
          url: expect.stringContaining("windows-aarch64-nsis-offline.exe"),
        },
      });
      expect(Object.keys(manifest.platforms)).toHaveLength(6);
      expect(verifiedSignatures).toHaveLength(6);
      const linuxIntegrityPath = path.join(
        artifactsRoot,
        `release-${releaseTargets[0]}`,
        `${releaseTargets[0]}-manifest.json`,
      );
      const linuxIntegrityContents = await readFile(linuxIntegrityPath, "utf8");
      const linuxIntegrity = JSON.parse(linuxIntegrityContents);
      expect(linuxIntegrity).toMatchObject({
        schema_version: 4,
        target: releaseTargets[0],
        architecture: "x86_64",
        architecture_verified: true,
        native_build: {
          runner_os: "Linux",
          runner_arch: "X64",
          rust_host: releaseTargets[0],
          target: releaseTargets[0],
          build_mode: "signed-release",
        },
        source: {
          commit: releaseCommit,
          archive_sha256: "b".repeat(64),
        },
        cache: {
          key: `synthetic-${releaseTargets[0]}-cache`,
          restored: false,
        },
        tool_versions: {
          rustc: expect.any(String),
          cargo: expect.any(String),
          node: expect.any(String),
          pnpm: expect.any(String),
          tauri_cli: expect.any(String),
        },
        commit: releaseCommit,
        version: "2026.9.4",
      });
      expect(linuxIntegrity.assets).toHaveLength(
        targetSuffixes[releaseTargets[0]].length,
      );
      expect(linuxIntegrity.resources).toHaveLength(7);
      await writeFile(
        linuxIntegrityPath,
        JSON.stringify({
          ...linuxIntegrity,
          cache: { ...linuxIntegrity.cache, restored: "false" },
        }),
      );
      await expect(
        createLatestManifest({
          tag: "v2026.9.4",
          packageVersion: "2026.9.4",
          repository: "owner/repo",
          artifactsRoot,
          commit: releaseCommit,
          pubDate,
          signatureVerifier: async () => {},
        }),
      ).rejects.toThrow("Cache evidence is invalid");
      await writeFile(linuxIntegrityPath, linuxIntegrityContents);
      await writeFile(
        linuxIntegrityPath,
        JSON.stringify({
          ...linuxIntegrity,
          native_build: {
            ...linuxIntegrity.native_build,
            runner_arch: "ARM64",
          },
        }),
      );
      await expect(
        createLatestManifest({
          tag: "v2026.9.4",
          packageVersion: "2026.9.4",
          repository: "owner/repo",
          artifactsRoot,
          commit: releaseCommit,
          pubDate,
          signatureVerifier: async () => {},
        }),
      ).rejects.toThrow("Actions runner architecture ARM64 does not match target");
      await writeFile(linuxIntegrityPath, linuxIntegrityContents);

      const windowsTarget = releaseTargets[4];
      const windowsIntegrityPath = path.join(
        artifactsRoot,
        `release-${windowsTarget}`,
        `${windowsTarget}-manifest.json`,
      );
      const windowsIntegrityContents = await readFile(windowsIntegrityPath, "utf8");
      const windowsIntegrity = JSON.parse(windowsIntegrityContents);
      expect(windowsIntegrity).toMatchObject({
        package_family: "nsis",
        webview_modes: {
          updater: "offlineInstaller",
          alternate: "embedBootstrapper",
        },
      });
      expect(
        windowsIntegrity.assets.map((asset: { path: string }) => asset.path).sort(),
      ).toEqual([
        "windows-x86_64-nsis-bootstrapper.exe",
        "windows-x86_64-nsis-bootstrapper.exe.sig",
        "windows-x86_64-nsis-offline.exe",
        "windows-x86_64-nsis-offline.exe.sig",
      ]);
      await writeFile(
        windowsIntegrityPath,
        JSON.stringify({ ...windowsIntegrity, package_family: "msi" }),
      );
      await expect(
        createLatestManifest({
          tag: "v2026.9.4",
          packageVersion: "2026.9.4",
          repository: "owner/repo",
          artifactsRoot,
          commit: releaseCommit,
          pubDate,
          signatureVerifier: async () => {},
        }),
      ).rejects.toThrow("Installer family does not match");
      await writeFile(
        windowsIntegrityPath,
        JSON.stringify({
          ...windowsIntegrity,
          webview_modes: {
            ...windowsIntegrity.webview_modes,
            updater: "embedBootstrapper",
          },
        }),
      );
      await expect(
        createLatestManifest({
          tag: "v2026.9.4",
          packageVersion: "2026.9.4",
          repository: "owner/repo",
          artifactsRoot,
          commit: releaseCommit,
          pubDate,
          signatureVerifier: async () => {},
        }),
      ).rejects.toThrow("WebView2 installer modes do not match");
      await writeFile(
        windowsIntegrityPath,
        JSON.stringify({
          ...windowsIntegrity,
          webview_modes: {
            ...windowsIntegrity.webview_modes,
            alternate: "offlineInstaller",
          },
        }),
      );
      await expect(
        createLatestManifest({
          tag: "v2026.9.4",
          packageVersion: "2026.9.4",
          repository: "owner/repo",
          artifactsRoot,
          commit: releaseCommit,
          pubDate,
          signatureVerifier: async () => {},
        }),
      ).rejects.toThrow("WebView2 installer modes do not match");
      await writeFile(windowsIntegrityPath, windowsIntegrityContents);

      const latestPath = path.join(directory, "latest.json");
      const uploadedRoot = path.join(directory, "uploaded");
      await writeFile(latestPath, JSON.stringify(manifest));
      await mkdir(uploadedRoot, { recursive: true });
      for (const target of releaseTargets) {
        const targetDirectory = path.join(artifactsRoot, `release-${target}`);
        for (const name of await readdir(targetDirectory)) {
          await cp(path.join(targetDirectory, name), path.join(uploadedRoot, name));
        }
      }
      await cp(latestPath, path.join(uploadedRoot, "latest.json"));
      const storeAssetNames = [
        "Epikrise_2026.9.4_x64.msix",
        "Epikrise_2026.9.4_x64.msix.manifest.json",
        "Epikrise_2026.9.4_arm64.msix",
        "Epikrise_2026.9.4_arm64.msix.manifest.json",
        "Epikrise_2026.9.4_bundle.msixbundle",
        "Epikrise_2026.9.4_bundle.msixbundle.sha256",
      ];
      const storeDirectory = path.join(artifactsRoot, "release-store-msix");
      await mkdir(storeDirectory, { recursive: true });
      for (const name of storeAssetNames) {
        await writeFile(path.join(storeDirectory, name), `store-${name}`);
        await cp(path.join(storeDirectory, name), path.join(uploadedRoot, name));
      }
      const uploadedNames = await readdir(uploadedRoot);
      const releaseAssets = await Promise.all(
        uploadedNames
          .filter((name) => name !== "latest.json")
          .map(async (name) => ({
            name,
            size: (await lstat(path.join(uploadedRoot, name))).size,
          })),
      );
      releaseAssets.push({
        name: "latest.json",
        size: (await lstat(path.join(uploadedRoot, "latest.json"))).size,
      });
      const releaseAssetEvidence = await createReleaseAssetEvidence({
        artifactsRoot,
        latestPath,
      });
      await expect(
        verifyUploadedReleaseAssets({
          uploadedRoot,
          releaseAssets,
        }),
      ).rejects.toThrow("Staged asset paths are required without persisted evidence.");
      await expect(
        verifyUploadedReleaseAssets({
          artifactsRoot,
          latestPath,
          uploadedRoot,
          releaseAssets,
        }),
      ).resolves.toBeUndefined();
      await expect(
        verifyUploadedReleaseAssets({
          uploadedRoot,
          releaseAssets,
          expectedAssets: releaseAssetEvidence,
        }),
      ).resolves.toBeUndefined();

      const uploadedBundleName = uploadedNames.find((name) =>
        name.endsWith(".AppImage"),
      );
      expect(uploadedBundleName).toBeDefined();
      const uploadedBundle = path.join(uploadedRoot, uploadedBundleName!);
      const uploadedContents = await readFile(uploadedBundle, "utf8");
      const tamperedContents = Buffer.from(uploadedContents);
      tamperedContents[0] = tamperedContents[0]! ^ 1;
      await writeFile(uploadedBundle, tamperedContents);
      expect((await lstat(uploadedBundle)).size).toBe(
        Buffer.byteLength(uploadedContents),
      );
      await expect(
        verifyUploadedReleaseAssets({
          uploadedRoot,
          releaseAssets,
          expectedAssets: releaseAssetEvidence,
        }),
      ).rejects.toThrow("does not match staged bytes");
      await writeFile(uploadedBundle, uploadedContents);

      expect(Object.keys(releaseAssetEvidence)).toEqual(
        expect.arrayContaining(storeAssetNames),
      );
      const storeBundleName = "Epikrise_2026.9.4_bundle.msixbundle";
      const uploadedStoreBundle = path.join(uploadedRoot, storeBundleName);
      const storeBundleContents = await readFile(uploadedStoreBundle);
      const tamperedStoreBundle = Buffer.from(storeBundleContents);
      tamperedStoreBundle[0] = tamperedStoreBundle[0]! ^ 1;
      await writeFile(uploadedStoreBundle, tamperedStoreBundle);
      await expect(
        verifyUploadedReleaseAssets({
          uploadedRoot,
          releaseAssets,
          expectedAssets: releaseAssetEvidence,
        }),
      ).rejects.toThrow("does not match staged bytes");
      await rm(uploadedStoreBundle);
      await expect(
        verifyUploadedReleaseAssets({
          uploadedRoot,
          releaseAssets: releaseAssets.filter(
            (asset) => asset.name !== storeBundleName,
          ),
          expectedAssets: releaseAssetEvidence,
        }),
      ).rejects.toThrow("names do not match staged assets");
      await writeFile(uploadedStoreBundle, storeBundleContents);
      await expect(
        verifyUploadedReleaseAssets({
          artifactsRoot,
          latestPath,
          uploadedRoot,
          releaseAssets: [...releaseAssets, { name: "unexpected.bin", size: 1 }],
        }),
      ).rejects.toThrow("names do not match staged assets");

      const linuxArtifacts = path.join(artifactsRoot, `release-${releaseTargets[0]}`);
      const appImage = (await readdir(linuxArtifacts)).find((name) =>
        name.endsWith(".AppImage"),
      );
      expect(appImage).toBeDefined();
      const appImagePath = path.join(linuxArtifacts, appImage!);
      await writeFile(appImagePath, "tampered updater payload");
      await expect(
        createLatestManifest({
          tag: "v2026.9.4",
          packageVersion: "2026.9.4",
          repository: "owner/repo",
          artifactsRoot,
          commit: releaseCommit,
          pubDate,
          signatureVerifier: async () => {},
        }),
      ).rejects.toThrow("Release asset integrity check failed");
      await writeFile(appImagePath, `bundle-${releaseTargets[0]}`);

      await expect(
        createLatestManifest({
          tag: "v2026.9.4",
          packageVersion: "2026.9.4",
          repository: "owner/repo",
          artifactsRoot,
          commit: releaseCommit,
          pubDate,
          signatureVerifier: async () => {
            throw new Error("Invalid updater signature");
          },
        }),
      ).rejects.toThrow("Invalid updater signature");

      const unexpectedAsset = path.join(linuxArtifacts, "unexpected.txt");
      await writeFile(unexpectedAsset, "unlisted");
      await expect(
        createLatestManifest({
          tag: "v2026.9.4",
          packageVersion: "2026.9.4",
          repository: "owner/repo",
          artifactsRoot,
          commit: releaseCommit,
          pubDate,
          signatureVerifier: async () => {},
        }),
      ).rejects.toThrow("Integrity manifest asset set does not match");
      await rm(unexpectedAsset);

      const debPackage = (await readdir(linuxArtifacts)).find((name) =>
        name.endsWith(".deb"),
      );
      expect(debPackage).toBeDefined();
      await rm(path.join(linuxArtifacts, debPackage!));
      await expect(
        createLatestManifest({
          tag: "v2026.9.4",
          packageVersion: "2026.9.4",
          repository: "owner/repo",
          artifactsRoot,
          commit: releaseCommit,
          pubDate,
          signatureVerifier: async () => {},
        }),
      ).rejects.toThrow("Expected exactly one .deb asset");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a target missing its updater signature", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-missing-signature-"));
    const bundleRoot = path.join(directory, "bundle");
    try {
      await mkdir(bundleRoot, { recursive: true });
      for (const suffix of targetSuffixes[releaseTargets[0]].filter(
        (value) => !value.endsWith(".sig"),
      )) {
        await writeLinuxBundleFile(bundleRoot, `epikrise${suffix}`, "bundle");
      }
      await expect(
        stageReleaseArtifacts({
          target: releaseTargets[0],
          bundleRoot,
          stageRoot: path.join(directory, "staged"),
          commit: releaseCommit,
          version: "2026.9.4",
          resourceRoot: path.join(directory, "resources", "ocr"),
          binaryRoot: path.join(directory, "binaries"),
          nativeBuild: nativeBuildEvidence(releaseTargets[0], "signed-release"),
          sourceArchiveSha256: "b".repeat(64),
          cacheKey: `synthetic-${releaseTargets[0]}-cache`,
          cacheRestored: false,
        }),
      ).rejects.toThrow(".AppImage.sig");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects duplicate final AppImages while ignoring nested helper images", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-duplicate-release-appimage-"),
    );
    const bundleRoot = path.join(directory, "bundle");
    const target = releaseTargets[0];

    try {
      await writeLinuxBundleFile(bundleRoot, "epikrise.deb", "deb");
      await writeLinuxBundleFile(bundleRoot, "epikrise.rpm", "rpm");
      await writeLinuxBundleFile(bundleRoot, "epikrise.AppImage", "AppImage");
      await writeLinuxBundleFile(bundleRoot, "epikrise.AppImage.sig", "signature");
      await writeLinuxBundleFile(
        bundleRoot,
        "epikrise-duplicate.AppImage",
        "duplicate",
      );
      const toolsDirectory = path.join(bundleRoot, "appimage", "tools");
      await mkdir(toolsDirectory, { recursive: true });
      await Promise.all([
        writeFile(
          path.join(toolsDirectory, "linuxdeploy-x86_64.AppImage"),
          "linuxdeploy helper",
        ),
        writeFile(
          path.join(toolsDirectory, "linuxdeploy-plugin-appimage-x86_64.AppImage"),
          "linuxdeploy plugin helper",
        ),
      ]);

      await expect(
        stageReleaseArtifacts({
          target,
          bundleRoot,
          stageRoot: path.join(directory, "staged"),
          commit: releaseCommit,
          version: "2026.9.4",
          resourceRoot: path.join(directory, "resources", "ocr"),
          binaryRoot: path.join(directory, "binaries"),
          nativeBuild: nativeBuildEvidence(target, "signed-release"),
          sourceArchiveSha256: "b".repeat(64),
          cacheKey: `synthetic-${target}-cache`,
          cacheRestored: false,
        }),
      ).rejects.toThrow(
        `Expected exactly one .AppImage artifact for ${target}, found 2.`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not judge NSIS launcher architecture during staging", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-launcher-"));
    const offlineRoot = path.join(directory, "offline");
    const bootstrapperRoot = path.join(directory, "bootstrapper");
    const target = "aarch64-pc-windows-msvc";
    try {
      await mkdir(offlineRoot, { recursive: true });
      await mkdir(bootstrapperRoot, { recursive: true });
      // Tauri NSIS launchers are x86 stubs even for ARM64 payloads.
      await writeFile(
        path.join(offlineRoot, "offline.exe"),
        createBinaryHeader("x86_64-pc-windows-msvc"),
      );
      await writeFile(path.join(offlineRoot, "offline.exe.sig"), "offline-signature");
      await writeFile(
        path.join(bootstrapperRoot, "bootstrapper.exe"),
        createBinaryHeader("x86_64-pc-windows-msvc"),
      );
      await writeFile(
        path.join(bootstrapperRoot, "bootstrapper.exe.sig"),
        "bootstrapper-signature",
      );
      await writeWebViewModeRecord(offlineRoot, "offlineInstaller", "offline.exe");
      await writeWebViewModeRecord(
        bootstrapperRoot,
        "embedBootstrapper",
        "bootstrapper.exe",
      );
      const { resourceRoot, binaryRoot } = await createOcrFixture(directory, target);
      const assetNames = await stageReleaseArtifacts({
        target,
        bundleRoot: offlineRoot,
        bootstrapperRoot,
        stageRoot: path.join(directory, "staged"),
        commit: releaseCommit,
        version: "2026.9.4",
        resourceRoot,
        binaryRoot,
        nativeBuild: nativeBuildEvidence(target, "signed-release"),
        sourceArchiveSha256: "b".repeat(64),
        cacheKey: `synthetic-${target}-cache`,
        cacheRestored: false,
      });
      expect(assetNames).toEqual(
        expect.arrayContaining([
          "windows-aarch64-nsis-offline.exe",
          "windows-aarch64-nsis-bootstrapper.exe",
        ]),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects an NSIS app payload built for the wrong architecture", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-payload-arch-"));
    try {
      const payload = path.join(directory, "epikrise.exe");
      await writeFile(payload, createBinaryHeader("x86_64-pc-windows-msvc"));
      await expect(
        verifyBinaryArchitecture("aarch64-pc-windows-msvc", payload),
      ).rejects.toThrow("expects PE arm64; found PE x86_64");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects Windows WebView2 mode records that do not match the staged installer", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-windows-mode-record-"),
    );
    const offlineRoot = path.join(directory, "offline");
    const bootstrapperRoot = path.join(directory, "bootstrapper");
    const target = "x86_64-pc-windows-msvc";
    const offlineRecordPath = path.join(offlineRoot, "webview-mode.json");
    const offlineExePath = path.join(offlineRoot, "epikrise.exe");
    const stageOptions = {
      target,
      bundleRoot: offlineRoot,
      bootstrapperRoot,
      stageRoot: path.join(directory, "staged"),
      commit: releaseCommit,
      version: "2026.9.4",
      resourceRoot: path.join(directory, "resources", "ocr"),
      binaryRoot: path.join(directory, "binaries"),
      nativeBuild: nativeBuildEvidence(target, "signed-release"),
      sourceArchiveSha256: "b".repeat(64),
      cacheKey: `synthetic-${target}-cache`,
      cacheRestored: false,
    };

    try {
      await mkdir(offlineRoot, { recursive: true });
      await mkdir(bootstrapperRoot, { recursive: true });
      await writeFile(offlineExePath, createBinaryHeader(target));
      await writeFile(path.join(offlineRoot, "epikrise.exe.sig"), "offline-signature");
      await writeFile(
        path.join(bootstrapperRoot, "epikrise.exe"),
        createBinaryHeader(target),
      );
      await writeFile(
        path.join(bootstrapperRoot, "epikrise.exe.sig"),
        "bootstrapper-signature",
      );
      await writeWebViewModeRecord(
        bootstrapperRoot,
        "embedBootstrapper",
        "epikrise.exe",
      );

      await writeWebViewModeRecord(offlineRoot, "embedBootstrapper", "epikrise.exe");
      await expect(stageReleaseArtifacts(stageOptions)).rejects.toThrow(
        "WebView2 mode record for epikrise.exe does not match offlineInstaller",
      );

      await writeWebViewModeRecord(offlineRoot, "offlineInstaller", "epikrise.exe");
      await writeFile(
        offlineExePath,
        Buffer.concat([createBinaryHeader(target), Buffer.from("replaced")]),
      );
      await expect(stageReleaseArtifacts(stageOptions)).rejects.toThrow(
        "WebView2 mode record hash does not match epikrise.exe",
      );

      await writeFile(offlineExePath, createBinaryHeader(target));
      await writeWebViewModeRecord(offlineRoot, "offlineInstaller", "epikrise.exe");
      await rm(offlineRecordPath);
      await expect(stageReleaseArtifacts(stageOptions)).rejects.toThrow(
        "Missing WebView2 mode record beside epikrise.exe",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects missing or colliding Windows WebView2 package variants", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-variants-"));
    const offlineRoot = path.join(directory, "offline");
    const bootstrapperRoot = path.join(directory, "bootstrapper");
    const target = "x86_64-pc-windows-msvc";
    const stageRoot = path.join(directory, "staged");
    const commonOptions = {
      target,
      bundleRoot: offlineRoot,
      bootstrapperRoot,
      stageRoot,
      commit: releaseCommit,
      version: "2026.9.4",
      resourceRoot: path.join(directory, "resources", "ocr"),
      binaryRoot: path.join(directory, "binaries"),
      nativeBuild: nativeBuildEvidence(target, "signed-release"),
      sourceArchiveSha256: "b".repeat(64),
      cacheKey: `synthetic-${target}-cache`,
      cacheRestored: false,
    };

    try {
      await mkdir(offlineRoot, { recursive: true });
      await mkdir(bootstrapperRoot, { recursive: true });
      await writeFile(path.join(offlineRoot, "offline.exe"), "offline");
      await writeFile(path.join(offlineRoot, "offline.exe.sig"), "offline-signature");
      await writeFile(path.join(bootstrapperRoot, "bootstrapper.exe"), "bootstrapper");
      await expect(stageReleaseArtifacts(commonOptions)).rejects.toThrow(
        "Expected exactly one bootstrapper .exe.sig artifact",
      );

      await writeFile(
        path.join(bootstrapperRoot, "bootstrapper.exe.sig"),
        "bootstrapper-signature",
      );
      await writeFile(path.join(bootstrapperRoot, "duplicate.exe"), "duplicate");
      await expect(stageReleaseArtifacts(commonOptions)).rejects.toThrow(
        "Expected exactly one bootstrapper .exe artifact",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("stages deterministic collision-free NSIS names for x64 and ARM64", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-nsis-names-"));
    const artifactsRoot = path.join(directory, "artifacts");
    const latestPath = path.join(directory, "latest.json");
    const nsisTargets = [
      ["x86_64-pc-windows-msvc", "windows-x86_64-nsis"],
      ["aarch64-pc-windows-msvc", "windows-aarch64-nsis"],
    ] as const;
    const expectedNames = (platform: string) =>
      [
        `${platform}-bootstrapper.exe`,
        `${platform}-bootstrapper.exe.sig`,
        `${platform}-offline.exe`,
        `${platform}-offline.exe.sig`,
      ].sort();

    try {
      await writeFile(latestPath, "{}");
      for (const [target, platform] of nsisTargets) {
        const targetRoot = path.join(directory, target);
        const bundleRoot = path.join(targetRoot, "offline");
        const bootstrapperRoot = path.join(targetRoot, "bootstrapper");
        await mkdir(bundleRoot, { recursive: true });
        await mkdir(bootstrapperRoot, { recursive: true });
        for (const root of [bundleRoot, bootstrapperRoot]) {
          await writeFile(path.join(root, "epikrise.exe"), createBinaryHeader(target));
          await writeFile(path.join(root, "epikrise.exe.sig"), `signature-${target}`);
        }
        await writeWebViewModeRecord(bundleRoot, "offlineInstaller", "epikrise.exe");
        await writeWebViewModeRecord(
          bootstrapperRoot,
          "embedBootstrapper",
          "epikrise.exe",
        );
        const { resourceRoot, binaryRoot } = await createOcrFixture(targetRoot, target);
        await stageReleaseArtifacts({
          target,
          bundleRoot,
          bootstrapperRoot,
          stageRoot: path.join(artifactsRoot, `release-${target}`),
          commit: releaseCommit,
          version: "2026.9.4",
          resourceRoot,
          binaryRoot,
          nativeBuild: nativeBuildEvidence(target, "signed-release"),
          sourceArchiveSha256: "b".repeat(64),
          cacheKey: `synthetic-${target}-cache`,
          cacheRestored: false,
        });
        const stagedNames = (
          await readdir(path.join(artifactsRoot, `release-${target}`))
        )
          .filter((name) => name.startsWith(`${platform}-`))
          .sort();
        expect(stagedNames).toEqual(expectedNames(platform));
      }

      for (const target of releaseTargets) {
        await mkdir(path.join(artifactsRoot, `release-${target}`), { recursive: true });
      }
      const evidence = await createReleaseAssetEvidence({ artifactsRoot, latestPath });
      expect(
        Object.keys(evidence)
          .filter((name) => name.startsWith("windows-"))
          .sort(),
      ).toEqual(
        [
          ...expectedNames("windows-aarch64-nsis"),
          ...expectedNames("windows-x86_64-nsis"),
        ].sort(),
      );

      await cp(
        path.join(
          artifactsRoot,
          "release-x86_64-pc-windows-msvc",
          "windows-x86_64-nsis-offline.exe",
        ),
        path.join(
          artifactsRoot,
          "release-aarch64-pc-windows-msvc",
          "windows-x86_64-nsis-offline.exe",
        ),
      );
      await expect(
        createReleaseAssetEvidence({ artifactsRoot, latestPath }),
      ).rejects.toThrow(
        "Duplicate staged release asset name: windows-x86_64-nsis-offline.exe.",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("GitHub repository configuration", () => {
  it("configures weekly grouped Dependabot updates for all required ecosystems", async () => {
    type DependabotUpdate = {
      "package-ecosystem": string;
      directory: string;
      schedule: {
        interval: string;
        day: string;
        time: string;
        timezone: string;
      };
      groups: Record<string, { patterns: string[]; "update-types": string[] }>;
    };

    const dependabotText = await readFile(
      path.join(repoRoot, ".github/dependabot.yml"),
      "utf8",
    );
    const dependabot = parseYaml(dependabotText) as {
      version: number;
      updates: DependabotUpdate[];
    };

    expect(dependabot.version).toBe(2);
    expect(
      dependabot.updates.map((update) => [
        update["package-ecosystem"],
        update.directory,
      ]),
    ).toEqual([
      ["npm", "/"],
      ["cargo", "/src-tauri"],
      ["github-actions", "/"],
    ]);

    for (const update of dependabot.updates) {
      expect(update.schedule).toMatchObject({
        interval: "weekly",
        day: "monday",
        time: "08:00",
        timezone: "Etc/UTC",
      });
      const groups = Object.values(update.groups);
      expect(groups).toHaveLength(1);
      expect(groups[0].patterns).toEqual(["*"]);
      expect(groups[0]["update-types"]).toEqual(["minor", "patch"]);
    }

    expect(dependabotText).not.toContain("auto-merge");
  });

  it("assigns GitHub issue types without title prefixes and preserves safeguards", async () => {
    const issueForms = [
      { file: "bug_report.yml", type: "Bug", prefix: "[Bug]:" },
      { file: "feature_request.yml", type: "Feature", prefix: "[Feature]:" },
      { file: "task.yml", type: "Task", prefix: "[Task]:" },
    ];

    for (const { file, type, prefix } of issueForms) {
      const source = await readFile(
        path.join(repoRoot, ".github/ISSUE_TEMPLATE", file),
        "utf8",
      );
      const form = parseYaml(source);
      expect(form.type).toBe(type);
      expect(form.title).toBeUndefined();
      expect(source).not.toContain(prefix);
      expect(source).toContain("Do not include patient data");
    }

    const bugReport = await readFile(
      path.join(repoRoot, ".github/ISSUE_TEMPLATE/bug_report.yml"),
      "utf8",
    );
    expect(bugReport).toContain("private reporting link");

    const issueConfig = parseYaml(
      await readFile(path.join(repoRoot, ".github/ISSUE_TEMPLATE/config.yml"), "utf8"),
    );
    expect(issueConfig.blank_issues_enabled).toBe(false);
    expect(issueConfig.contact_links[0].url).toContain("/security/advisories/new");
  });
});

describe("Windows release installer configuration", () => {
  it("selects NSIS and supports embedded-bootstrapper and offline WebView2 modes", () => {
    expect(
      createWindowsReleaseConfig({
        target: "x86_64-pc-windows-msvc",
        webviewMode: "embedBootstrapper",
      }),
    ).toEqual({
      bundle: {
        targets: ["nsis"],
        windows: {
          webviewInstallMode: { type: "embedBootstrapper" },
        },
      },
    });
    expect(
      createWindowsReleaseConfig({
        target: "aarch64-pc-windows-msvc",
        webviewMode: "offlineInstaller",
      }).bundle.windows.webviewInstallMode,
    ).toEqual({ type: "offlineInstaller", silent: true });
    expect(() =>
      createWindowsReleaseConfig({
        target: "x86_64-pc-windows-msvc",
        webviewMode: "downloadBootstrapper",
      }),
    ).toThrow("Unsupported WebView2 installer mode");
  });
});

describe("Tauri macOS support contract", () => {
  it("declares macOS 11 for the upgraded dialog backend", async () => {
    const tauriConfig = JSON.parse(
      await readFile(path.join(repoRoot, "src-tauri/tauri.conf.json"), "utf8"),
    );

    expect(tauriConfig.bundle.macOS.minimumSystemVersion).toBe("11.0");
  });
});

describe("Tauri localization contract", () => {
  it("keeps command failures structured and serializable for frontend localization", async () => {
    const rustSource = await readFile(
      path.join(repoRoot, "src-tauri/src/lib.rs"),
      "utf8",
    );
    const commandBlocks = rustSource.split("#[tauri::command]").slice(1);

    for (const block of commandBlocks) {
      const functionMatch = block.match(/\b(?:async\s+)?fn\s+([a-z_]\w*)\s*\(/);
      expect(
        functionMatch,
        "each command annotation must define a function",
      ).not.toBeNull();
      const functionStart = functionMatch!.index!;
      const bodyStart = block.indexOf("{", functionStart);
      const signature = block.slice(functionStart, bodyStart);
      const returnType = signature.match(/->\s*([\s\S]+)$/)?.[1].trim();

      expect(returnType, functionMatch![1]).toMatch(/^Result</);
      expect(returnType, functionMatch![1]).toMatch(
        /,\s*(?:TemplateError|LlmError|NativeMenuError|epikrise_ingest::IngestError)>$/,
      );
    }

    expect(rustSource).not.toMatch(/\bErr\s*\(\s*["']/);

    const structuredErrors = [
      [
        "src-tauri/crates/epikrise-core/src/lib.rs",
        'tag = "key", content = "value", rename_all = "snake_case"',
        "TemplateError",
      ],
      [
        "src-tauri/crates/epikrise-ingest/src/lib.rs",
        'tag = "key", rename_all = "snake_case"',
        "IngestError",
      ],
      [
        "src-tauri/crates/epikrise-llm/src/lib.rs",
        'tag = "key", rename_all = "snake_case"',
        "LlmError",
      ],
      [
        "src-tauri/src/lib.rs",
        'tag = "key", rename_all = "snake_case"',
        "NativeMenuError",
      ],
    ] as const;

    for (const [file, serdeTag, errorType] of structuredErrors) {
      const source = await readFile(path.join(repoRoot, file), "utf8");
      expect(source).toContain(`#[serde(${serdeTag})]\npub enum ${errorType}`);
    }
  });
});

async function writeExecutable(filePath: string, contents: string) {
  await writeFile(filePath, contents, "utf8");
  await chmod(filePath, 0o755);
}

function clearCiEnvironment(environment: NodeJS.ProcessEnv) {
  for (const variable of [
    "CI",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "CIRCLECI",
    "JENKINS_URL",
    "BUILD_NUMBER",
    "TF_BUILD",
    "TEAMCITY_VERSION",
    "BUILDKITE",
    "DRONE",
    "CODEBUILD_BUILD_ID",
  ]) {
    delete environment[variable];
  }
  environment.CI = "";
  environment.GITHUB_ACTIONS = "";
  return environment;
}

async function createWindowsCrossBuildFixture(
  directory: string,
  options: { hostArch?: string } = {},
) {
  const { hostArch = "x86_64" } = options;
  const repoRoot = path.join(directory, "repo");
  const scriptsDir = path.join(repoRoot, "scripts");
  const binDir = path.join(directory, "bin");
  const cacheRoot = path.join(directory, "cache");
  const prepareLog = path.join(directory, "prepare.log");
  const buildLog = path.join(directory, "build.log");
  const scriptPath = path.join(scriptsDir, "build-windows.sh");
  const windowsCache = path.join(cacheRoot, "epikrise", "windows");
  await Promise.all([
    mkdir(scriptsDir, { recursive: true }),
    mkdir(binDir, { recursive: true }),
    mkdir(windowsCache, { recursive: true }),
  ]);
  await writeFile(
    scriptPath,
    await readFile(path.join(repoRootForTests(), "scripts/build-windows.sh"), "utf8"),
    "utf8",
  );
  await writeFile(
    path.join(windowsCache, "sdk-license-accepted-17-10.0.26100-14.44.17.14"),
    "",
  );
  await writeExecutable(
    path.join(scriptsDir, "prepare-ocr.sh"),
    [
      "#!/usr/bin/env bash",
      'printf "%s|%s|%s|%s\\n" "$*" "${EPIKRISE_WINDOWS_CROSS_BUILD_PACKAGE:-}" "${EPIKRISE_WINDOWS_HOST_ARCH:-}" "${EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD:-}" >> "$PREPARE_LOG"',
      "",
    ].join("\n"),
  );
  await writeExecutable(
    path.join(scriptsDir, "with-cargo-host-target.sh"),
    '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$BUILD_LOG"\n',
  );
  await writeExecutable(
    path.join(scriptsDir, "clang-xwin.sh"),
    "#!/usr/bin/env bash\nexit 0\n",
  );
  await writeExecutable(
    path.join(binDir, "uname"),
    [
      "#!/usr/bin/env bash",
      'if [[ "$1" == "-s" ]]; then printf "%s\\n" "${TEST_HOST_OS:-Linux}"; else printf "%s\\n" "${TEST_HOST_ARCH:-x86_64}"; fi',
      "",
    ].join("\n"),
  );
  await writeExecutable(
    path.join(binDir, "rustc"),
    [
      "#!/usr/bin/env bash",
      'printf "host: %s-unknown-linux-gnu\\n" "${TEST_HOST_ARCH:-x86_64}"',
      "",
    ].join("\n"),
  );
  await writeExecutable(
    path.join(binDir, "node"),
    [
      "#!/usr/bin/env bash",
      'if [[ "$1" == */verify-linux-host-architecture.mjs ]]; then',
      '  printf "%s\\n" "$3"',
      "else",
      `  exec ${JSON.stringify(process.execPath)} "$@"`,
      "fi",
      "",
    ].join("\n"),
  );
  await writeExecutable(path.join(binDir, "clang"), "#!/usr/bin/env bash\nexit 0\n");

  const environment = clearCiEnvironment({
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    XDG_CACHE_HOME: cacheRoot,
    TEST_HOST_ARCH: hostArch,
    TEST_HOST_OS: "Linux",
    PREPARE_LOG: prepareLog,
    BUILD_LOG: buildLog,
    EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD: "true",
  });
  delete environment.EPIKRISE_WINDOWS_INSTALLER_FAMILY;

  return { repoRoot, scriptPath, prepareLog, buildLog, environment };
}

function repoRootForTests() {
  return fileURLToPath(new URL("../", import.meta.url));
}

async function writeMockUname(
  binDir: string,
  hostTriple: string,
  archOverride?: string,
) {
  const system = hostTriple.endsWith("-apple-darwin")
    ? "Darwin"
    : hostTriple.endsWith("-windows-msvc")
      ? "MINGW64_NT"
      : "Linux";
  const architecture =
    archOverride ?? (hostTriple.startsWith("aarch64-") ? "aarch64" : "x86_64");
  await writeExecutable(
    path.join(binDir, "uname"),
    [
      "#!/usr/bin/env bash",
      `if [[ "$1" == "-s" ]]; then printf '%s\\n' '${system}'; else printf '%s\\n' '${architecture}'; fi`,
      "",
    ].join("\n"),
  );
  if (system === "Linux") {
    await writeExecutable(
      path.join(binDir, "node"),
      [
        "#!/usr/bin/env bash",
        'if [[ "$1" == */verify-linux-host-architecture.mjs ]]; then',
        "  printf '%s\\n' \"$3\"",
        "else",
        `  exec ${JSON.stringify(process.execPath)} "$@"`,
        "fi",
        "",
      ].join("\n"),
    );
  }
}

describe("native Cargo host target guard", () => {
  const wrapperPath = path.join(repoRoot, "scripts/with-cargo-host-target.sh");
  const tauriScriptPath = path.join(repoRoot, "scripts/tauri.sh");

  it("resolves the D-Bus address from the active X11 session record", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-dbus-session-"));
    const homeDirectory = path.join(directory, "home");
    const sessionBusDirectory = path.join(homeDirectory, ".dbus", "session-bus");
    const machineId = "0123456789abcdef0123456789abcdef";
    const machineIdPath = path.join(directory, "machine-id");
    const address =
      "unix:path=/tmp/epikrise-test-dbus,guid=0123456789abcdef0123456789abcdef";

    try {
      await mkdir(sessionBusDirectory, { recursive: true });
      await writeFile(machineIdPath, `${machineId}\n`);
      await writeFile(
        path.join(sessionBusDirectory, `${machineId}-1`),
        `DBUS_SESSION_BUS_ADDRESS='${address}'\nDBUS_SESSION_BUS_PID=123\n`,
      );

      expect(
        resolveLinuxSessionBusAddress(
          {
            DBUS_SESSION_BUS_ADDRESS: "autolaunch:",
            DISPLAY: ":1.0",
            HOME: homeDirectory,
          },
          {
            machineIdPath,
            isSocketPath: (socketPath) => socketPath === "/tmp/epikrise-test-dbus",
          },
        ),
      ).toBe(address);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("decodes percent-escaped D-Bus socket paths for validation", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-dbus-escaped-"));
    const homeDirectory = path.join(directory, "home");
    const sessionBusDirectory = path.join(homeDirectory, ".dbus", "session-bus");
    const machineId = "0123456789abcdef0123456789abcdef";
    const machineIdPath = path.join(directory, "machine-id");
    const socketPath = "/tmp/epikrise session bus";
    const address =
      "unix:path=/tmp/epikrise%20session%20bus,guid=0123456789abcdef0123456789abcdef";

    try {
      await mkdir(sessionBusDirectory, { recursive: true });
      await writeFile(machineIdPath, `${machineId}\n`);
      await writeFile(
        path.join(sessionBusDirectory, `${machineId}-1`),
        `DBUS_SESSION_BUS_ADDRESS='${address}'\nDBUS_SESSION_BUS_PID=123\n`,
      );

      expect(
        resolveLinuxSessionBusAddress(
          {
            DBUS_SESSION_BUS_ADDRESS: "autolaunch:",
            DISPLAY: ":1.0",
            HOME: homeDirectory,
          },
          {
            machineIdPath,
            isSocketPath: (candidate) => candidate === socketPath,
          },
        ),
      ).toBe(address);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["invalid GUID", "guid=not-a-guid"],
    ["malformed trailing parameter", "guid=0123456789abcdef0123456789abcdef,malformed"],
    ["malformed trailing escape", "guid=0123456789abcdef0123456789abcdef,extra=%GG"],
  ])("rejects a live D-Bus socket with %s", async (_description, parameters) => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-dbus-malformed-"));
    const homeDirectory = path.join(directory, "home");
    const sessionBusDirectory = path.join(homeDirectory, ".dbus", "session-bus");
    const machineId = "0123456789abcdef0123456789abcdef";
    const machineIdPath = path.join(directory, "machine-id");
    const isSocketPath = vi.fn(() => true);

    try {
      await mkdir(sessionBusDirectory, { recursive: true });
      await writeFile(machineIdPath, `${machineId}\n`);
      await writeFile(
        path.join(sessionBusDirectory, `${machineId}-1`),
        `DBUS_SESSION_BUS_ADDRESS='unix:path=/tmp/epikrise-live-bus,${parameters}'\n`,
      );

      expect(
        resolveLinuxSessionBusAddress(
          {
            DBUS_SESSION_BUS_ADDRESS: "autolaunch:",
            DISPLAY: ":1.0",
            HOME: homeDirectory,
          },
          { machineIdPath, isSocketPath },
        ),
      ).toBeUndefined();
      expect(isSocketPath).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("falls back when a D-Bus socket address decodes to a NUL byte", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-dbus-nul-"));
    const homeDirectory = path.join(directory, "home");
    const sessionBusDirectory = path.join(homeDirectory, ".dbus", "session-bus");
    const machineId = "0123456789abcdef0123456789abcdef";
    const machineIdPath = path.join(directory, "machine-id");
    const address =
      "unix:path=/tmp/session%00bus,guid=0123456789abcdef0123456789abcdef";
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const isSocketPath = vi.fn(() => {
      throw new Error("NUL-containing paths must not be probed");
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DBUS_SESSION_BUS_ADDRESS: "autolaunch:",
      DISPLAY: ":1.0",
      HOME: homeDirectory,
    };
    let childEnv: NodeJS.ProcessEnv | undefined;

    try {
      await mkdir(sessionBusDirectory, { recursive: true });
      await writeFile(machineIdPath, `${machineId}\n`);
      await writeFile(
        path.join(sessionBusDirectory, `${machineId}-1`),
        `DBUS_SESSION_BUS_ADDRESS='${address}'\n`,
      );

      const status = runTauri(["dev"], {
        platform: "linux",
        env,
        resolveLinuxSessionBusAddress: (launchEnv) =>
          resolveLinuxSessionBusAddress(launchEnv, {
            machineIdPath,
            isSocketPath,
          }),
        spawn: (_command, _args, options) => {
          childEnv = options.env;
          return { status: 0 };
        },
      });

      expect(status).toBe(0);
      expect(childEnv?.DBUS_SESSION_BUS_ADDRESS).toBe("autolaunch:");
      expect(isSocketPath).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("Could not resolve the desktop D-Bus session address"),
      );
    } finally {
      warning.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("falls back when a live D-Bus socket address contains a literal NUL", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-dbus-nul-guid-"));
    const homeDirectory = path.join(directory, "home");
    const sessionBusDirectory = path.join(homeDirectory, ".dbus", "session-bus");
    const machineId = "0123456789abcdef0123456789abcdef";
    const machineIdPath = path.join(directory, "machine-id");
    const address =
      "unix:path=/tmp/session-bus,guid=0123456789abcdef0123456789abcdef\0";
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const isSocketPath = vi.fn(() => true);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DBUS_SESSION_BUS_ADDRESS: "autolaunch:",
      DISPLAY: ":1.0",
      HOME: homeDirectory,
    };
    let childEnv: NodeJS.ProcessEnv | undefined;

    try {
      await mkdir(sessionBusDirectory, { recursive: true });
      await writeFile(machineIdPath, `${machineId}\n`);
      await writeFile(
        path.join(sessionBusDirectory, `${machineId}-1`),
        `DBUS_SESSION_BUS_ADDRESS='${address}'\n`,
      );

      const status = runTauri(["dev"], {
        platform: "linux",
        env,
        resolveLinuxSessionBusAddress: (launchEnv) =>
          resolveLinuxSessionBusAddress(launchEnv, {
            machineIdPath,
            isSocketPath,
          }),
        spawn: (_command, _args, options) => {
          childEnv = options.env;
          return { status: 0 };
        },
      });

      expect(status).toBe(0);
      expect(childEnv?.DBUS_SESSION_BUS_ADDRESS).toBe("autolaunch:");
      expect(isSocketPath).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("Could not resolve the desktop D-Bus session address"),
      );
    } finally {
      warning.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("resolves live abstract Unix sockets with repeated spaces and backslashes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-dbus-abstract-"));
    const homeDirectory = path.join(directory, "home");
    const sessionBusDirectory = path.join(homeDirectory, ".dbus", "session-bus");
    const machineId = "0123456789abcdef0123456789abcdef";
    const machineIdPath = path.join(directory, "machine-id");
    const socketName = "/tmp/epikrise  abstract\\123 session bus";
    const address =
      "unix:abstract=/tmp/epikrise%20%20abstract\\123%20session%20bus,guid=0123456789abcdef0123456789abcdef";

    try {
      await mkdir(sessionBusDirectory, { recursive: true });
      await writeFile(machineIdPath, `${machineId}\n`);
      await writeFile(
        path.join(sessionBusDirectory, `${machineId}-1`),
        `DBUS_SESSION_BUS_ADDRESS='${address}'\nDBUS_SESSION_BUS_PID=123\n`,
      );

      expect(
        resolveLinuxSessionBusAddress(
          {
            DBUS_SESSION_BUS_ADDRESS: "autolaunch:",
            DISPLAY: ":1.0",
            HOME: homeDirectory,
          },
          {
            machineIdPath,
            readFile: (filePath) =>
              filePath === "/proc/net/unix"
                ? `Num RefCount Protocol Flags Type St Inode Path\n0000000000000000: 00000002 00000000 00010000 0001 01 1234 @${socketName}\n`
                : readFileSync(filePath, "utf8"),
          },
        ),
      ).toBe(address);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "does not use a socket path without a listening D-Bus endpoint",
    async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-dbus-stale-"));
      const homeDirectory = path.join(directory, "home");
      const sessionBusDirectory = path.join(homeDirectory, ".dbus", "session-bus");
      const machineId = "0123456789abcdef0123456789abcdef";
      const machineIdPath = path.join(directory, "machine-id");
      const socketPath = path.join(directory, "session-bus");
      const address = `unix:path=${socketPath},guid=0123456789abcdef0123456789abcdef`;
      const server = createServer();

      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(socketPath, resolve);
        });
        await mkdir(sessionBusDirectory, { recursive: true });
        await writeFile(machineIdPath, `${machineId}\n`);
        await writeFile(
          path.join(sessionBusDirectory, `${machineId}-1`),
          `DBUS_SESSION_BUS_ADDRESS='${address}'\nDBUS_SESSION_BUS_PID=123\n`,
        );

        expect(
          resolveLinuxSessionBusAddress(
            {
              DBUS_SESSION_BUS_ADDRESS: "autolaunch:",
              DISPLAY: ":1.0",
              HOME: homeDirectory,
            },
            {
              machineIdPath,
              readFile: (filePath) =>
                filePath === "/proc/net/unix"
                  ? `Num RefCount Protocol Flags Type St Inode Path\n0000000000000000: 00000002 00000000 00000000 0001 01 1234 ${socketPath}\n`
                  : readFileSync(filePath, "utf8"),
            },
          ),
        ).toBeUndefined();
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("passes the resolved D-Bus address to the Tauri process without mutating its input", () => {
    const address =
      "unix:path=/tmp/epikrise-test-dbus,guid=0123456789abcdef0123456789abcdef";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DBUS_SESSION_BUS_ADDRESS: "autolaunch:",
      DISPLAY: ":1.0",
    };
    let childEnv: NodeJS.ProcessEnv | undefined;

    const status = runTauri(["dev"], {
      platform: "linux",
      env,
      resolveLinuxSessionBusAddress: () => address,
      spawn: (_command, _args, options) => {
        childEnv = options.env;
        return { status: 0 };
      },
    });

    expect(status).toBe(0);
    expect(childEnv?.DBUS_SESSION_BUS_ADDRESS).toBe(address);
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("autolaunch:");
  });

  it("continues launching when D-Bus session discovery fails", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DBUS_SESSION_BUS_ADDRESS: "autolaunch:",
      DISPLAY: ":1.0",
    };
    let childEnv: NodeJS.ProcessEnv | undefined;

    try {
      const status = runTauri(["build"], {
        platform: "linux",
        env,
        resolveLinuxSessionBusAddress: () => {
          throw new Error("permission denied");
        },
        spawn: (_command, _args, options) => {
          childEnv = options.env;
          return { status: 0 };
        },
      });

      expect(status).toBe(0);
      expect(childEnv?.DBUS_SESSION_BUS_ADDRESS).toBe("autolaunch:");
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("permission denied"),
      );
    } finally {
      warning.mockRestore();
    }
  });

  it("initializes MSVC for regular Windows-shell Tauri invocations without losing arguments", () => {
    const args = ["build", "--target", "aarch64-pc-windows-msvc", "--config", "a & b"];
    const gitBashPath = "C:\\Program Files\\Git\\bin\\bash.exe";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ComSpec: "cmd.exe",
      EPIKRISE_RUNNER_ARCH: "",
      PROCESSOR_ARCHITEW6432: "",
      RUNNER_ARCH: "",
      PROCESSOR_ARCHITECTURE: "",
    };
    delete env.EPIKRISE_NATIVE_WINDOWS_ENV_INITIALIZED;
    delete env.VSCMD_ARG_HOST_ARCH;
    delete env.VSCMD_ARG_TGT_ARCH;
    const invocations: {
      command: string;
      args: string[];
      options: {
        env?: NodeJS.ProcessEnv;
        windowsVerbatimArguments?: boolean;
      };
    }[] = [];

    const status = runTauri(args, {
      platform: "win32",
      env,
      resolveGitBash: () => gitBashPath,
      spawn: (command, spawnArgs, options) => {
        invocations.push({ command, args: spawnArgs, options });
        if (command === "powershell.exe") {
          return { status: 0, stdout: "Arm64\r\n" };
        }
        return { status: 0 };
      },
    });

    expect(status).toBe(0);
    expect(invocations).toHaveLength(2);
    expect(invocations[0]).toMatchObject({
      command: "powershell.exe",
      args: expect.arrayContaining([
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(repoRoot, "scripts/detect-windows-os-architecture.ps1"),
      ]),
    });
    expect(invocations[1].command).toBe("cmd.exe");
    expect(invocations[1].args).toEqual([
      "/d",
      "/s",
      "/c",
      `call "${path.join(repoRoot, "scripts/build-native-windows.cmd")}" arm64 tauri`,
    ]);
    expect(invocations[1].options.env?.EPIKRISE_TAURI_ARGS_JSON).toBe(
      JSON.stringify(args),
    );
    expect(invocations[1].options.windowsVerbatimArguments).toBe(true);
    expect(invocations[1].options.env?.VSCMD_ARG_HOST_ARCH).toBeUndefined();
  });

  it("prefers PROCESSOR_ARCHITEW6432 over emulated PowerShell architecture", () => {
    const args = ["build", "--target", "aarch64-pc-windows-msvc"];
    const invocations: { command: string; args: string[] }[] = [];

    const status = runTauri(args, {
      platform: "win32",
      env: {
        ...process.env,
        ComSpec: "cmd.exe",
        EPIKRISE_RUNNER_ARCH: "",
        PROCESSOR_ARCHITEW6432: "ARM64",
        PROCESSOR_ARCHITECTURE: "AMD64",
        RUNNER_ARCH: "X64",
        VSCMD_ARG_HOST_ARCH: "x64",
      },
      resolveGitBash: () => "C:\\Program Files\\Git\\bin\\bash.exe",
      spawn: (command, spawnArgs) => {
        invocations.push({ command, args: spawnArgs });
        if (command === "powershell.exe") {
          return { status: 0, stdout: "X64\r\n" };
        }
        return { status: 0 };
      },
    });

    expect(status).toBe(0);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatchObject({
      command: "cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        `call "${path.join(repoRoot, "scripts/build-native-windows.cmd")}" arm64 tauri`,
      ],
    });
  });

  it("reuses the initialized MSVC environment for nested Tauri commands", () => {
    const args = ["build", "--target", "x86_64-pc-windows-msvc"];
    const gitBashPath = "C:\\Program Files\\Git\\bin\\bash.exe";
    const env = {
      ...process.env,
      EPIKRISE_NATIVE_WINDOWS_ENV_INITIALIZED: "1",
      EPIKRISE_TAURI_ARGS_JSON: '["outer"]',
    };
    let invocation:
      | {
          command: string;
          args: string[];
          options: { env?: NodeJS.ProcessEnv };
        }
      | undefined;

    const status = runTauri(args, {
      platform: "win32",
      env,
      resolveGitBash: () => gitBashPath,
      spawn: (command, spawnArgs, options) => {
        invocation = { command, args: spawnArgs, options };
        return { status: 0 };
      },
    });

    expect(status).toBe(0);
    expect(invocation).toMatchObject({
      command: gitBashPath,
      args: [tauriScriptPath, ...args],
    });
    expect(invocation?.options.env?.EPIKRISE_NATIVE_WINDOWS_ENV_INITIALIZED).toBe(
      undefined,
    );
    expect(invocation?.options.env?.EPIKRISE_TAURI_ARGS_JSON).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "preserves Windows Tauri argument boundaries through the environment trampoline",
    async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-tauri-args-"));
      const fakeBashPath = path.join(directory, "fake-bash");
      const argumentsPath = path.join(directory, "arguments.bin");
      const args = ["build", "--config", "one & two", "--features", "a|b"];

      try {
        await writeExecutable(
          fakeBashPath,
          '#!/usr/bin/env bash\nprintf "%s\\0" "$@" > "$TAURI_ARGS_LOG"\n',
        );

        await execFile(
          process.execPath,
          [path.join(repoRoot, "scripts/tauri.mjs"), "--run-with-msvc-env"],
          {
            env: {
              ...process.env,
              EPIKRISE_NATIVE_WINDOWS_ENV_INITIALIZED: "1",
              EPIKRISE_TAURI_ARGS_JSON: JSON.stringify(args),
              EPIKRISE_GIT_BASH_EXE: fakeBashPath,
              TAURI_ARGS_LOG: argumentsPath,
            },
          },
        );

        const forwardedArguments = (await readFile(argumentsPath, "utf8"))
          .split("\0")
          .slice(0, -1);
        expect(forwardedArguments).toEqual([tauriScriptPath, ...args]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("rejects a mismatched target before OCR downloads", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-tauri-target-"));
    const binDir = path.join(directory, "bin");
    const tessdataDir = path.join(directory, "tessdata");
    const curlLog = path.join(directory, "curl.log");

    try {
      await mkdir(binDir);
      await mkdir(tessdataDir);
      const { stdout: rustcInfo } = await execFile("rustc", ["-vV"]);
      const host = rustcInfo.match(/^host: (.+)$/m)?.[1];
      expect(host).toBeDefined();
      const mismatchedTarget = host!.startsWith("x86_64-")
        ? host!.replace("x86_64-", "aarch64-")
        : host!.replace("aarch64-", "x86_64-");

      for (const language of ["deu", "eng", "fra", "ita", "spa"]) {
        await writeFile(
          path.join(tessdataDir, `${language}.traineddata`),
          language,
          "utf8",
        );
      }
      await writeExecutable(
        path.join(binDir, "rustc"),
        `#!/usr/bin/env bash\nprintf 'host: ${host}\\n'\n`,
      );
      await writeMockUname(binDir, host!);
      await writeExecutable(
        path.join(binDir, "tesseract"),
        '#!/usr/bin/env bash\nprintf \'List of available languages in "%s":\\n\' "$TESSDATA_DIR"\n',
      );
      await writeExecutable(
        path.join(binDir, "curl"),
        '#!/usr/bin/env bash\nprintf "called\\n" >> "$CURL_LOG"\nexit 1\n',
      );

      await expect(
        execFile("bash", [tauriScriptPath, "--target", mismatchedTarget], {
          cwd: repoRoot,
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            TESSDATA_DIR: tessdataDir,
            CURL_LOG: curlLog,
            EPIKRISE_OCR_RESOURCE_DIR: path.join(directory, "resources"),
            EPIKRISE_OCR_BINARY_DIR: path.join(directory, "binaries"),
            EPIKRISE_NATIVE_OCR_CACHE: path.join(directory, "cache"),
          },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("does not match native host"),
      });
      await expect(readFile(curlLog, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["project Cargo config", ["build"], "project-config"],
    [
      "forwarded Cargo --config override",
      ["build", "--", "--config", 'build.target = "__CROSS_TARGET__"'],
      "cli-override",
    ],
    [
      "forwarded Cargo --target-dir",
      ["build", "--", "--target-dir", "custom-target"],
      "target-dir",
    ],
    [
      "forwarded Cargo --target-dir equals override",
      ["build", "--", "--target-dir=custom-target"],
      "target-dir",
    ],
  ])(
    "rejects a cross-target from %s before OCR preparation",
    async (_description, args, configSource) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "epikrise-tauri-cargo-config-"),
      );
      const binDir = path.join(directory, "bin");
      const cargoHome = path.join(directory, "cargo-home");
      const curlLog = path.join(directory, "curl.log");

      try {
        await mkdir(binDir);
        await mkdir(cargoHome);
        const { stdout: rustcInfo } = await execFile("rustc", ["-vV"]);
        const host = rustcInfo.match(/^host: (.+)$/m)?.[1];
        expect(host).toBeDefined();
        const mismatchedTarget = host!.startsWith("aarch64-")
          ? host!.replace("aarch64-", "x86_64-")
          : host!.replace("x86_64-", "aarch64-");
        if (configSource === "project-config") {
          await mkdir(path.join(directory, ".cargo"));
          await writeFile(
            path.join(directory, ".cargo/config.toml"),
            `[build]\ntarget = "${mismatchedTarget}"\n`,
          );
        }

        const scenarioArgs = args.map((argument) =>
          argument.replace("__CROSS_TARGET__", mismatchedTarget),
        );
        await writeExecutable(
          path.join(binDir, "rustc"),
          `#!/usr/bin/env bash\nprintf 'host: ${host}\\n'\n`,
        );
        await writeMockUname(binDir, host!);
        await writeExecutable(
          path.join(binDir, "curl"),
          '#!/usr/bin/env bash\nprintf "called\\n" >> "$CURL_LOG"\nexit 1\n',
        );

        await expect(
          execFile("bash", [tauriScriptPath, ...scenarioArgs], {
            cwd: directory,
            env: {
              ...process.env,
              PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
              CARGO_HOME: cargoHome,
              CURL_LOG: curlLog,
              EPIKRISE_OCR_RESOURCE_DIR: path.join(directory, "resources"),
              EPIKRISE_OCR_BINARY_DIR: path.join(directory, "binaries"),
            },
          }),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining(
            configSource === "target-dir"
              ? "Cargo --target-dir is not allowed for native Tauri builds"
              : "does not match native host",
          ),
        });
        await expect(readFile(curlLog, "utf8")).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["split after the subcommand", ["build", "--runner", "cargo-xwin"]],
    ["equals form after the subcommand", ["build", "--runner=cargo-xwin"]],
    ["split before the subcommand", ["--runner", "cargo-xwin", "build"]],
    ["equals form before the subcommand", ["--runner=cargo-xwin", "build"]],
    ["short split after build", ["build", "-r", "cargo-xwin"]],
    ["short equals after build", ["build", "-r=cargo-xwin"]],
    ["short attached after build", ["build", "-rcargo-xwin"]],
    ["clustered short attached after build", ["build", "-vrcargo-xwin"]],
    ["clustered short split after build", ["build", "-vr", "cargo-xwin"]],
    ["debug before clustered runner", ["build", "-drcargo-xwin"]],
    ["split runner after debug", ["build", "-dr", "cargo-xwin"]],
    ["split in dev", ["dev", "--runner", "cargo-xwin"]],
    ["equals form in dev", ["dev", "--runner=cargo-xwin"]],
    ["short split in dev", ["dev", "-r", "cargo-xwin"]],
    ["short equals in dev", ["dev", "-r=cargo-xwin"]],
    ["short attached in dev", ["dev", "-rcargo-xwin"]],
    ["short split before dev", ["-r", "cargo-xwin", "dev"]],
  ])(
    "rejects a cross-compilation runner in native builds (%s) before OCR downloads",
    async (_description, args) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "epikrise-tauri-cross-runner-"),
      );
      const binDir = path.join(directory, "bin");
      const curlLog = path.join(directory, "curl.log");

      try {
        await mkdir(binDir);
        const { stdout: rustcInfo } = await execFile("rustc", ["-vV"]);
        const host = rustcInfo.match(/^host: (.+)$/m)?.[1];
        expect(host).toBeDefined();
        await writeExecutable(
          path.join(binDir, "rustc"),
          `#!/usr/bin/env bash\nprintf 'host: ${host}\\n'\n`,
        );
        await writeMockUname(binDir, host!);
        await writeExecutable(
          path.join(binDir, "curl"),
          '#!/usr/bin/env bash\nprintf "called\\n" >> "$CURL_LOG"\nexit 1\n',
        );

        await expect(
          execFile("bash", [tauriScriptPath, ...args], {
            cwd: repoRoot,
            env: {
              ...process.env,
              PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
              CURL_LOG: curlLog,
              EPIKRISE_OCR_RESOURCE_DIR: path.join(directory, "resources"),
              EPIKRISE_OCR_BINARY_DIR: path.join(directory, "binaries"),
            },
          }),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining(
            "Custom Tauri runner cargo-xwin is not allowed for native-only builds",
          ),
        });
        await expect(readFile(curlLog, "utf8")).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { command: "build", appArgs: [] },
    { command: "dev", appArgs: [] },
    { command: "dev", appArgs: ["--", "--help"] },
  ])(
    "rejects a mismatched $command runner target before OCR downloads",
    async ({ command, appArgs }) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "epikrise-tauri-runner-target-"),
      );
      const binDir = path.join(directory, "bin");
      const curlLog = path.join(directory, "curl.log");

      try {
        await mkdir(binDir);
        const { stdout: rustcInfo } = await execFile("rustc", ["-vV"]);
        const host = rustcInfo.match(/^host: (.+)$/m)?.[1];
        expect(host).toBeDefined();
        const mismatchedTarget = host!.startsWith("x86_64-")
          ? host!.replace("x86_64-", "aarch64-")
          : host!.replace("aarch64-", "x86_64-");

        await writeExecutable(
          path.join(binDir, "rustc"),
          `#!/usr/bin/env bash\nprintf 'host: ${host}\\n'\n`,
        );
        await writeMockUname(binDir, host!);
        await writeExecutable(
          path.join(binDir, "curl"),
          '#!/usr/bin/env bash\nprintf "called\\n" >> "$CURL_LOG"\nexit 1\n',
        );

        await expect(
          execFile(
            "bash",
            [tauriScriptPath, command, "--", "--target", mismatchedTarget, ...appArgs],
            {
              cwd: repoRoot,
              env: {
                ...process.env,
                PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
                CURL_LOG: curlLog,
                EPIKRISE_OCR_RESOURCE_DIR: path.join(directory, "resources"),
                EPIKRISE_OCR_BINARY_DIR: path.join(directory, "binaries"),
              },
            },
          ),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining("does not match native host"),
        });
        await expect(readFile(curlLog, "utf8")).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("ignores application targets after tauri dev's second separator", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-tauri-dev-app-args-"),
    );
    const binDir = path.join(directory, "bin");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: x86_64-unknown-linux-gnu\\n'\n",
      );
      await writeMockUname(binDir, "x86_64-unknown-linux-gnu");

      await execFile(
        "bash",
        [
          wrapperPath,
          "--native-only",
          "--tauri-dev",
          "--validate-only",
          "tauri",
          "dev",
          "--",
          "--",
          "--target",
          "aarch64-unknown-linux-gnu",
        ],
        {
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
          },
        },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("preserves Cargo arguments after the first Tauri dev separator", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-tauri-dev-cargo-args-"),
    );
    const binDir = path.join(directory, "bin");
    const cargoLog = path.join(directory, "cargo.log");

    try {
      await mkdir(binDir);
      const { stdout: rustcInfo } = await execFile("rustc", ["-vV"]);
      const host = rustcInfo.match(/^host: (.+)$/m)?.[1];
      expect(host).toBeDefined();
      await writeExecutable(
        path.join(binDir, "rustc"),
        `#!/usr/bin/env bash\nprintf 'host: ${host}\\n'\n`,
      );
      await writeMockUname(binDir, host!);
      await writeExecutable(
        path.join(binDir, "cargo"),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" > "$CARGO_LOG"\n',
      );

      await execFile(
        "bash",
        [
          wrapperPath,
          "--native-only",
          "--tauri-dev",
          "cargo",
          "dev",
          "--",
          "--features",
          "forwarded-feature",
          "--",
          "--app-argument",
        ],
        {
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            CARGO_LOG: cargoLog,
          },
        },
      );

      await expect(readFile(cargoLog, "utf8")).resolves.toBe(
        "dev -- --features forwarded-feature -- --app-argument\n",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps signing credentials out of OCR preparation", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-tauri-signing-env-"));
    const binDir = path.join(directory, "bin");
    const ocrLog = path.join(directory, "ocr.log");
    const tauriLog = path.join(directory, "tauri.log");

    try {
      await mkdir(binDir);
      const { stdout: bashPath } = await execFile("bash", ["-c", "command -v bash"]);
      await writeExecutable(
        path.join(binDir, "bash"),
        `#!/bin/sh
script="$1"
shift
case "$script" in
  */scripts/tauri-command.sh)
    printf 'dev'
    ;;
  */scripts/with-cargo-host-target.sh)
    case " $* " in
      *" --validate-only "*) exit 0 ;;
    esac
    printf '%s|%s\\n' "\${TAURI_SIGNING_PRIVATE_KEY-unset}" "\${TAURI_SIGNING_PRIVATE_KEY_PASSWORD-unset}" > "$TAURI_LOG"
    ;;
  */scripts/prepare-ocr.sh)
    printf '%s|%s\\n' "\${TAURI_SIGNING_PRIVATE_KEY-unset}" "\${TAURI_SIGNING_PRIVATE_KEY_PASSWORD-unset}" > "$OCR_LOG"
    ;;
  *)
    printf 'Unexpected Bash invocation: %s\\n' "$script" >&2
    exit 1
    ;;
esac
`,
      );

      await execFile(bashPath.trim(), [tauriScriptPath, "dev"], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
          OCR_LOG: ocrLog,
          TAURI_LOG: tauriLog,
          TAURI_SIGNING_PRIVATE_KEY: "test-signing-key",
          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "test-signing-password",
        },
      });

      expect(await readFile(ocrLog, "utf8")).toBe("unset|unset\n");
      expect(await readFile(tauriLog, "utf8")).toBe(
        "test-signing-key|test-signing-password\n",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["bundle", ["tauri", "bundle", "--config", "src-tauri/tauri.conf.json"]],
    [
      "build help",
      ["tauri", "build", "--config", "src-tauri/tauri.conf.json", "--help"],
    ],
  ])(
    "validates Tauri %s configuration without parsing it as Cargo TOML",
    async (_name, args) => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-tauri-config-"));
      const binDir = path.join(directory, "bin");

      try {
        await mkdir(binDir);
        const { stdout: rustcInfo } = await execFile("rustc", ["-vV"]);
        const host = rustcInfo.match(/^host: (.+)$/m)?.[1];
        expect(host).toBeDefined();
        await writeExecutable(
          path.join(binDir, "rustc"),
          `#!/usr/bin/env bash\nprintf 'host: ${host}\\n'\n`,
        );
        await writeMockUname(binDir, host!);

        await execFile(
          "bash",
          [wrapperPath, "--native-only", "--tauri-cli", "--validate-only", ...args],
          {
            cwd: repoRoot,
            env: {
              ...process.env,
              PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            },
          },
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["long runner option", ["tauri", "--runner", "cargo", "build"]],
    ["clustered short runner", ["tauri", "-vrcargo", "build"]],
    ["split clustered short runner", ["tauri", "-vr", "cargo", "build"]],
  ])(
    "allows the default Cargo runner for a native Tauri build (%s)",
    async (_name, args) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "epikrise-native-cargo-runner-"),
      );
      const binDir = path.join(directory, "bin");

      try {
        await mkdir(binDir);
        const { stdout: rustcInfo } = await execFile("rustc", ["-vV"]);
        const host = rustcInfo.match(/^host: (.+)$/m)?.[1];
        expect(host).toBeDefined();
        await writeExecutable(
          path.join(binDir, "rustc"),
          `#!/usr/bin/env bash\nprintf 'host: ${host}\\n'\n`,
        );
        await writeMockUname(binDir, host!);

        await execFile(
          "bash",
          [wrapperPath, "--native-only", "--tauri-build", "--validate-only", ...args],
          {
            env: {
              ...process.env,
              PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            },
          },
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["build", "--tauri-build"],
    ["dev", "--tauri-dev"],
  ])(
    "forces Cargo runner over a Tauri configuration-defined %s runner",
    async (command, nativeMode) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "epikrise-native-cargo-runner-config-"),
      );
      const binDir = path.join(directory, "bin");
      const cargoHome = path.join(directory, "cargo-home");
      const argsLog = path.join(directory, "tauri-arguments.log");
      const tauriConfig = '{"build":{"runner":"cargo-xwin"}}';

      try {
        await mkdir(binDir);
        await mkdir(cargoHome);
        const { stdout: rustcInfo } = await execFile("rustc", ["-vV"]);
        const host = rustcInfo.match(/^host: (.+)$/m)?.[1];
        expect(host).toBeDefined();
        await writeExecutable(
          path.join(binDir, "rustc"),
          `#!/usr/bin/env bash\nprintf 'host: ${host}\\n'\n`,
        );
        await writeMockUname(binDir, host!);
        await writeExecutable(
          path.join(binDir, "tauri"),
          '#!/usr/bin/env bash\nprintf "%s\\0" "$@" > "$ARGS_LOG"\n',
        );

        await execFile(
          "bash",
          [
            wrapperPath,
            "--native-only",
            nativeMode,
            "tauri",
            command,
            "--config",
            tauriConfig,
          ],
          {
            cwd: repoRoot,
            env: {
              ...process.env,
              PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
              CARGO_HOME: cargoHome,
              ARGS_LOG: argsLog,
            },
          },
        );

        const forwardedArguments = (await readFile(argsLog, "utf8"))
          .split("\0")
          .slice(0, -1);
        expect(forwardedArguments).toContain(tauriConfig);
        expect(forwardedArguments.slice(-2)).toEqual(["--runner", "cargo"]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("forwards a matching native target to Cargo", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-native-target-"));
    const binDir = path.join(directory, "bin");
    const cargoLog = path.join(directory, "cargo.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: x86_64-unknown-linux-gnu\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "cargo"),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CARGO_LOG"\n',
      );
      await writeMockUname(binDir, "x86_64-unknown-linux-gnu");

      await execFile(
        "bash",
        [
          wrapperPath,
          "--native-only",
          "cargo",
          "--target",
          "x86_64-unknown-linux-gnu",
          "check",
        ],
        {
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            CARGO_LOG: cargoLog,
          },
        },
      );

      expect(await readFile(cargoLog, "utf8")).toBe(
        "--target x86_64-unknown-linux-gnu check\n",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["an explicit target", ["--target", "aarch64-unknown-linux-gnu"], undefined],
    ["CARGO_BUILD_TARGET", [], "aarch64-unknown-linux-gnu"],
  ])("rejects %s before invoking Cargo", async (_description, args, buildTarget) => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-native-target-"));
    const binDir = path.join(directory, "bin");
    const cargoLog = path.join(directory, "cargo.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: x86_64-unknown-linux-gnu\\n'\n",
      );
      await writeMockUname(binDir, "x86_64-unknown-linux-gnu");
      await writeExecutable(
        path.join(binDir, "cargo"),
        '#!/usr/bin/env bash\nprintf "called\\n" >> "$CARGO_LOG"\n',
      );

      await expect(
        execFile("bash", [wrapperPath, "--native-only", "cargo", ...args], {
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            CARGO_LOG: cargoLog,
            ...(buildTarget ? { CARGO_BUILD_TARGET: buildTarget } : {}),
          },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("does not match native host"),
      });
      await expect(readFile(cargoLog, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("native Cargo host architecture guard", () => {
  const wrapperPath = path.join(repoRoot, "scripts/with-cargo-host-target.sh");

  it("queries Windows native architecture rather than the emulated process architecture", async () => {
    const script = await readFile(
      path.join(repoRoot, "scripts/detect-windows-os-architecture.ps1"),
      "utf8",
    );
    const wrapper = await readFile(
      path.join(repoRoot, "scripts/detect-windows-os-architecture.sh"),
      "utf8",
    );

    expect(script).toContain("IsWow64Process2");
    expect(script).toContain('0x8664 { Write-Output "X64" }');
    expect(script).toContain('0xAA64 { Write-Output "Arm64" }');
    expect(wrapper).toContain("-ExecutionPolicy Bypass");
  });

  it("rejects an x64 toolchain on a native ARM64 Windows machine", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-os-arch-"));
    const binDir = path.join(directory, "bin");
    const cargoLog = path.join(directory, "cargo.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: x86_64-pc-windows-msvc\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "uname"),
        "#!/usr/bin/env bash\nprintf 'MINGW64_NT\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "powershell.exe"),
        "#!/usr/bin/env bash\nprintf 'Arm64\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "cargo"),
        '#!/usr/bin/env bash\nprintf "called\\n" >> "$CARGO_LOG"\n',
      );

      await expect(
        execFile("bash", [wrapperPath, "--native-only", "cargo", "check"], {
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            EPIKRISE_RUNNER_ARCH: "",
            PROCESSOR_ARCHITECTURE: "AMD64",
            PROCESSOR_ARCHITEW6432: "ARM64",
            VSCMD_ARG_HOST_ARCH: "x64",
            CARGO_LOG: cargoLog,
          },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          "does not match detected physical host windows/aarch64",
        ),
      });
      await expect(readFile(cargoLog, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("accepts a native ARM64 Windows host despite an emulated x64 process", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-windows-arm64-"));
    const binDir = path.join(directory, "bin");
    const cargoLog = path.join(directory, "cargo.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: aarch64-pc-windows-msvc\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "uname"),
        "#!/usr/bin/env bash\nprintf 'MINGW64_NT\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "powershell.exe"),
        "#!/usr/bin/env bash\nprintf 'Arm64\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "cargo"),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CARGO_LOG"\n',
      );

      await execFile("bash", [wrapperPath, "--native-only", "cargo", "check"], {
        env: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
          PROCESSOR_ARCHITECTURE: "AMD64",
          PROCESSOR_ARCHITEW6432: "ARM64",
          RUNNER_ARCH: "",
          CARGO_LOG: cargoLog,
        },
      });

      expect(await readFile(cargoLog, "utf8")).toBe("check\n");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses native PowerShell architecture instead of x64 process and MSVC hosts", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-windows-arm64-msvc-host-"),
    );
    const binDir = path.join(directory, "bin");
    const cargoLog = path.join(directory, "cargo.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: aarch64-pc-windows-msvc\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "uname"),
        "#!/usr/bin/env bash\nprintf 'MINGW64_NT\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "powershell.exe"),
        "#!/usr/bin/env bash\nprintf 'Arm64\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "cargo"),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CARGO_LOG"\n',
      );

      await execFile("bash", [wrapperPath, "--native-only", "cargo", "check"], {
        env: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
          PROCESSOR_ARCHITECTURE: "AMD64",
          PROCESSOR_ARCHITEW6432: "AMD64",
          VSCMD_ARG_HOST_ARCH: "x64",
          VSCMD_ARG_TGT_ARCH: "arm64",
          EPIKRISE_RUNNER_ARCH: "",
          RUNNER_ARCH: "",
          CARGO_LOG: cargoLog,
        },
      });

      expect(await readFile(cargoLog, "utf8")).toBe("check\n");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects an ARM64 Rust host when physical Windows architecture is x64", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-windows-x64-physical-host-"),
    );
    const binDir = path.join(directory, "bin");
    const cargoLog = path.join(directory, "cargo.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: aarch64-pc-windows-msvc\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "uname"),
        "#!/usr/bin/env bash\nprintf 'MINGW64_NT\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "powershell.exe"),
        "#!/usr/bin/env bash\nprintf 'X64\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "cargo"),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CARGO_LOG"\n',
      );

      await expect(
        execFile("bash", [wrapperPath, "--native-only", "cargo", "check"], {
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            PROCESSOR_ARCHITECTURE: "AMD64",
            PROCESSOR_ARCHITEW6432: "AMD64",
            VSCMD_ARG_HOST_ARCH: "arm64",
            VSCMD_ARG_TGT_ARCH: "arm64",
            EPIKRISE_RUNNER_ARCH: "",
            RUNNER_ARCH: "",
            CARGO_LOG: cargoLog,
          },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          "does not match detected physical host windows/x86_64",
        ),
      });
      await expect(readFile(cargoLog, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed when PowerShell cannot report physical Windows architecture", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "epikrise-windows-arm64-fallback-"),
    );
    const binDir = path.join(directory, "bin");
    const cargoLog = path.join(directory, "cargo.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: aarch64-pc-windows-msvc\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "uname"),
        "#!/usr/bin/env bash\nprintf 'MINGW64_NT\\n'\n",
      );
      await writeExecutable(
        path.join(binDir, "powershell.exe"),
        "#!/usr/bin/env bash\nexit 0\n",
      );
      await writeExecutable(
        path.join(binDir, "cargo"),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CARGO_LOG"\n',
      );

      await expect(
        execFile("bash", [wrapperPath, "--native-only", "cargo", "check"], {
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            PROCESSOR_ARCHITECTURE: "ARM64",
            PROCESSOR_ARCHITEW6432: "",
            RUNNER_ARCH: "",
            CARGO_LOG: cargoLog,
          },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          "Could not determine physical Windows OS architecture",
        ),
      });
      await expect(readFile(cargoLog, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a Rust host triple that differs from physical architecture", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-physical-host-"));
    const binDir = path.join(directory, "bin");
    const cargoLog = path.join(directory, "cargo.log");

    try {
      await mkdir(binDir);
      await writeExecutable(
        path.join(binDir, "rustc"),
        "#!/usr/bin/env bash\nprintf 'host: x86_64-unknown-linux-gnu\\n'\n",
      );
      await writeMockUname(binDir, "x86_64-unknown-linux-gnu", "aarch64");
      await writeExecutable(
        path.join(binDir, "cargo"),
        '#!/usr/bin/env bash\nprintf "called\\n" >> "$CARGO_LOG"\n',
      );

      await expect(
        execFile("bash", [wrapperPath, "--native-only", "cargo", "check"], {
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
            PROCESSOR_ARCHITEW6432: "",
            PROCESSOR_ARCHITECTURE: "",
            CARGO_LOG: cargoLog,
          },
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("does not match detected physical host"),
      });
      await expect(readFile(cargoLog, "utf8")).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

async function createWindowsOcrFixture(
  directory: string,
  expectedChecksum: string,
  options: {
    mockChecksumCommand?: boolean;
    reportTessdataParent?: boolean;
    reportInvalidTessdataPath?: boolean;
    partialReportedParent?: boolean;
    packageName?: string;
    packageMetadataAvailable?: boolean;
    installTesseract?: boolean;
    targetTriple?: string;
  } = {},
) {
  const {
    mockChecksumCommand = true,
    reportTessdataParent = false,
    reportInvalidTessdataPath = false,
    partialReportedParent = false,
    packageName = "tesseract-ocr-deu",
    packageMetadataAvailable = true,
    installTesseract = true,
    targetTriple = windowsOcrTargets[0].target,
  } = options;
  const binDir = path.join(directory, "bin");
  const tessdataRoot = path.join(directory, "tessdata");
  const tessdataDir = reportTessdataParent
    ? path.join(tessdataRoot, "tessdata")
    : tessdataRoot;
  let reportedTessdataDir = tessdataDir;
  if (reportTessdataParent) reportedTessdataDir = tessdataRoot;
  if (reportInvalidTessdataPath) {
    reportedTessdataDir = path.join(directory, "missing-tessdata");
  }
  const resourceDir = path.join(directory, "resources");
  const binaryDir = path.join(directory, "binaries");
  const cacheRoot = path.join(directory, "cache");
  const curlLog = path.join(directory, "curl.log");
  const dpkgLog = path.join(directory, "dpkg.log");
  const tarLog = path.join(directory, "tar.log");
  const tesseractLog = path.join(directory, "tesseract.log");
  const pdfiumFixturePath = path.join(directory, "pdfium.fixture");
  const tesseractFixturePath = path.join(directory, "tesseract.fixture");
  const builderPath = path.join(directory, "build-ocr.sh");
  const builderContextLog = path.join(directory, "builder-context.log");
  await Promise.all([
    mkdir(binDir, { recursive: true }),
    mkdir(tessdataDir, { recursive: true }),
  ]);
  await writeMockUname(binDir, "x86_64-unknown-linux-gnu");
  await writeExecutable(
    path.join(binDir, "rustc"),
    "#!/usr/bin/env bash\nprintf 'host: x86_64-unknown-linux-gnu\\n'\n",
  );
  for (const language of ["deu", "eng", "fra", "ita", "spa"]) {
    await writeFile(
      path.join(tessdataDir, `${language}.traineddata`),
      language,
      "utf8",
    );
  }
  await writeFile(pdfiumFixturePath, createBinaryHeader(targetTriple));
  await writeFile(tesseractFixturePath, createBinaryHeader(targetTriple));
  if (partialReportedParent) {
    await writeFile(path.join(tessdataRoot, "deu.traineddata"), "parent-deu", "utf8");
  }
  if (installTesseract) {
    await writeExecutable(
      path.join(binDir, "tesseract"),
      '#!/usr/bin/env bash\nprintf \'Tesseract wrapper: List of available languages in "%s":\\n\' "$TESSDATA_DIR"\n',
    );
  } else {
    await writeExecutable(
      path.join(binDir, "tesseract"),
      '#!/usr/bin/env bash\nprintf "called\\n" >> "$TESSERACT_LOG"\nexit 127\n',
    );
  }
  if (reportInvalidTessdataPath) {
    await writeExecutable(
      path.join(binDir, "dpkg-query"),
      [
        "#!/usr/bin/env bash",
        'printf "%s\\n" "$2" >> "$DPKG_LOG"',
        'if [[ "$TESSDATA_PACKAGE_METADATA_AVAILABLE" != "true" ]]; then exit 1; fi',
        'if [[ "$2" == "$TESSDATA_PACKAGE_NAME" ]]; then',
        "  for language in deu eng fra ita spa; do",
        '    printf "%s\\n" "$TESSDATA_PACKAGE_DIR/$language.traineddata"',
        "  done",
        "else",
        "  exit 1",
        "fi",
        "",
      ].join("\n"),
    );
  }
  await writeExecutable(
    path.join(binDir, "curl"),
    [
      "#!/usr/bin/env bash",
      'output=""',
      'url=""',
      "while [[ $# -gt 0 ]]; do",
      '  if [[ "$1" == "-o" ]]; then output="$2"; shift 2; else url="$1"; shift; fi',
      "done",
      'printf "%s\\n" "$url" >> "$CURL_LOG"',
      'printf "fake pdfium archive" > "$output"',
      "",
    ].join("\n"),
  );
  await writeExecutable(
    path.join(binDir, "tar"),
    [
      "#!/usr/bin/env bash",
      'destination=""',
      'member=""',
      "while [[ $# -gt 0 ]]; do",
      '  if [[ "$1" == "-C" ]]; then destination="$2"; shift 2; else member="$1"; shift; fi',
      "done",
      'mkdir -p "$destination/$(dirname "$member")"',
      'cp "$PDFIUM_FIXTURE_PATH" "$destination/$member"',
      'printf "%s" "$member" > "$TAR_LOG"',
      "",
    ].join("\n"),
  );
  if (mockChecksumCommand) {
    await writeExecutable(
      path.join(binDir, "sha256sum"),
      '#!/usr/bin/env bash\nprintf "%s  %s\\n" "$EXPECTED_CHECKSUM" "$1"\n',
    );
    await writeExecutable(
      path.join(binDir, "shasum"),
      '#!/usr/bin/env bash\nprintf "%s  %s\\n" "$EXPECTED_CHECKSUM" "$2"\n',
    );
  }
  await writeExecutable(
    builderPath,
    [
      "#!/usr/bin/env bash",
      'printf "%s|%s|%s\\n" "$EPIKRISE_WINDOWS_CROSS_BUILD_PACKAGE" "$EPIKRISE_WINDOWS_HOST_ARCH" "$EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD" >> "$BUILDER_CONTEXT_LOG"',
      'mkdir -p "$EPIKRISE_OCR_BINARY_DIR"',
      'cp "$TESSERACT_FIXTURE_PATH" "$EPIKRISE_OCR_BINARY_DIR/tesseract-$1.exe"',
      "",
    ].join("\n"),
  );

  return {
    binDir,
    builderPath,
    cacheRoot,
    curlLog,
    dpkgLog,
    resourceDir,
    binaryDir,
    builderContextLog,
    tarLog,
    pdfiumFixturePath,
    tesseractFixturePath,
    tessdataDir,
    environment: {
      ...clearCiEnvironment({ ...process.env }),
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      TESSDATA_DIR: reportedTessdataDir,
      TESSDATA_PACKAGE_NAME: packageName,
      TESSDATA_PACKAGE_DIR: tessdataDir,
      TESSDATA_PACKAGE_METADATA_AVAILABLE: String(packageMetadataAvailable),
      EXPECTED_CHECKSUM: expectedChecksum,
      CURL_LOG: curlLog,
      DPKG_LOG: dpkgLog,
      TAR_LOG: tarLog,
      PDFIUM_FIXTURE_PATH: pdfiumFixturePath,
      TESSERACT_FIXTURE_PATH: tesseractFixturePath,
      TESSERACT_LOG: tesseractLog,
      EPIKRISE_OCR_RESOURCE_DIR: resourceDir,
      EPIKRISE_OCR_BINARY_DIR: binaryDir,
      EPIKRISE_WINDOWS_OCR_CACHE: cacheRoot,
      EPIKRISE_WINDOWS_OCR_BUILDER: builderPath,
      EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD: "true",
      EPIKRISE_WINDOWS_CROSS_BUILD_PACKAGE: "nsis",
      EPIKRISE_WINDOWS_HOST_ARCH: "x86_64",
      BUILDER_CONTEXT_LOG: builderContextLog,
    },
  };
}

describe("frontend test harness", () => {
  it("executes Vitest with the project configuration", () => {
    expect(true).toBe(true);
  });

  it("converts a text prompt into a TOML template", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-template-"));
    const inputPath = path.join(directory, "prompt.txt");
    const outputPath = path.join(directory, "converted.epitpl");
    const scriptPath = fileURLToPath(
      new URL("../scripts/convert-prompt.mjs", import.meta.url),
    );

    try {
      await writeFile(inputPath, "Synthetic test prompt", "utf8");
      await execFile(process.execPath, [scriptPath, inputPath, outputPath]);

      const template = TOML.parse(await readFile(outputPath, "utf8"));
      expect(template.system_prompt).toBe("Synthetic test prompt");
      expect(template.sections).toHaveLength(1);
      expect(template.schema_version).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("assigns unique template IDs across conversions", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-template-"));
    const inputPath = path.join(directory, "prompt.txt");
    const scriptPath = fileURLToPath(
      new URL("../scripts/convert-prompt.mjs", import.meta.url),
    );
    const convert = async (outputName: string, extraArgs: string[] = []) => {
      const outputPath = path.join(directory, outputName);
      await execFile(process.execPath, [
        scriptPath,
        inputPath,
        outputPath,
        ...extraArgs,
      ]);
      return TOML.parse(await readFile(outputPath, "utf8")) as unknown as {
        metadata: { name: string; id: string };
      };
    };

    try {
      await writeFile(inputPath, "Synthetic test prompt", "utf8");

      const firstDefault = await convert("first-default.epitpl");
      const secondDefault = await convert("second-default.epitpl");
      expect(firstDefault.metadata.name).toBe("Imported clinical prompt");
      expect(secondDefault.metadata.name).toBe("Imported clinical prompt");
      expect(firstDefault.metadata.id).not.toBe(secondDefault.metadata.id);

      const firstNamed = await convert("first-named.epitpl", ["--name", "Shared Name"]);
      const secondNamed = await convert("second-named.epitpl", [
        "--name",
        "Shared Name",
      ]);
      expect(firstNamed.metadata.name).toBe("Shared Name");
      expect(secondNamed.metadata.name).toBe("Shared Name");
      expect(firstNamed.metadata.id).not.toBe(secondNamed.metadata.id);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects whitespace-only template names without writing output", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-template-"));
    const inputPath = path.join(directory, "prompt.txt");
    const outputPath = path.join(directory, "converted.epitpl");
    const nextLineOutputPath = path.join(directory, "converted-next-line.epitpl");
    const scriptPath = fileURLToPath(
      new URL("../scripts/convert-prompt.mjs", import.meta.url),
    );

    try {
      await writeFile(inputPath, "Synthetic test prompt", "utf8");
      await expect(
        execFile(process.execPath, [
          scriptPath,
          inputPath,
          outputPath,
          "--name",
          " \t ",
        ]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("Template names must not be blank"),
      });
      await expect(lstat(outputPath)).rejects.toThrow();

      await expect(
        execFile(process.execPath, [
          scriptPath,
          inputPath,
          nextLineOutputPath,
          "--name",
          "\u0085",
        ]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("Template names must not be blank"),
      });
      await expect(lstat(nextLineOutputPath)).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects prompts containing MiniJinja comments", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "epikrise-template-"));
    const inputPath = path.join(directory, "prompt.txt");
    const outputPath = path.join(directory, "converted.epitpl");
    const scriptPath = fileURLToPath(
      new URL("../scripts/convert-prompt.mjs", import.meta.url),
    );

    try {
      await writeFile(inputPath, "Note {# trimmed at render #} text", "utf8");
      await expect(
        execFile(process.execPath, [scriptPath, inputPath, outputPath]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          "Template expressions, statements, and comments are not supported",
        ),
      });
      await expect(lstat(outputPath)).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

if (process.platform !== "win32") {
  describe("Native OCR dependency downloads", () => {
    it("disables the incompatible GCC ARM dot-product path idempotently", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-neon-"));
      try {
        const script = await readFile(
          path.join(repoRoot, "scripts/build-native-ocr.sh"),
          "utf8",
        );
        const patchFunction = script.match(
          /^disable_gcc_neon_dotprod\(\) \{[\s\S]*?^\}/m,
        );
        if (!patchFunction) throw new Error("Missing GCC NEON compatibility patch");
        const source = path.join(directory, "src/arch");
        const sourceFile = path.join(source, "intsimdmatrixneon.cpp");
        await mkdir(source, { recursive: true });
        await writeFile(sourceFile, "#    if __GNUC__ >= 10\n");
        const runner = path.join(directory, "patch.sh");
        await writeFile(
          runner,
          [
            "#!/usr/bin/env bash",
            "set -euo pipefail",
            patchFunction[0],
            'disable_gcc_neon_dotprod "$1"',
            "",
          ].join("\n"),
        );
        await execFile("bash", [runner, directory]);
        const patched = await readFile(sourceFile, "utf8");
        expect(patched).toContain("#    if 0");
        await execFile("bash", [runner, directory]);
        expect(await readFile(sourceFile, "utf8")).toBe(patched);
        await writeFile(sourceFile, "unexpected source\n");
        await expect(execFile("bash", [runner, directory])).rejects.toMatchObject({
          stderr: expect.stringContaining("Unexpected Tesseract GCC NEON condition"),
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("builds and installs zlib without building its shared library", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-zlib-build-"));
      try {
        const script = await readFile(
          path.join(repoRoot, "scripts/build-native-ocr.sh"),
          "utf8",
        );
        const buildFunction = script.match(/^build_and_install\(\) \{[\s\S]*?^\}/m);
        if (!buildFunction) throw new Error("Missing OCR build function");
        const source = path.join(directory, "zlib-1.3.1");
        const buildDir = path.join(directory, "build");
        const prefix = path.join(directory, "install");
        await mkdir(source);
        await writeFile(
          path.join(source, "z.c"),
          "int zlib_fixture(void) { return 0; }\n",
        );
        await writeFile(
          path.join(source, "CMakeLists.txt"),
          [
            "cmake_minimum_required(VERSION 3.10)",
            "project(ZlibFixture C)",
            "add_library(zlib SHARED z.c)",
            "add_library(zlibstatic STATIC z.c)",
            "set_target_properties(zlib zlibstatic PROPERTIES OUTPUT_NAME z)",
            "install(FILES z.c DESTINATION include)",
            "",
          ].join("\n"),
        );
        const runner = path.join(directory, "build.sh");
        await writeFile(
          runner,
          [
            "#!/usr/bin/env bash",
            "set -euo pipefail",
            'build_dir="$1"',
            'prefix="$2"',
            'cmake_args=("-DCMAKE_INSTALL_PREFIX=$prefix")',
            buildFunction[0],
            'build_and_install zlib "$3"',
            "",
          ].join("\n"),
        );
        await execFile("bash", [runner, buildDir, prefix, source]);
        await expect(lstat(path.join(prefix, "lib", "libz.a"))).resolves.toBeDefined();
        await expect(lstat(path.join(prefix, "include", "z.c"))).resolves.toBeDefined();
        const buildFiles = await readdir(path.join(buildDir, "zlib", "zlib-1.3.1"));
        expect(buildFiles.filter((file) => /^libz\.(so|dylib)/.test(file))).toEqual([]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it.each([
      "build-native-ocr.sh",
      "build-native-windows-ocr.sh",
      "build-windows-ocr.sh",
    ])(
      "configures source upgrades with an existing CMake cache in %s",
      async (scriptName) => {
        const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-cache-"));
        try {
          const script = await readFile(
            path.join(repoRoot, "scripts", scriptName),
            "utf8",
          );
          const buildFunction = script.match(/^build_and_install\(\) \{[\s\S]*?^\}/m);
          if (!buildFunction) throw new Error("Missing OCR build function");
          const buildDir = path.join(directory, "build cache");
          const prefix = path.join(directory, "install");
          const sources = ["1.85.0", "1.87.0"].map((version) =>
            path.join(directory, "source cache", `leptonica-${version}`),
          );
          for (const [index, source] of sources.entries()) {
            await mkdir(source, { recursive: true });
            await writeFile(
              path.join(source, "CMakeLists.txt"),
              [
                "cmake_minimum_required(VERSION 3.10)",
                "project(OcrCacheFixture LANGUAGES NONE)",
                `install(FILES "\${CMAKE_CURRENT_SOURCE_DIR}/version.txt" DESTINATION share RENAME version-${index}.txt)`,
                "",
              ].join("\n"),
            );
            await writeFile(path.join(source, "version.txt"), String(index));
          }
          const legacyBuildDir = path.join(buildDir, "leptonica");
          await execFile("cmake", ["-S", sources[0], "-B", legacyBuildDir]);
          const legacyCache = await readFile(
            path.join(legacyBuildDir, "CMakeCache.txt"),
            "utf8",
          );
          const runner = path.join(directory, "build.sh");
          await writeFile(
            runner,
            [
              "#!/usr/bin/env bash",
              "set -euo pipefail",
              'build_dir="$1"',
              'prefix="$2"',
              'cmake_args=("-DCMAKE_INSTALL_PREFIX=$prefix")',
              'cross_args=("${cmake_args[@]}")',
              buildFunction[0],
              'build_and_install leptonica "$3"',
              "",
            ].join("\n"),
          );
          for (const index of [0, 1, 1, 0]) {
            await execFile("bash", [runner, buildDir, prefix, sources[index]]);
            expect(
              await readFile(path.join(prefix, `share/version-${index}.txt`), "utf8"),
            ).toBe(String(index));
          }
          expect(
            await readFile(path.join(legacyBuildDir, "CMakeCache.txt"), "utf8"),
          ).toBe(legacyCache);
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );

    it("uses the same verified Leptonica release in every OCR build path", async () => {
      const scriptNames = [
        "build-native-ocr.sh",
        "build-native-windows-ocr.sh",
        "build-windows-ocr.sh",
      ];
      const sources = await Promise.all(
        scriptNames.map((name) =>
          readFile(path.join(repoRoot, "scripts", name), "utf8"),
        ),
      );
      const pins = sources.map((source) => ({
        archive: source.match(/^lept_archive="([^"]+)"$/m)?.[1],
        checksum: source.match(/^lept_sha256="([^"]+)"$/m)?.[1],
        urlVersion: source.match(
          /leptonica\/archive\/refs\/tags\/([^/]+)\.tar\.gz/,
        )?.[1],
        sourceVersion: source.match(
          /extract_source "\$lept_archive_path" "leptonica-([^"]+)"/,
        )?.[1],
      }));

      expect(pins[0]).toMatchObject({
        archive: "leptonica-1.87.0.tar.gz",
        checksum: "fa2b40c5caea96d1bb93a97486262aed8731b69ce25a84a6bf5d25323e33f631",
        urlVersion: "1.87.0",
        sourceVersion: "1.87.0",
      });
      expect(pins).toEqual([pins[0], pins[0], pins[0]]);
    });

    it.each([true, false])(
      "uses the verified zlib mirror only when its checksum matches: %s",
      async (validMirror) => {
        const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-zlib-"));
        const binDir = path.join(directory, "bin");
        const cacheDir = path.join(directory, "cache");
        const curlLog = path.join(directory, "curl.log");
        try {
          await mkdir(binDir);
          await writeExecutable(
            path.join(binDir, "rustc"),
            "#!/usr/bin/env bash\nprintf 'host: x86_64-unknown-linux-gnu\\n'\n",
          );
          for (const tool of ["cmake", "ninja", "tar"]) {
            await writeExecutable(
              path.join(binDir, tool),
              "#!/usr/bin/env bash\nexit 0\n",
            );
          }
          await writeExecutable(
            path.join(binDir, "curl"),
            [
              "#!/usr/bin/env bash",
              "while [[ $# -gt 0 ]]; do",
              '  case "$1" in https://*) url="$1"; shift ;; -o) output="$2"; shift 2 ;; *) shift ;; esac',
              "done",
              'printf "%s\\n" "$url" >> "$CURL_LOG"',
              'case "$url" in',
              '  https://zlib.net/*) printf "invalid" > "$output" ;;',
              '  https://github.com/madler/zlib/*) printf "%s" "$MIRROR_CONTENT" > "$output" ;;',
              "  *) exit 22 ;;",
              "esac",
              "",
            ].join("\n"),
          );
          await writeExecutable(
            path.join(binDir, "sha256sum"),
            [
              "#!/usr/bin/env bash",
              'if [[ "$(cat "$1")" == "valid" ]]; then',
              '  printf "9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23  %s\\n" "$1"',
              "else",
              '  printf "invalid  %s\\n" "$1"',
              "fi",
              "",
            ].join("\n"),
          );

          const result = await execFile(
            "bash",
            [
              path.join(repoRoot, "scripts/build-native-ocr.sh"),
              "x86_64-unknown-linux-gnu",
            ],
            {
              env: {
                ...process.env,
                PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
                EPIKRISE_NATIVE_OCR_CACHE: cacheDir,
                CURL_LOG: curlLog,
                MIRROR_CONTENT: validMirror ? "valid" : "invalid",
              },
            },
          ).then(
            () => {
              throw new Error("Expected the mocked download to fail");
            },
            (error: { stderr: string }) => error,
          );
          expect(result.stderr).toContain("SHA-256 mismatch for zlib-1.3.1.tar.gz");
          const urls = await readFile(curlLog, "utf8");
          expect(urls).toContain("https://zlib.net/fossils/zlib-1.3.1.tar.gz");
          expect(urls).toContain(
            "https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz",
          );
          const archive = path.join(cacheDir, "downloads", "zlib-1.3.1.tar.gz");
          if (validMirror) {
            expect(await readFile(archive, "utf8")).toBe("valid");
            expect(result.stderr).toContain(
              "Download failed for libpng-v1.6.50.tar.gz",
            );
          } else {
            await expect(lstat(archive)).rejects.toThrow();
            expect(urls).not.toContain("glennrp/libpng");
          }
          await expect(lstat(`${archive}.part`)).rejects.toThrow();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );
  });

  describe("Windows OCR preparation", () => {
    const prepareScript = path.join(repoRoot, "scripts/prepare-ocr.sh");

    it("rejects direct cross-target preparation without approved context before downloads", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-context-"));
      try {
        const fixture = await createWindowsOcrFixture(
          directory,
          windowsOcrTargets[0].checksum,
        );
        const environment = clearCiEnvironment({ ...fixture.environment });
        delete environment.EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD;
        delete environment.EPIKRISE_WINDOWS_CROSS_BUILD_PACKAGE;

        await expect(
          execFile("bash", [prepareScript, "--target", windowsOcrTargets[0].target], {
            cwd: repoRoot,
            env: environment,
          }),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining("explicitly opted-in manual NSIS build"),
        });
        await expect(readFile(fixture.curlLog, "utf8")).rejects.toThrow();
        await expect(readFile(fixture.builderContextLog, "utf8")).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it.each(["yes", "YES", "On", "tRuE", "1"])(
      "rejects CI=%s from direct OCR preparation before downloads",
      async (ciValue) => {
        const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-ci-"));
        try {
          const fixture = await createWindowsOcrFixture(
            directory,
            windowsOcrTargets[0].checksum,
          );
          await expect(
            execFile("bash", [prepareScript, "--target", windowsOcrTargets[0].target], {
              cwd: repoRoot,
              env: {
                ...fixture.environment,
                CI: ciValue,
                EPIKRISE_ALLOW_LINUX_WINDOWS_CROSS_BUILD: "true",
                EPIKRISE_WINDOWS_CROSS_BUILD_PACKAGE: "nsis",
                EPIKRISE_WINDOWS_HOST_ARCH: "x86_64",
              },
            }),
          ).rejects.toMatchObject({
            stderr: expect.stringContaining("cannot run in CI"),
          });
          await expect(readFile(fixture.curlLog, "utf8")).rejects.toThrow();
          await expect(readFile(fixture.builderContextLog, "utf8")).rejects.toThrow();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );

    for (const targetCase of windowsOcrTargets) {
      it(`stages the matching PDFium and Tesseract for ${targetCase.target}`, async () => {
        const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-"));
        try {
          const fixture = await createWindowsOcrFixture(
            directory,
            targetCase.checksum,
            {
              targetTriple: targetCase.target,
            },
          );
          await execFile("bash", [prepareScript, "--target", targetCase.target], {
            cwd: repoRoot,
            env: fixture.environment,
          });

          expect(await readFile(fixture.tarLog, "utf8")).toBe("bin/pdfium.dll");

          expect(
            await readFile(path.join(fixture.resourceDir, "pdfium/pdfium.dll")),
          ).toEqual(await readFile(fixture.pdfiumFixturePath));
          expect(
            await readFile(
              path.join(fixture.resourceDir, "tessdata/deu.traineddata"),
              "utf8",
            ),
          ).toBe("deu");
          expect(
            await readFile(
              path.join(fixture.resourceDir, "tessdata/eng.traineddata"),
              "utf8",
            ),
          ).toBe("eng");
          for (const language of ["fra", "ita", "spa"]) {
            expect(
              await readFile(
                path.join(fixture.resourceDir, `tessdata/${language}.traineddata`),
                "utf8",
              ),
            ).toBe(language);
          }
          expect(
            await readFile(
              path.join(fixture.binaryDir, `tesseract-${targetCase.target}.exe`),
            ),
          ).toEqual(await readFile(fixture.tesseractFixturePath));
          expect(await readFile(fixture.curlLog, "utf8")).toContain(targetCase.archive);
          expect(await readFile(fixture.builderContextLog, "utf8")).toContain(
            "nsis|x86_64|true",
          );
          expect(
            await readFile(
              path.join(
                fixture.cacheRoot,
                "pdfium",
                targetCase.target,
                targetCase.archive,
              ),
              "utf8",
            ),
          ).toBe("fake pdfium archive");
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });
    }

    it("rejects PDFium with the wrong architecture before building Tesseract", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-pdfium-arch-"));
      try {
        const fixture = await createWindowsOcrFixture(
          directory,
          windowsOcrTargets[1].checksum,
        );
        await expect(
          execFile("bash", [prepareScript, "--target", windowsOcrTargets[1].target], {
            cwd: repoRoot,
            env: fixture.environment,
          }),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining("expects PE arm64; found PE x86_64"),
        });
        await expect(
          readFile(
            path.join(fixture.binaryDir, "tesseract-aarch64-pc-windows-msvc.exe"),
          ),
        ).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("uses explicit language data without invoking Tesseract", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise ocr tessdata "));
      try {
        const fixture = await createWindowsOcrFixture(
          directory,
          windowsOcrTargets[0].checksum,
          { installTesseract: false },
        );
        const windowsTessdataPath = "C:\\Clinical Data\\tessdata";
        await writeExecutable(
          path.join(fixture.binDir, "cygpath"),
          '#!/usr/bin/env bash\nprintf "%s\\n" "$TESSDATA_POSIX_PATH"\n',
        );
        await execFile(
          "bash",
          [prepareScript, "--target", windowsOcrTargets[0].target],
          {
            cwd: repoRoot,
            env: {
              ...fixture.environment,
              EPIKRISE_TESSDATA_DIR: windowsTessdataPath,
              TESSDATA_POSIX_PATH: fixture.tessdataDir,
            },
          },
        );

        expect(
          await readFile(
            path.join(fixture.resourceDir, "tessdata/deu.traineddata"),
            "utf8",
          ),
        ).toBe("deu");
        expect(
          await readFile(
            path.join(fixture.resourceDir, "tessdata/eng.traineddata"),
            "utf8",
          ),
        ).toBe("eng");
        await expect(
          readFile(path.join(directory, "tesseract.log"), "utf8"),
        ).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("selects the native MSVC builder for a matching Windows host", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-native-win-"));
      try {
        const fixture = await createWindowsOcrFixture(
          directory,
          windowsOcrTargets[0].checksum,
        );
        const nativeBuilderPath = path.join(directory, "build-native-ocr.sh");
        const nativeBuilderLog = path.join(directory, "native-builder.log");
        await writeExecutable(
          path.join(fixture.binDir, "rustc"),
          "#!/usr/bin/env bash\nprintf 'host: x86_64-pc-windows-msvc\\n'\n",
        );
        await writeExecutable(
          nativeBuilderPath,
          [
            "#!/usr/bin/env bash",
            'printf "%s\\n" "$1" > "$NATIVE_BUILDER_LOG"',
            'mkdir -p "$EPIKRISE_OCR_BINARY_DIR"',
            'cp "$TESSERACT_FIXTURE_PATH" "$EPIKRISE_OCR_BINARY_DIR/tesseract-$1.exe"',
            "",
          ].join("\n"),
        );

        await execFile(
          "bash",
          [prepareScript, "--target", windowsOcrTargets[0].target],
          {
            cwd: repoRoot,
            env: {
              ...fixture.environment,
              EPIKRISE_NATIVE_WINDOWS_OCR_BUILDER: nativeBuilderPath,
              NATIVE_BUILDER_LOG: nativeBuilderLog,
            },
          },
        );

        expect(await readFile(nativeBuilderLog, "utf8")).toBe(
          "x86_64-pc-windows-msvc\n",
        );
        expect(
          await readFile(
            path.join(fixture.binaryDir, "tesseract-x86_64-pc-windows-msvc.exe"),
          ),
        ).toEqual(await readFile(fixture.tesseractFixturePath));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("rejects a non-Windows host before downloading native MSVC dependencies", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-msvc-host-"));
      const binDir = path.join(directory, "bin");
      const curlLog = path.join(directory, "curl.log");
      try {
        await mkdir(binDir);
        await writeExecutable(
          path.join(binDir, "curl"),
          '#!/usr/bin/env bash\nprintf "called\\n" >> "$CURL_LOG"\nexit 1\n',
        );

        await expect(
          execFile(
            "bash",
            [
              path.join(repoRoot, "scripts/build-native-windows-ocr.sh"),
              windowsOcrTargets[0].target,
            ],
            {
              env: {
                ...process.env,
                PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
                CURL_LOG: curlLog,
                EPIKRISE_NATIVE_WINDOWS_OCR_CACHE: path.join(directory, "cache"),
              },
            },
          ),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining("require a physical Windows host"),
        });
        await expect(readFile(curlLog, "utf8")).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("separates native MSVC caches by toolset version and target", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-msvc-cache-"));
      const binDir = path.join(directory, "bin");
      const cacheRoot = path.join(directory, "cache");
      const curlLog = path.join(directory, "curl.log");
      const target = "x86_64-pc-windows-msvc";
      try {
        await mkdir(binDir);
        await writeExecutable(
          path.join(binDir, "uname"),
          "#!/usr/bin/env bash\nprintf 'MINGW64_NT\\n'\n",
        );
        await writeExecutable(
          path.join(binDir, "powershell.exe"),
          "#!/usr/bin/env bash\nprintf 'X64\\n'\n",
        );
        await writeExecutable(
          path.join(binDir, "rustc"),
          `#!/usr/bin/env bash\nprintf 'host: ${target}\\n'\n`,
        );
        for (const tool of ["cmake", "ninja", "cl", "dumpbin", "tar", "rg"]) {
          await writeExecutable(
            path.join(binDir, tool),
            "#!/usr/bin/env bash\nexit 0\n",
          );
        }
        await writeExecutable(
          path.join(binDir, "cygpath"),
          '#!/usr/bin/env bash\nprintf "%s\\n" "$2"\n',
        );
        await writeExecutable(
          path.join(binDir, "curl"),
          '#!/usr/bin/env bash\nprintf "called\\n" >> "$CURL_LOG"\nwhile [[ $# -gt 0 ]]; do if [[ "$1" == "-o" ]]; then shift; printf "invalid archive" > "$1"; exit 0; fi; shift; done\nexit 2\n',
        );

        await expect(
          execFile(
            "bash",
            [path.join(repoRoot, "scripts/build-native-windows-ocr.sh"), target],
            {
              env: {
                ...process.env,
                PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
                VSCMD_ARG_TGT_ARCH: "x64",
                VSCMD_ARG_HOST_ARCH: "x64",
                VCToolsVersion: "14.44.35207",
                CURL_LOG: curlLog,
                EPIKRISE_NATIVE_WINDOWS_OCR_CACHE: cacheRoot,
              },
            },
          ),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining("SHA-256 mismatch for zlib-1.3.1.tar.gz."),
        });

        expect(
          await readdir(path.join(cacheRoot, "build", "msvc-14.44.35207-x64", target)),
        ).toEqual([]);
        expect(
          await readdir(
            path.join(cacheRoot, "install", "msvc-14.44.35207-x64", target),
          ),
        ).toEqual([]);
        await expect(readdir(path.join(cacheRoot, "build", target))).rejects.toThrow();
        expect(await readFile(curlLog, "utf8")).toBe("called\ncalled\n");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("resolves prefixed language-list output in a reported tessdata subdirectory", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-prefix-"));
      try {
        const fixture = await createWindowsOcrFixture(
          directory,
          windowsOcrTargets[0].checksum,
          {
            reportTessdataParent: true,
          },
        );
        await execFile(
          "bash",
          [
            path.join(repoRoot, "scripts/prepare-ocr.sh"),
            "--target",
            windowsOcrTargets[0].target,
          ],
          { cwd: repoRoot, env: fixture.environment },
        );

        expect(
          await readFile(
            path.join(fixture.resourceDir, "tessdata/deu.traineddata"),
            "utf8",
          ),
        ).toBe("deu");
        expect(
          await readFile(
            path.join(fixture.resourceDir, "tessdata/eng.traineddata"),
            "utf8",
          ),
        ).toBe("eng");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("uses a complete child when the reported parent has only German data", async () => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "epikrise-ocr-partial-parent-"),
      );
      try {
        const fixture = await createWindowsOcrFixture(
          directory,
          windowsOcrTargets[0].checksum,
          {
            reportTessdataParent: true,
            partialReportedParent: true,
          },
        );
        await execFile(
          "bash",
          [
            path.join(repoRoot, "scripts/prepare-ocr.sh"),
            "--target",
            windowsOcrTargets[0].target,
          ],
          { cwd: repoRoot, env: fixture.environment },
        );

        expect(
          await readFile(
            path.join(fixture.resourceDir, "tessdata/deu.traineddata"),
            "utf8",
          ),
        ).toBe("deu");
        expect(
          await readFile(
            path.join(fixture.resourceDir, "tessdata/eng.traineddata"),
            "utf8",
          ),
        ).toBe("eng");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("uses Debian package metadata when Tesseract reports no language data", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-dpkg-"));
      try {
        const fixture = await createWindowsOcrFixture(
          directory,
          windowsOcrTargets[0].checksum,
          {
            reportInvalidTessdataPath: true,
            packageName: "tesseract-ocr-eng",
          },
        );
        await execFile(
          "bash",
          [
            path.join(repoRoot, "scripts/prepare-ocr.sh"),
            "--target",
            windowsOcrTargets[0].target,
          ],
          { cwd: repoRoot, env: fixture.environment },
        );

        expect(
          await readFile(
            path.join(fixture.resourceDir, "tessdata/deu.traineddata"),
            "utf8",
          ),
        ).toBe("deu");
        expect(await readFile(fixture.dpkgLog, "utf8")).toBe(
          "tesseract-ocr-deu\ntesseract-ocr-eng\n",
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("rejects empty Debian package metadata", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-empty-dpkg-"));
      try {
        const fixture = await createWindowsOcrFixture(
          directory,
          windowsOcrTargets[0].checksum,
          {
            reportInvalidTessdataPath: true,
            packageMetadataAvailable: false,
          },
        );
        await expect(
          execFile(
            "bash",
            [
              path.join(repoRoot, "scripts/prepare-ocr.sh"),
              "--target",
              windowsOcrTargets[0].target,
            ],
            { cwd: repoRoot, env: fixture.environment },
          ),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining(
            "Tesseract language data must include deu, eng, fra, ita, and spa traineddata files.",
          ),
        });
        expect(await readFile(fixture.dpkgLog, "utf8")).toBe(
          "tesseract-ocr-deu\ntesseract-ocr-eng\ntesseract-ocr-fra\ntesseract-ocr-ita\ntesseract-ocr-spa\n",
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("invalidates a corrupt cached archive and rejects a bad download", async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "epikrise-ocr-cache-"));
      const { target, archive, checksum } = windowsOcrTargets[0];
      try {
        const fixture = await createWindowsOcrFixture(directory, checksum, {
          mockChecksumCommand: false,
        });
        const cachePath = path.join(fixture.cacheRoot, "pdfium", target, archive);
        await mkdir(path.dirname(cachePath), { recursive: true });
        await writeFile(cachePath, "corrupt cached archive", "utf8");

        await expect(
          execFile("bash", [prepareScript, "--target", target], {
            cwd: repoRoot,
            env: fixture.environment,
          }),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining("PDFium checksum mismatch"),
        });
        expect(await readFile(fixture.curlLog, "utf8")).toContain(archive);
        await expect(readFile(cachePath)).rejects.toThrow();
        await expect(
          readFile(path.join(fixture.resourceDir, "pdfium/pdfium.dll")),
        ).rejects.toThrow();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("rejects targets without a configured OCR asset mapping", async () => {
      await expect(
        execFile("bash", [prepareScript, "--target", "wasm32-unknown-unknown"]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("OCR asset preparation is not configured"),
      });
    });
  });
}
