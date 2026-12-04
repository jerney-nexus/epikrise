#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="${1:-}"
host_target="$(rustc -vV | sed -n 's/^host: //p')"
if [[ "$target" != "$host_target" ]]; then
  printf 'Native OCR builds require target %s to match host %s.\n' "$target" "$host_target" >&2
  exit 1
fi

case "$target" in
  x86_64-unknown-linux-gnu | aarch64-unknown-linux-gnu)
    platform="linux"
    ;;
  x86_64-apple-darwin | aarch64-apple-darwin)
    platform="macos"
    ;;
  *)
    printf 'Unsupported native OCR target: %s\n' "$target" >&2
    exit 2
    ;;
esac

for tool in cmake ninja curl tar; do
  if ! command -v "$tool" > /dev/null 2>&1; then
    printf 'Required native OCR build tool is missing: %s\n' "$tool" >&2
    exit 1
  fi
done

cache_root="${EPIKRISE_NATIVE_OCR_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/epikrise/native-ocr}"
download_dir="$cache_root/downloads"
source_dir="$cache_root/sources"
build_dir="$cache_root/build/$target"
if [[ "$platform" == "macos" ]]; then
  build_dir="$cache_root/build/$target-static-libraries"
fi
prefix="$cache_root/install/$target"
binary_dir="${EPIKRISE_OCR_BINARY_DIR:-$repo_root/src-tauri/binaries}"
mkdir -p "$download_dir" "$source_dir" "$build_dir" "$prefix"

file_sha256() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

download_verified() {
  local url="$1"
  local filename="$2"
  local expected_sha256="$3"
  local archive_path="$download_dir/$filename"
  local actual_sha256
  local candidate_url
  local urls=("$url")
  if [[ -n "${4:-}" ]]; then
    urls+=("$4")
  fi

  if [[ ! -f "$archive_path" ]] || [[ "$(file_sha256 "$archive_path")" != "$expected_sha256" ]]; then
    rm -f "$archive_path" "$archive_path.part"
    for candidate_url in "${urls[@]}"; do
      rm -f "$archive_path.part"
      if ! curl --fail --location --silent --show-error --retry 5 --retry-all-errors --retry-delay 10 "$candidate_url" -o "$archive_path.part"; then
        printf 'Download failed for %s from %s.\n' "$filename" "$candidate_url" >&2
        continue
      fi
      actual_sha256="$(file_sha256 "$archive_path.part")"
      if [[ "$actual_sha256" == "$expected_sha256" ]]; then
        mv "$archive_path.part" "$archive_path"
        printf '%s\n' "$archive_path"
        return 0
      fi
      printf 'SHA-256 mismatch for %s from %s: expected %s, got %s.\n' \
        "$filename" "$candidate_url" "$expected_sha256" "$actual_sha256" >&2
    done
    rm -f "$archive_path.part"
    return 1
  fi
  printf '%s\n' "$archive_path"
}

extract_source() {
  local archive_path="$1"
  local directory_name="$2"
  local destination="$source_dir/$directory_name"

  if [[ ! -f "$destination/CMakeLists.txt" ]]; then
    rm -rf "$destination"
    mkdir -p "$destination"
    tar -xf "$archive_path" --strip-components=1 -C "$destination"
  fi
  printf '%s\n' "$destination"
}

zlib_archive="zlib-1.3.1.tar.gz"
zlib_sha256="9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23"
png_archive="libpng-v1.6.50.tar.gz"
png_sha256="71158e53cfdf2877bc99bcab33641d78df3f48e6e0daad030afe9cb8c031aa46"
lept_archive="leptonica-1.87.0.tar.gz"
lept_sha256="fa2b40c5caea96d1bb93a97486262aed8731b69ce25a84a6bf5d25323e33f631"
tesseract_archive="tesseract-5.5.5.tar.gz"
tesseract_sha256="b02cf6f37cfc95be5bf7e4b2d39e51997b1ac41f7beb4e2bd16777bb67561c79"

zlib_archive_path="$(download_verified 'https://zlib.net/fossils/zlib-1.3.1.tar.gz' "$zlib_archive" "$zlib_sha256" 'https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz')"
png_archive_path="$(download_verified 'https://github.com/glennrp/libpng/archive/refs/tags/v1.6.50.tar.gz' "$png_archive" "$png_sha256")"
lept_archive_path="$(download_verified 'https://github.com/DanBloomberg/leptonica/archive/refs/tags/1.87.0.tar.gz' "$lept_archive" "$lept_sha256")"
tesseract_archive_path="$(download_verified 'https://github.com/tesseract-ocr/tesseract/archive/refs/tags/5.5.5.tar.gz' "$tesseract_archive" "$tesseract_sha256")"

zlib_source="$(extract_source "$zlib_archive_path" "zlib-1.3.1")"
png_source="$(extract_source "$png_archive_path" "libpng-1.6.50")"
lept_source="$(extract_source "$lept_archive_path" "leptonica-1.87.0")"
tesseract_source="$(extract_source "$tesseract_archive_path" "tesseract-5.5.5")"

