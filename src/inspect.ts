import { compilerTriplets, windowsTools } from "./host/windows"
import { vcpkgTargetTriplet } from "./target/facts"
import { projectRelative, sameHostPath } from "./host/paths"
import { createHash } from "node:crypto"
import { linkBase } from "./linkBlock"
import type { VcpkgCheck } from "./model"
import { addedPorts, dependencyEnvironment, usageFor } from "./packages"
import * as fs from "node:fs/promises"
import {
  join,
  basename,
  dirname,
  isAbsolute,
  relative as fromRoot,
  resolve,
} from "node:path"
import { read, exists, json, relative } from "./io"
import { execRaw, run } from "./host/process"
import { managedPresetGenerator, managedPresetVariables } from "./presets"
import { currentHost, type HostEnvironment } from "./host/environment"
import { hostPrograms, type ProgramLocator } from "./host/programs"
import { modeStrategy } from "./build/modes"
import { CMAKE_MARKER, LEGACY_CMAKE_MARKER, cmakeSemanticIssues, parseCmakeProject, renderCmake } from "./cmake"
import type { CmakeModel } from "./cmake"
import {
  defaults,
  Project,
  Options,
  Target,
  compilerBins,
  cVersions,
  cppVersions,
} from "./model"
import { toolDefinitions } from "./tools"
export const ignored =
  /^(?:\.|build(?:[-_].*)?$|cmake-build-|bin$|obj$|out$|vendor$|dist$|third_party$|node_modules$|vcpkg(?:_installed)?$|CMakeFiles$)/
export const isC = (file: string) => file.endsWith(".c")
function cmakeEditable(model: CmakeModel) {
  if (model.unsupported.length) return false
  return (
    !model.targets.some((target) =>
      [
        target.sources,
        target.includes,
        target.compileFeatures,
        target.defines,
        target.compileOptions,
        target.linkOptions,
        target.links,
      ].some((list) => list.some((item) => item.dynamic)),
    ) &&
    !model.pkgConfig.some((entry) => entry.modules.some((item) => item.dynamic))
  )
}
export const compilers = compilerBins
export const std = (o: Options, c: boolean) => (c ? "c" + o.c : "c++" + o.cpp)

