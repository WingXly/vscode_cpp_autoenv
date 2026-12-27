import * as fs from "node:fs/promises"
import { join, isAbsolute } from "node:path"
import type { ProgramLocator } from "./programs"
import { compilerBins, type Project, type Options } from "../model"
import { isWindowsTriple } from "../target/facts"
import { windowsExecutable } from "./windowsPrograms"
import { windowsToolInstaller } from "./tools"
import { TOOL_IDS } from "../tools"
import { run, type ProcessRunner } from "./process"
import { projectRelative } from "./paths"
import { tmpdir } from "node:os"

export function windowsTriplet(triple: string): string | undefined {
  const value = triple.trim().toLowerCase()
  const cpu = value.split("-")[0]
  const arch = /^(arm64ec|arm64x)$/.test(cpu)
    ? cpu
    : /^(x86_64|amd64|x64)$/.test(cpu)
      ? "x64"
      : /^(i[3-6]86|x86)$/.test(cpu)
        ? "x86"
        : /^(aarch64|arm64)$/.test(cpu)
          ? "arm64"
          : /^(arm|armv7.*)$/.test(cpu)
            ? "arm"
            : undefined
  if (!arch) return
  if (/mingw|windows-gnu/.test(value)) return arch + "-mingw-dynamic"
  if (/windows-msvc/.test(value)) return arch + "-windows"
}

async function bundledClangd(storage: string) {
  const install = join(
    storage,
    "llvm-vs-code-extensions.vscode-clangd",
    "install",
  )
  const versions = await fs.readdir(install).catch(() => [] as string[])
  for (const version of versions.sort((a, b) =>
    b.localeCompare(a, "en", { numeric: true }),
  )) {
    const file = join(
      install,
      version,
      "clangd_" + version,
      "bin",
      "clangd.exe",
    )
    if ((await fs.stat(file).catch(() => undefined))?.isFile()) return file
  }
}

export async function windowsTools(
  root: string,
  programs: ProgramLocator,
  storage: string | undefined,
  configured: unknown,
): Promise<NonNullable<Project["windows"]>> {
  const path =
    typeof configured === "string"
      ? configured.replaceAll("${workspaceFolder}", () => root)
      : ""
  const [mingw, gdb, clangd] = await Promise.all([
    programs.locate("mingw32-make", root),
    programs.locate("gdb", root),
    programs.locate(
      isAbsolute(path) && projectRelative(root, path) === undefined
        ? path
        : "clangd",
      root,
    ),
  ])
  return {
    installable: (await programs.locate("winget", root))
      ? TOOL_IDS.filter((id) => windowsToolInstaller.packageFor(id))
      : [],
    make: mingw || (await programs.locate("make", root)),
    paths: {},
    gdb: gdb || undefined,
    clangd: clangd || (storage ? await bundledClangd(storage) : undefined),
  }
}

export function windowsTool(p: Project, tool: "make" | "clangd" | "gdb") {
  if (!p.windows) return tool
  const path = p.windows[tool]
  if (!path || !isAbsolute(path))
    throw Error("未找到 Windows 工具 " + tool + "，请检查 PATH 并重新检测")
  return path
}

/** Resolve changed compiler selections before directory and dependency planning. */
export async function ensureWindowsCompilers(p: Project, o: Options) {
  if (
    !p.windows ||
    o.mode === "Manual" ||
    o.mode === "Make" ||
    (o.mode === "CMake" && o.targetEnv === "toolchain")
  )
    return
  if (
    o.mode === "CMake" &&
    o.targetEnv === "cross" &&
    isWindowsTriple(o.targetTriple)
  )
    throw Error(
      "交叉编译模式仅支持 Linux / ELF。Windows 目标请使用自定义 CMake Toolchain。",
    )
  if (
    o.mode === "CMake" &&
    p.existing &&
    !p.managed &&
    !p.formatted &&
    !o.standardOverride &&
    o.compiler !== "Custom"
  )
    return
  const bins = [...new Set(compilerBins(o).filter(Boolean))]
  const { paths } = p.windows
  const missing = bins.filter(
    (bin) => !Object.hasOwn(paths, bin) || !paths[bin],
  )
  for (const bin of missing) {
    if (isAbsolute(bin) && projectRelative(p.root, bin) !== undefined)
      throw Error("请使用工作区外的编译器绝对路径")
    paths[bin] = await windowsExecutable(bin, p.root)
  }
  if (
    o.compiler !== "Custom" ||
    !p.dependencies ||
    (o.mode === "CMake" && o.targetEnv !== "native")
  )
    return
  const known = (p.dependencies.compilerTriplets ??= {})
  const pending = bins.filter((bin) => !Object.hasOwn(known, bin))
  if (pending.length)
    Object.assign(known, await compilerTriplets(p.root, pending))
  const detected = new Set(bins.map((bin) => known[bin]).filter(Boolean))
  if (detected.size > 1)
    throw Error("指定的 C 和 C++ 编译器使用不同目标，请检查工具链")
  if (!detected.size)
    throw Error(
      "无法识别自定义编译器的 Windows 目标，请检查编译器或使用 CMake Toolchain",
    )
}

export async function compilerTriplets(root: string, bins: string[]) {
  const result: Record<string, string> = {}
  await Promise.all(
    bins.map(async (bin) => {
      const triple = await run(root, bin, ["-dumpmachine"], 4000).catch(
        () => "",
      )
      const triplet =
        windowsTriplet(triple) ??
        (/clang-cl(?:\.exe)?$/i.test(bin)
          ? windowsTriplet(
              (await run(root, bin, ["--version"], 4000).catch(() => "")).match(
                /Target:\s*(\S+)/,
              )?.[1] ?? "",
            )
          : undefined)
      if (triplet) result[bin] = triplet
    }),
  )
  return result
}

// Some MinGW GDB builds split even quoted -ex arguments on spaces.
// Keep both the command file name and all command-line arguments space-free.
export async function windowsGdbSources(
  execute: ProcessRunner,
  debuggerPath: string,
  binary: string,
) {
  if (!isAbsolute(binary) || /["\r\n\0]/.test(binary))
    throw Error("无效的调试程序路径")
  const dir = await fs.mkdtemp(join(tmpdir(), "cpp-gdb-"))
  try {
    const commands =
      'set auto-load off\nfile "' +
      binary.replace(/\\/g, "/") +
      '"\ninfo sources\n'
    await fs.writeFile(join(dir, "check.gdb"), commands, { flag: "wx" })
    return await execute(
      dir,
      debuggerPath,
      ["-nx", "-batch", "-x", "check.gdb"],
      15000,
      { DEBUGINFOD_URLS: "" },
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const peMachines = new Map([
  [0x14c, "x86"],
  [0x8664, "x64"],
  [0xaa64, "arm64"],
  [0xa641, "arm64ec"],
  [0xa64e, "arm64x"],
  [0x1c4, "arm"],
])

export async function peArchitecture(file: string) {
  const handle = await fs.open(file, "r")
  try {
    const header = Buffer.alloc(64)
    if (
      (await handle.read(header)).bytesRead !== 64 ||
      header.readUInt16LE() !== 0x5a4d
    )
      return
    const offset = header.readUInt32LE(60)
    if (
      (await handle.read(header, 0, 6, offset)).bytesRead !== 6 ||
      header.readUInt32LE() !== 0x4550
    )
      return
    return peMachines.get(header.readUInt16LE(4))
  } finally {
    await handle.close()
  }
}
