import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

const linuxPackageDirectories = [
  { directory: "deb", suffixes: [".deb"] },
  { directory: "rpm", suffixes: [".rpm"] },
  { directory: "appimage", suffixes: [".AppImage", ".AppImage.sig"] },
];

/** @param {unknown} error */
function isNotFoundError(error) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Select only regular Linux package files directly inside Tauri's final bundle
 * directories, excluding nested helper tools and AppDir contents.
 *
 * @param {string} bundleRoot
 * @param {string[]} suffixes
 * @returns {Promise<string[]>}
 */
export async function findLinuxFinalPackages(bundleRoot, suffixes) {
  const packages = [];

  for (const { directory, suffixes: directorySuffixes } of linuxPackageDirectories) {
    const selectedSuffixes = directorySuffixes.filter((suffix) =>
      suffixes.includes(suffix),
    );
    if (selectedSuffixes.length === 0) continue;

    const packageDirectory = path.join(bundleRoot, directory);
    let metadata;
    try {
      metadata = await lstat(packageDirectory);
    } catch (error) {
      if (isNotFoundError(error)) continue;
      throw error;
    }
    if (!metadata.isDirectory()) continue;

    const entries = await readdir(packageDirectory, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.isFile() &&
        selectedSuffixes.some((suffix) => entry.name.endsWith(suffix))
      ) {
        packages.push(path.join(packageDirectory, entry.name));
      }
    }
  }

  return packages.sort();
}