function restoreCompileFromPreset(
  vars: Record<string, string>,
  o: Options,
  saved: Partial<Options>,
) {
  if (saved.targetEnv !== undefined || !Object.keys(vars).length) return
  const cc = vars.CMAKE_C_COMPILER ?? ""
  const cxx = vars.CMAKE_CXX_COMPILER ?? ""
  const ccName = basename(cc).replace(/\.exe$/i, "")
  const cxxName = basename(cxx).replace(/\.exe$/i, "")
  if (vars.CMAKE_C_STANDARD) o.c = vars.CMAKE_C_STANDARD
  if (vars.CMAKE_CXX_STANDARD) o.cpp = vars.CMAKE_CXX_STANDARD
  const toolchainFile =
    vars.VCPKG_CHAINLOAD_TOOLCHAIN_FILE ||
    (vars.CMAKE_TOOLCHAIN_FILE &&
    !/vcpkg\.cmake$/i.test(vars.CMAKE_TOOLCHAIN_FILE)
      ? vars.CMAKE_TOOLCHAIN_FILE
      : "")
  const env: "native" | "cross" | "toolchain" =
    vars.CPPPLUS_TARGET_ENV === "cross" ||
    vars.CPPPLUS_TARGET_ENV === "toolchain"
      ? vars.CPPPLUS_TARGET_ENV
      : toolchainFile
        ? "toolchain"
        : vars.CMAKE_SYSTEM_NAME ||
            vars.CMAKE_SYSTEM_PROCESSOR ||
            vars.CMAKE_C_COMPILER_TARGET ||
            vars.CMAKE_CXX_COMPILER_TARGET ||
            vars.CMAKE_SYSROOT
          ? "cross"
          : "native"
  o.targetEnv = env
  if (env === "native") {
    if (ccName === "clang-cl" || cxxName === "clang-cl") {
      o.compiler = "Custom"
      o.cc = cc || cxx
      o.cxx = cxx || cc
    } else if (ccName.startsWith("clang") || cxxName.startsWith("clang"))
      o.compiler = "Clang"
    else if (ccName === "cl" && cxxName === "cl") o.compiler = "MSVC"
    else if (ccName === "gcc" && cxxName === "g++") o.compiler = "GCC"
    else if (cc || cxx) {
      o.compiler = "Custom"
      if (cc) o.cc = cc
      if (cxx) o.cxx = cxx
    }
    return
  }
  if (env === "toolchain") {
    o.toolchainFile = toolchainFile
    o.vcpkgTriplet = vars.VCPKG_TARGET_TRIPLET ?? ""
    return
  }
  let triple = vars.CPPPLUS_TARGET_TRIPLE ?? ""
  if (!triple)
    triple =
      vars.CMAKE_C_COMPILER_TARGET || vars.CMAKE_CXX_COMPILER_TARGET || ""
  if (!triple) {
    const fromC = ccName.endsWith("-gcc") ? ccName.slice(0, -4) : ""
    const fromCXX = cxxName.endsWith("-g++") ? cxxName.slice(0, -4) : ""
    if (fromC && fromC === fromCXX) triple = fromC
  }
  if (!triple) triple = vars.CMAKE_SYSTEM_PROCESSOR ?? ""
  o.targetTriple = triple
  o.sysroot = vars.CMAKE_SYSROOT ?? ""
  o.vcpkgTriplet = vars.VCPKG_TARGET_TRIPLET ?? ""
  o.toolchainFile = ""
  if (cxxName.startsWith("clang") || ccName.startsWith("clang"))
    o.compiler = "Clang"
  else if (triple && ccName === triple + "-gcc" && cxxName === triple + "-g++")
    o.compiler = "GCC"
  else {
    o.compiler = "Custom"
    if (cc) o.cc = cc
    if (cxx) o.cxx = cxx
  }
}

function compilerRoles(o: Options, includeDefaults: boolean) {
  const roles = new Map<string, boolean>()
  if (includeDefaults) {
    roles.set("gcc", false)
    roles.set("g++", true)
    roles.set("clang", false)
    roles.set("clang++", true)
  }
  const [cc, cxx] = compilers(o)
  if (cc) roles.set(cc, false)
  if (cxx) roles.set(cxx, true)
  return roles
}

