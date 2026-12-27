import * as fs from "node:fs/promises"
import { join, isAbsolute } from "node:path"
import type { ProgramLocator } from "./programs"
import type { Project } from "../model"
import { windowsToolInstaller } from "./tools"
import { TOOL_IDS } from "../tools"
import { run, type ProcessRunner } from "./process"
import { tmpdir } from "node:os"

export function windowsTriplet(triple: string): string | undefined {
  const value = triple.trim().toLowerCase()
  const arch = /^(x86_64|amd64)-/.test(value)
    ? "x64"
    : /^i[3-6]86-/.test(value)
      ? "x86"
      : /^(aarch64|arm64)-/.test(value)
        ? "arm64"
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
  const [make, gdb, clangd] = await Promise.all([
    programs.locate("mingw32-make", root),
    programs.locate("gdb", root),
    programs.locate(isAbsolute(path) ? path : "clangd", root),
  ])
  return {
    installable: (await programs.locate("winget", root))
      ? TOOL_IDS.filter((id) => windowsToolInstaller.packageFor(id))
      : [],
    make: make || "make",
    gdb: gdb || undefined,
    clangd: clangd || (storage ? await bundledClangd(storage) : undefined),
  }
}

export async function compilerTriplets(root: string, bins: string[]) {
  const result: Record<string, string> = {}
  await Promise.all(
    bins.map(async (bin) => {
      const triple = await run(root, bin, ["-dumpmachine"], 4000).catch(
        () => "",
      )
      const triplet = windowsTriplet(triple)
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