disable_gcc_neon_dotprod() {
  local source_file="$1/src/arch/intsimdmatrixneon.cpp"
  local original='#    if __GNUC__ >= 10'
  local patched='#    if 0 // GCC arm_neon.h requires armv8.2-a for dot-product intrinsics.'
  local original_count patched_count
  original_count="$(grep -Fxc "$original" "$source_file" || true)"
  patched_count="$(grep -Fxc "$patched" "$source_file" || true)"
  if [[ "$original_count" == "1" && "$patched_count" == "0" ]]; then
    sed -i "s|^${original}$|${patched}|" "$source_file"
  elif [[ "$original_count" != "0" || "$patched_count" != "1" ]]; then
    printf 'Unexpected Tesseract GCC NEON condition in %s.\n' "$source_file" >&2
    return 1
  fi
}

if [[ "$target" == "aarch64-unknown-linux-gnu" ]]; then
  disable_gcc_neon_dotprod "$tesseract_source"
fi

cmake_args=(
  -G Ninja
  -DCMAKE_BUILD_TYPE=Release
  -DCMAKE_INSTALL_PREFIX="$prefix"
  -DCMAKE_PREFIX_PATH="$prefix"
  -DBUILD_SHARED_LIBS=OFF
)
if [[ "$platform" == "linux" ]]; then
  cmake_args+=("-DCMAKE_EXE_LINKER_FLAGS=-static")
else
  cmake_args+=("-DCMAKE_FIND_LIBRARY_SUFFIXES=.a" "-DCMAKE_FIND_FRAMEWORK=NEVER")
fi

build_and_install() {
  local name="$1"
  local source="$2"
  local dependency_build_dir="$build_dir/$name/${source##*/}"
  shift 2
  cmake -S "$source" -B "$dependency_build_dir" "${cmake_args[@]}" "$@"
  if [[ "$name" == "zlib" ]]; then
    cmake --build "$dependency_build_dir" --parallel --target zlibstatic
  else
    cmake --build "$dependency_build_dir" --parallel
  fi
  cmake --install "$dependency_build_dir"
  if [[ "$name" == "zlib" ]]; then
    mkdir -p "$prefix/lib"
    install -m 0644 "$dependency_build_dir/libz.a" "$prefix/lib/libz.a"
  fi
}

build_and_install zlib "$zlib_source" \
  -DINSTALL_LIB_DIR="$prefix/lib" \
  -DSKIP_INSTALL_LIBRARIES=ON \
  -DZLIB_BUILD_EXAMPLES=OFF
build_and_install libpng "$png_source" \
  -DCMAKE_INSTALL_LIBDIR=lib \
  -DPNG_FRAMEWORK=OFF \
  -DPNG_SHARED=OFF \
  -DPNG_STATIC=ON \
  -DPNG_TESTS=OFF \
  -DPNG_TOOLS=OFF \
  -DZLIB_ROOT="$prefix" \
  -DZLIB_USE_STATIC_LIBS=ON
build_and_install leptonica "$lept_source" \
  -DCMAKE_INSTALL_LIBDIR=lib \
  -DBUILD_PROG=OFF \
  -DSW_BUILD=OFF \
  -DENABLE_ZLIB=ON \
  -DENABLE_PNG=ON \
  -DENABLE_GIF=OFF \
  -DENABLE_JPEG=OFF \
  -DENABLE_TIFF=OFF \
  -DENABLE_WEBP=OFF \
  -DENABLE_OPENJPEG=OFF \
  -DZLIB_USE_STATIC_LIBS=ON
build_and_install tesseract "$tesseract_source" \
  -DCMAKE_INSTALL_LIBDIR=lib \
  -DBUILD_TRAINING_TOOLS=OFF \
  -DBUILD_TESTS=OFF \
  -DDISABLE_ARCHIVE=ON \
  -DDISABLE_CURL=ON \
  -DDISABLE_TIFF=ON \
  -DOPENMP_BUILD=OFF \
  -DLEPT_TIFF_RESULT:STRING=1 \
  -DLEPT_TIFF_COMPILE_SUCCESS:BOOL=TRUE \
  -DLeptonica_DIR="$prefix/lib/cmake/leptonica"

mkdir -p "$binary_dir"
sidecar="$binary_dir/tesseract-$target"
if [[ -L "$sidecar" ]]; then
  rm -f "$sidecar"
fi
install -m 0755 "$prefix/bin/tesseract" "$sidecar"
node "$repo_root/scripts/verify-binary-architecture.mjs" "$target" "$sidecar"
if [[ "$platform" == "linux" ]]; then
  ldd_output="$(LC_ALL=C ldd "$sidecar" 2>&1 || true)"
  if [[ "$ldd_output" != *"not a dynamic executable"* && "$ldd_output" != *"statically linked"* ]]; then
    printf 'Linux Tesseract sidecar is not statically linked.\n' >&2
    exit 1
  fi
else
  non_system_dependencies="$(otool -L "$sidecar" | tail -n +2 | grep -Ev '^[[:space:]]+(/usr/lib/|/System/Library/|/Library/Apple/)' || true)"
  if [[ -n "$non_system_dependencies" ]]; then
    printf 'macOS Tesseract sidecar depends on a non-system dynamic library.\n' >&2
    otool -L "$sidecar" >&2
    exit 1
  fi
fi

printf 'Built portable Tesseract sidecar: %s\n' "$sidecar"