export async function probeVcpkg(
  root: string,
  timeout = 6000,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<VcpkgCheck> {
  const bin = join(root, process.platform === "win32" ? "vcpkg.exe" : "vcpkg")
  const result = (
    state: VcpkgCheck["state"],
    message: string,
    version?: string,
  ) => ({ root, state, message, version })
  if (!root || !isAbsolute(root))
    return result("error", "请填写 vcpkg 根目录的绝对路径")
  try {
    const info = await fs.stat(bin)
    if (!info.isFile()) return result("error", "vcpkg 路径不是可执行文件")
    await fs.access(bin, fs.constants.X_OK)
  } catch (e: any) {
    if (e.code === "EACCES") return result("permission", "缺少执行权限")
    if (e.code !== "ENOENT")
      return result("error", "无法访问 vcpkg · " + e.message)
    if (await exists(join(root, process.platform === "win32" ? "bootstrap-vcpkg.bat" : "bootstrap-vcpkg.sh")))
      return result("bootstrap", "已下载，待初始化")
    if (
      (await exists(root)) &&
      (await fs.readdir(root).catch(() => ["?"])).length
    )
      return result("error", "目录不完整或不可读，请检查根目录")
    return result("missing", "未安装")
  }
  const { error: err, stdout: out, stderr } = await execRaw(
    bin,
    ["--version"],
    {
      timeout,
      killSignal: "SIGKILL",
      env: { ...environment, VCPKG_DISABLE_METRICS: "1" },
    },
  )
  if (err?.killed) return result("timeout", "版本检测超时")
  if (err?.code === "EACCES") return result("permission", "缺少执行权限")
  if (err)
    return result(
      "error",
      "版本检测失败 · " + (stderr || err.message).trim().slice(0, 150),
    )
  const version = (out + stderr).match(/\d{4}-\d\d-\d\d|\d+\.\d+(?:\.\d+)?/)?.[0]
  return version
    ? result("ready", "已就绪 · " + version, version)
    : result("error", "无法识别 vcpkg 版本")
}

async function probeCompilerVersions(root: string, bins: string[]) {
  const versions: Record<string, string> = {}
  await Promise.all(
    bins.map(async (bin) => {
      const out = await run(root, bin, bin === "cl" ? [] : ["--version"], 6000).catch(() => "")
      versions[bin] =
        out.match(/\d+\.\d+(?:\.\d+)?/)?.[0] || out.split("\n")[0].slice(0, 40)
    }),
  )
  return versions
}

async function probeStandards(
  root: string,
  o: Options,
  roles: Map<string, boolean>,
) {
  const standards: Record<string, string[]> = {}
  const targetFlags: string[] = []
  if (modeStrategy(o.mode).cmake && o.targetEnv === "cross") {
    if (o.compiler === "Clang" && o.targetTriple)
      targetFlags.push("--target=" + o.targetTriple)
    if (o.sysroot) targetFlags.push("--sysroot=" + resolve(root, o.sysroot))
  }
  await Promise.all(
    [...roles.entries()].map(async ([bin, cpp]) => {
      if (bin === "cl") return
      const valid = []
      for (const s of cpp ? cppVersions : cVersions) {
        const lang = cpp ? "c++" : "c"
        try {
          await run(
            root,
            bin,
            [
              ...targetFlags,
              "-std=" + lang + s,
              "-x",
              lang,
              "-fsyntax-only",
              "-",
            ],
            4000,
          )
          valid.push(s)
        } catch {}
      }
      standards[bin] = valid
    }),
  )
  return standards
}

/** 使用当前页面选项探测编译器版本和标准，不修改 workspaceState。 */
export async function probeCompilers(root: string, o: Options) {
  const roles = compilerRoles(o, false)
  const versions = await probeCompilerVersions(root, [...roles.keys()])
  return {
    versions,
    compilerTriplets: process.platform === "win32"
      ? await compilerTriplets(root, [...roles.keys()].filter(bin => bin !== "cl" && versions[bin]))
      : undefined,
    standards: await probeStandards(
      root,
      o,
      new Map([...roles].filter(([bin]) => !!versions[bin])),
    ),
  }
}

export async function targets(root: string, dir: string) {
  const build = isAbsolute(dir) ? dir : join(root, relative(dir))
  const folder = join(build, ".cmake/api/v1/reply")
  const names = await fs.readdir(folder).catch(() => [] as string[])
  const idx = names
    .filter((n) => n.startsWith("index-"))
    .sort()
    .pop()
  const result: Target[] = []
  if (!idx) return result
  const index = json(await read(join(folder, idx)))
  // CMake Tools 使用自己的 client-vscode 查询，回复对象统一列在 objects 中；
  // reply 下只会有 client-vscode，不会直接出现 codemodel-v2。
  const ref =
    index.objects?.find((x: any) => x.kind === "codemodel")?.jsonFile ??
    index.reply?.["codemodel-v2"]?.jsonFile
  if (!ref) return result
  const model = json(await read(join(folder, relative(ref))))
  for (const t of model.configurations[0].targets) {
    const data = json(await read(join(folder, relative(t.jsonFile))))
    if (!data.artifacts?.length) continue
    result.push({
      name: t.name,
      program: fromRoot(root, resolve(build, data.artifacts[0].path)),
      type: data.type,
    })
  }
  return result
}
export function cmakeRevisionOf(
  cmake: string | null,
  presets: (string | null)[],
) {
  return createHash("sha256")
    .update(JSON.stringify([cmake, ...presets]))
    .digest("hex")
}

export async function discover(
  root: string,
  saved: Partial<Options> = {},
  folderList = [root],
  verifiedRevision?: string,
  presetRoot = root,
  host: Pick<HostEnvironment, "home" | "env" | "defaultTriplet" | "hostTriplet"> & { os?: HostEnvironment["os"]; storage?: string; clangdPath?: string } = currentHost(),
  programs: ProgramLocator = hostPrograms,
): Promise<Project> {
  if (host.os === "windows" && saved.directory)
    saved = { ...saved, directory: saved.directory.replace(/\\/g, "/").replace(/\/+$/, "") }
  const source: string[] = [],
    entries: string[] = []
  async function walk(sub: string) {
    for (const item of await fs.readdir(join(root, sub), {
      withFileTypes: true,
    })) {
      if (ignored.test(item.name)) continue
      const name = sub ? sub + "/" + item.name : item.name
      if (item.isDirectory() && (!saved.directory || !sameHostPath(join(root, name), join(root, saved.directory)))) await walk(name)
      if (item.isFile() && /\.(?:c|C|cpp|cc|cxx)$/.test(item.name)) {
        source.push(name)
        const content = (await read(join(root, name)))?.replace(
          /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
          "",
        )
        if (/\b(?:int|void|auto|signed)\s+main\s*\(/.test(content ?? ""))
          entries.push(name)
      }
    }
  }
  await walk("")
  const parsed = (await exists(join(root, "CMakeLists.txt")))
    ? await parseCmakeProject(root)
    : null
  const cmake = parsed?.text ?? null
  const make = (
    await Promise.all(
      ["Makefile", "makefile", "GNUmakefile"].map((x) => exists(join(root, x))),
    )
  ).some(Boolean)
  const existing = cmake !== null
  if (parsed) {
    const issues = cmakeSemanticIssues(parsed.model)
    if (
      parsed.managed &&
      parsed.text
        .replace(/^\uFEFF/, "")
        .replace(/^[^\r\n]+/, line => line === LEGACY_CMAKE_MARKER ? CMAKE_MARKER : line)
        .replace(/\r\n?/g, "\n")
        .trimEnd() !== renderCmake(parsed.model).trimEnd()
    )
      issues.push("受管文件与规范输出不一致，手工内容可能丢失，请先核对差异")
    for (const reason of issues)
      parsed.model.unsupported.push({
        file: "CMakeLists.txt",
        line: 0,
        command: "roundtrip",
        reason,
      })
  }
  const presetFiles = [
    await read(join(presetRoot, "CMakePresets.json")),
    await read(join(presetRoot, "CMakeUserPresets.json")),
  ]
  const hasPresets = presetFiles.some((x) => x !== null)
  const hasCppPlus = presetFiles.some((x) =>
    /"name"\s*:\s*"cpp-plus"/.test(x ?? ""),
  )
  const o: Options = {
    ...defaults,
    name: basename(root).replace(/[^a-zA-Z0-9_-]/g, "_") || "app",
    mode:
      cmake !== null
        ? "CMake"
        : make
          ? "Make"
          : entries.length > 1
            ? "Active"
            : "CMake",
    type: source.length && !entries.length ? "Static" : "Executable",
    ...saved,
  }
  const settings = json(await read(join(root, ".vscode/settings.json")))
  // Ignore the obsolete workspace switch when loading saved options.
  Reflect.deleteProperty(o, "preset")
  if (typeof settings["clangd.enable"] === "boolean")
    o.clangd = settings["clangd.enable"]
  if (existing && !saved.standardOverride) {
    o.cpp =
      cmake?.match(/(?:CMAKE_CXX_STANDARD\s+|cxx_std_)(\d+)/i)?.[1] ?? o.cpp
    o.c = cmake?.match(/(?:CMAKE_C_STANDARD\s+|c_std_)(\d+)/i)?.[1] ?? o.c
  }
  const manifest = await read(join(presetRoot, "vcpkg.json"))
  if (presetRoot !== root && manifest === null) {
    o.ports = []
    o.useVcpkg = false
    o.links = {}
    o.linkChoices = {}
  }
  const portRules: Project["portRules"] = []
  let owned:string[]=[]
  if (manifest !== null) {
    const data = json(manifest)
    owned=addedPorts(data)
    o.ports = [
      ...new Set<string>(
        (data.dependencies ?? []).map((d: any) =>
          typeof d === "string" ? d : d.name,
        ),
      ),
    ]
    for (const d of data.dependencies ?? []) {
      portRules.push(
        typeof d === "string"
          ? { name: d }
          : { name: d.name, platform: d.platform, host: d.host },
      )
    }
    const stored = data["$cpp-plus-links"]
    o.links = { ...o.links }
    for (const name of o.ports)
      if (typeof stored?.[name] === "string") {
        const component = name.slice(6).replaceAll("-", "_")
        const legacy =
          name.startsWith("boost-") &&
          stored[name].toLowerCase() === name + " boost::" + component
        o.links[name] = legacy ? "Boost Boost::" + component : stored[name]
      }
    o.useVcpkg = true
  }
  const presetVars = hasCppPlus ? await managedPresetVariables(presetRoot) : undefined
  if (presetVars) restoreCompileFromPreset(presetVars, o, saved)
  if (parsed)
    o.system = [
      ...new Set(
        parsed.model.pkgConfig.flatMap((x) =>
          x.modules.filter((m) => !m.dynamic).map((m) => m.value),
        ),
      ),
    ]
  const bin = await programs.locate("vcpkg", root)
  if (!o.vcpkg)
    o.vcpkg =
      host.env.VCPKG_ROOT ||
      (bin ? dirname(await fs.realpath(bin.trim())) : join(host.home, "vcpkg"))
  const windows = host.os === "windows" ? await windowsTools(
    root, programs, host.storage ?? (host.env.APPDATA && join(host.env.APPDATA, "Code/User/globalStorage")),
    host.clangdPath ?? settings["clangd.path"],
  ) : undefined
  if (windows && o.mode === "Make" && !o.program) {
    for (const name of ["GNUmakefile", "makefile", "Makefile"]) {
      const text = await read(join(root, name))
      if (!text) continue
      const outputs = [...text.matchAll(/^([\w./-]+\.exe)\s*:/gim)].map(m => m[1])
      if (outputs.length === 1 && !outputs[0].includes("..") && !isAbsolute(outputs[0])) o.program = outputs[0]
      break
    }
  }
  const vcpkgCheckPromise = windows && projectRelative(root, o.vcpkg) !== undefined
    ? Promise.resolve<VcpkgCheck>({root: o.vcpkg, state: "error", message: "扫描跳过工程内程序，请手动检测 vcpkg"})
    : probeVcpkg(o.vcpkg, 6000, host.env)
  const versions: Record<string, string> = {}
  await Promise.all(
    toolDefinitions
      .filter((definition) => definition.probe.kind === "version" && (!windows || definition.id !== "bear"))
      .map(async (definition) => {
        const args =
          definition.probe.kind === "version"
            ? [...definition.probe.args]
            : []
        const id = definition.id
        const command = !windows ? id :
          (id === "make" || id === "clangd" || id === "gdb") ? windows[id] :
          await programs.locate(id, root)
        if (windows && command) windows.paths[id] = command
        const out = command ? await run(root, command, args, 6000).catch(() => "") : ""
        versions[definition.id] =
          out.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ||
          out.split("\n")[0].slice(0, 40)
      }),
  )
  const vcpkgCheck = await vcpkgCheckPromise
  versions.vcpkg = vcpkgCheck.version ?? ""
  if (windows) {
    windows.paths.cl = await programs.locate("cl", root)
    if (windows.paths.cl)
      Object.assign(versions, await probeCompilerVersions(root, ["cl"]))
    if (!saved.compiler && !presetVars && !versions.gcc) {
      if (versions.cl && o.mode === "CMake") o.compiler = "MSVC"
      else if (versions.clang) o.compiler = "Clang"
    }
  }
  const roles = compilerRoles(o, true)
  if (windows) {
    for (const name of roles.keys()) {
      if (isAbsolute(name) && projectRelative(root, name) !== undefined) {
        roles.delete(name)
        continue
      }
      windows.paths[name] ||= await programs.locate(name, root)
    }
  }
  Object.assign(
    versions,
    await probeCompilerVersions(
      root,
      [...roles.keys()].filter((bin) => !(bin in versions)),
    ),
  )
  // Respect the generator that actually owns the existing build tree/preset.
  // The UI defaults to Ninja; silently treating that default as an explicit
  // choice rewrites existing Unix Makefiles projects on their first apply.
  const presetGenerator = await managedPresetGenerator(presetRoot)
  const cache = await read(join(root, o.directory, "CMakeCache.txt"))
  const cacheGenerator = cache?.match(/^CMAKE_GENERATOR:INTERNAL=(.+)$/m)?.[1]
  const knownGenerator = (value: string | undefined) =>
    value === "Ninja" || value === (windows ? "MinGW Makefiles" : "Unix Makefiles") ? value : undefined
  // The cache describes the generator that owns the actual build tree. A
  // preset may already have been rewritten by a failed configure, so the
  // cache wins over the preset until a configure succeeds.
  const existingGenerator =
    knownGenerator(cacheGenerator) ?? knownGenerator(presetGenerator)
  if (existingGenerator) o.generator = existingGenerator
  else if (!knownGenerator(saved.generator))
    o.generator = versions.ninja || (windows && (!versions.make || o.compiler === "MSVC"))
      ? "Ninja" : windows ? "MinGW Makefiles" : "Unix Makefiles"
  const standards = await probeStandards(
    root,
    o,
    new Map([...roles].filter(([bin]) => !!versions[bin])),
  )
  const dependencies = await dependencyEnvironment(root, host)
  if (windows) {
    dependencies.compilerTriplets = await compilerTriplets(root,
      [...roles.keys()].filter(bin => bin !== "cl" && versions[bin]))
    const arch = host.env.VSCMD_ARG_TGT_ARCH ?? host.defaultTriplet.split("-")[0]
    if (arch && /^(x64|x86|arm64|arm64ec|arm64x|arm)$/.test(arch)) dependencies.compilerTriplets.cl = arch + "-windows"
  }
  const nativeHost = { ...host, defaultTriplet: vcpkgTargetTriplet(o, dependencies) ?? host.defaultTriplet }
  const hintNames = [
    ...new Set([...o.ports, ...dependencies.installed.map((x) => x.name)]),
  ]
  const packageHints: Record<string, string> = {}
  for (let i = 0; i < hintNames.length; i += 16)
    await Promise.all(
      hintNames.slice(i, i + 16).map(async (name) => {
        const hint = await usageFor(root, o, name, nativeHost)
        if (hint) packageHints[name] = hint
      }),
    )
  const formatted = !!parsed?.managed && cmakeEditable(parsed.model)
  // A format marker identifies a safe round trip, not a successful build.
  const cmakeRevision =
    presetRoot === root && formatted && modeStrategy(o.mode).cmake && presetVars
      ? cmakeRevisionOf(cmake, presetFiles)
      : undefined
  return {
    root,
    source: source.sort(),
    entries: entries.sort(),
    targets: await targets(root, o.directory),
    existing,
    make,
    options: o,
    versions,
    standards,
    cmake: parsed?.model,
    linkBase:
      parsed && !parsed.managed
        ? linkBase(parsed.text, parsed.model)
        : undefined,
    cmakeSource: cmake,
    cmakeChildren: parsed?.children,
    manifestSource: manifest,
    addedPorts:owned,
    portRules,
    dependencies,
    packageHints,
    vcpkgCheck,
    availableModules: (
      await run(root, "pkg-config", ["--list-all"], 6000).catch(() => "")
    )
      .split(/\r?\n/)
      .map((line) => line.split(/\s+/)[0])
      .filter(Boolean),
    hasPresets,
    formatted,
    cmakeRevision,
    managed: !!cmakeRevision && cmakeRevision === verifiedRevision,
    folders: folderList,
    snap: false,
    windows,
    env: windows ? "Windows" : "Linux",
  }
}
