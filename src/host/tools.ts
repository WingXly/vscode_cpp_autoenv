/**
 * Host-tool identity to Debian package mapping. This belongs to the Linux
 * host adapter, not to package-source/linking rules or target facts.
 */
export const tools: Record<string, string> = {
  gcc: "build-essential",
  "g++": "build-essential",
  clang: "clang",
  "clang++": "clang",
  clangd: "clangd",
  "clang-format": "clang-format",
  "cmake-format": "cmake-format",
  cmake: "cmake",
  make: "make",
  ninja: "ninja-build",
  gdb: "gdb",
  bear: "bear",
  "pkg-config": "pkg-config",
  vcpkg: "vcpkg",
  git: "git",
  curl: "curl",
  zip: "zip",
  unzip: "unzip",
}
