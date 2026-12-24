import type { CmakeModel, CmakeScope } from "./cmake"
import type { CmakeGraph } from "./cmakeGraph"

export const pack = {
  "ms-vscode.cpptools-extension-pack": "C/C++ Extension Pack",
  "ajshort.include-autocomplete": "Include Autocomplete",
  "twxs.cmake": "CMake",
  "ms-vscode.cmake-tools": "CMake Tools",
  "cheshirekow.cmake-format": "cmake-format",
  "llvm-vs-code-extensions.vscode-clangd": "clangd",
  "xaver.clang-format": "Clang-Format",
  "Guyutongxue.cpp-reference": "Cpp Reference",
  "ms-azuretools.vscode-docker": "Docker",
  "cschlosser.doxdocgen": "Doxygen Documentation Generator",
  "ms-vscode.makefile-tools": "Makefile Tools",
  "DavidAnson.vscode-markdownlint": "markdownlint",
  "mhutchie.git-graph": "Git Graph",
  "jeff-hykin.better-cpp-syntax": "Better C++ Syntax",
  "ms-vscode-remote.vscode-remote-extensionpack": "Remote Development",
}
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
export type LinkChoice = { target: string; scope: CmakeScope; libs?: string[] }
export type VcpkgCheck = {
  root: string
  state: "missing" | "bootstrap" | "permission" | "timeout" | "error" | "ready"
  message: string
  version?: string
}
export const defaults = {
  language: "C++",
  mode: "CMake",
  name: "app",
  target: "",
  type: "Executable",
  compiler: "GCC",
  targetEnv: "native",
  targetTriple: "",
  sysroot: "",
  toolchainFile: "",
  vcpkgTriplet: "",
  cc: "gcc",
  cxx: "g++",
  c: "11",
  cpp: "20",
  generator: "Ninja",
  build: "Debug",
  directory: "build",
  program: "",
  clangd: true,
  tidy: true,
  format: false,
  style: "LLVM",
  warnings: "-Wall",
  sanitize: "",
  defines: "",
  includes: "",
  args: "",
  flags: "",
  preset: false,
  extras: false,
  standardOverride: false,
  vcpkg: "",
  ports: [] as string[],
  links: {} as Record<string, string>,
  linkChoices: {} as Record<string, LinkChoice[]>,
  system: [] as string[],
  linkTarget: "",
  extraLinks: {} as Record<string, import("./cmake").CmakeScopedValue[]>,
  useVcpkg: false,
  systemBinaries: false,
  assetMirror: "",
  crossGdbSkip: true,
}
export type Options = typeof defaults
export type Target = { name: string; program: string; type: string }
export const envFolder = ".venv_cxx"
export type DependencyEnvironment = {
  platforms: string[]
  exists: boolean
  native: string
  host?: string
  installedByTarget?: Record<
    string,
    { name: string; triplet: string; version: string }[]
  >
  installed: { name: string; triplet: string; version: string }[]
  warning?: string
}
export type Project = {
  buildPending?: boolean
  needsConfigure?: boolean
  vcpkgCheck?: VcpkgCheck
  availableModules?: string[]
  linkBase?: CmakeModel
  addedPorts?: string[]
  packageHints?: Record<string, string>
  dependencies?: DependencyEnvironment
  root: string
  source: string[]
  entries: string[]
  targets: Target[]
  existing: boolean
  make: boolean
  options: Options
  versions: Record<string, string>
  standards: Record<string, string[]>
  folders: string[]
  snap: boolean
  canDiscard?: boolean
  env: string
  cmake?: CmakeModel
  /** Multi-file CMake graph and explicit build/test entry selection. */
  cmakeGraph?: CmakeGraph
  /** CMakeLists.txt content captured at scan time; undefined in synthetic tests. */
  cmakeSource?: string | null
  cmakeChildren?: Record<string, string | null>
  hasPresets?: boolean
  actualBuild?: string
  portRules?: { name: string; platform?: string; host?: boolean }[]
  manifestSource?: string | null
  formatted?: boolean
  cmakeRevision?: string
  managed?: boolean
}
// Formatting precedes verification, so use the current checkbox, not a saved preset.
export function canFormatCmake(
  project: Pick<Project, "existing" | "formatted" | "managed">,
  options: Pick<Options, "mode" | "preset">,
) {
  return (
    options.mode === "CMake" &&
    options.preset === true &&
    project.existing &&
    !project.formatted &&
    !project.managed
  )
}

export type Package = {
  name: string
  version: string
  description: string
  installed: boolean
  provider?: "pkg-config" | "vcpkg"
  cmakeHint?: string
  modules?: string[]
  owner?: string
}
export const mappings: Record<string, string> = {
  "boost-system": "Boost Boost::system",
  "boost-filesystem": "Boost Boost::filesystem",
  fmt: "fmt fmt::fmt",
  spdlog: "spdlog spdlog::spdlog",
  "nlohmann-json": "nlohmann_json nlohmann_json::nlohmann_json",
  zlib: "ZLIB ZLIB::ZLIB",
  sqlite3: "unofficial-sqlite3 unofficial::sqlite3::sqlite3",
  gtest: "GTest GTest::gtest",
  catch2: "Catch2 Catch2::Catch2",
  eigen3: "Eigen3 Eigen3::Eigen",
  openssl: "OpenSSL OpenSSL::SSL OpenSSL::Crypto",
  curl: "CURL CURL::libcurl",
  "yaml-cpp": "yaml-cpp yaml-cpp::yaml-cpp",
  protobuf: "Protobuf protobuf::libprotobuf",
  libpng: "PNG PNG::PNG",
  "libjpeg-turbo": "JPEG JPEG::JPEG",
  glfw3: "glfw3 glfw",
}
export const cVersions = ["90", "99", "11", "17", "23"],
  cppVersions = ["11", "14", "17", "20", "23", "26"]

/** 当前生效的 C/C++ 编译器可执行文件；toolchain 文件模式下由工具链自行选择。 */
export function compilerBins(o: Options): [string, string] {
  const env = o.mode === "CMake" ? o.targetEnv : "native"
  if (env === "toolchain") return ["", ""]
  if (env === "cross") {
    const triple = (o.targetTriple ?? "").trim()
    if (o.compiler === "Clang") return ["clang", "clang++"]
    if (o.compiler === "GCC")
      return triple ? [triple + "-gcc", triple + "-g++"] : ["", ""]
    return [o.cc, o.cxx]
  }
  if (o.compiler === "Clang") return ["clang", "clang++"]
  if (o.compiler === "GCC") return ["gcc", "g++"]
  return [o.cc, o.cxx]
}

/** 目标环境变化后建议使用的独立构建目录。 */
export function suggestedBuildDirectory(o: Options) {
  const base = (o.directory || "build").replace(/[\\/]+$/, "")
  if (o.mode === "CMake" && o.targetEnv === "cross") {
    const triple = (o.targetTriple ?? "").trim().replace(/[^\w.-]+/g, "_")
    return base + "-" + (triple || "cross")
  }
  if (o.mode === "CMake" && o.targetEnv === "toolchain")
    return base + "-toolchain"
  return base + "-native"
}
