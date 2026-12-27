import { planDependencyFiles } from "./dependencyFiles"
import { withLinkBlock } from "./linkBlock"
import { type Scope, editorKeys, toolchainChanged } from "./scope"
import { assertSources } from "./providers"
import { mirrorSource } from "./mirror"
import { setModuleTargets, setPackageTargets } from "./deps"
import * as fs from "node:fs/promises"
import {
  join,
  basename,
  posix,
  extname,
  isAbsolute,
  resolve,
} from "node:path"
import { allowsDependencies, Options, Project, pack, envFolder, suggestedBuildDirectory } from "./model"
import { Change, Plan, patch, json, relative, read, safe, exists } from "./io"
import { isC, compilers, std } from "./inspect"
import { manifest, list } from "./packages"
import { hostPrograms, type ProgramLocator } from "./host/programs"
import { currentHost, type HostEnvironment } from "./host/environment"
import { ensureWindowsCompilers, windowsTool } from "./host/windows"
import { systemPowerShell } from "./host/windowsPrograms"
import { targetFacts, vcpkgTargetTriplet, usesMsvcAbi } from "./target/facts"
import { projectRelative, sameHostPath } from "./host/paths"
import { modeStrategy } from "./build/modes"
import {
  CmakeModel,
  CmakeScopedValue,
  CmakeTarget,
  cmakeSemanticIssues,
  emptyCmakeModel,
  renderCmake,
} from "./cmake"

const ws = "${workspaceFolder}/",
  prefix = "vscode-cpp-autoenv · "
const ownedLabel = (label?: string) =>
  label?.startsWith(prefix) || label?.startsWith("C++ Pack++ · ")
export type Command = { command: string; args: string[]; label: string }
export type PlanIntent = { cmake?: CmakeModel; dependenciesOnly?: boolean }
export const call = (
  label: string,
  command: string,
  ...args: string[]
): Command => ({ label: prefix + label, command, args })

const slash = (value: string) => value.replace(/\\/g, "/")
const cleanPath = (value: string) => slash(value).replace(/^\.\//, "")
const scoped = (values: string[]): CmakeScopedValue[] =>
  [...new Set(values.filter(Boolean))].map((value) => ({
    scope: "PRIVATE" as const,
    value,
  }))

function targetType(o: Options): CmakeTarget["type"] {
  return o.type === "Static"
    ? "STATIC"
    : o.type === "Shared"
      ? "SHARED"
      : "EXECUTABLE"
}

function languagesOf(source: string[]) {
  const c = source.some(isC),
    cxx = source.some((x) => !isC(x))
  return [...(c ? ["C"] : []), ...(cxx ? ["CXX"] : [])]
}

export function initialSource(p: Project, o: Options) {
  let source = p.source,
    entries = p.entries
  let created: { file: string; content: string } | null = null
  if (!source.length && !p.existing && modeStrategy(o.mode).plan !== "make") {
    const c = o.language === "C"
    const file = "src/main." + (c ? "c" : "cpp")
    created = {
      file,
      content:
        o.type === "Executable"
          ? c
            ? '#include <stdio.h>\n\nint main(void) {\n    puts("Hello, C!");\n    return 0;\n}\n'
            : '#include <iostream>\n\nint main() {\n    std::cout << "Hello, C++!\\n";\n    return 0;\n}\n'
          : "int answer(void) { return 42; }\n",
    }
    source = [file]
    entries = o.type === "Executable" ? source : []
  }
  return { source, entries, created }
}

/**
 * 根据面板需求得到新建工程的 CMake 模型。
 * 仅用于新工程。
 */
export function buildCmakeModel(
  p: Project,
  o: Options,
  source: string[],
  entries: string[],
): CmakeModel {
  const model = emptyCmakeModel(o.name)
  const msvc = usesMsvcAbi(o)
  const warningFlags = !msvc ? list(o.warnings) : !o.warnings ? []
    : o.warnings.startsWith("/") ? list(o.warnings)
    : ["-Wall,-Wextra,-Werror", "-Werror"].includes(o.warnings) ? ["/W4", "/WX"] : ["/W4"]
  const sanitizer = msvc ? "" : o.sanitize
  model.languages = languagesOf(source)
  const multi = entries.length > 1 && o.type === "Executable"
  const groups = multi ? entries : [""]
  const names = new Map<string, string>()
  const targets: CmakeTarget[] = []
  for (const entry of groups) {
    const name = multi
      ? basename(entry, extname(entry)).replace(/[^\w-]/g, "_")
      : o.name
    const kind = targetType(o)
    const key = name.toLowerCase()
    if (names.has(key))
      throw Error("存在多个同名目标：" + name + "，请减少入口或手动命名目标")
    names.set(key, entry)
    const files = multi
      ? source.filter((s) => !entries.includes(s) || s === entry)
      : source
    if (kind !== "EXECUTABLE" && entry) continue
    targets.push({
      name,
      type: kind,
      sources: scoped(files.map(cleanPath)),
      includes: scoped(["src", "include", ...list(o.includes)]),
      compileFeatures: [],
      defines: scoped(list(o.defines)),
      compileOptions: scoped([
        ...warningFlags,
        ...list(o.flags),
        ...(sanitizer
          ? ["-fsanitize=" + sanitizer, "-fno-omit-frame-pointer"]
          : []),
      ]),
      linkOptions: scoped(sanitizer ? ["-fsanitize=" + sanitizer] : []),
      links: [],
    })
  }
  if (!targets.length) throw Error("请先添加源文件或入口")
  const linked = o.linkTarget
    ? targets.filter((t) => t.name === o.linkTarget)
    : targets

  model.targets = targets
  // Older configurations used one global target and PRIVATE for every library.
  const fallback = linked.map((t) => ({
    target: t.name,
    scope: "PRIVATE" as const,
  }))
  const choices = (key: string) =>
    (o.linkChoices?.[key] ?? fallback).filter((c) =>
      targets.some((t) => t.name === c.target),
    )
  let result = model
  for (const port of o.ports) {
    const text = o.links[port]?.trim()
    if (!text) continue
    result = setPackageTargets(result, "", text, choices(port))
  }
  for (const module of o.system)
    result = setModuleTargets(result, module, choices("pkg:" + module))
  if (!p.existing)
    for (const t of result.targets) {
      const extra = Object.hasOwn(o.extraLinks ?? {}, t.name)
        ? o.extraLinks[t.name]
        : []
      t.links.push(...extra)
    }
  return result
}

/** 扫描后 CMakeLists.txt 发生变化时拒绝继续，避免用旧模型覆盖手工修改。 */
function checkSource(p: Project, current: string | null) {
  if (p.cmakeSource !== undefined && current !== p.cmakeSource)
    throw Error("CMakeLists.txt 在扫描后已被修改，请重新检测后再操作")
}
export async function assertCmakeUnchanged(p: Project) {
  for (const [file, expected] of Object.entries(p.cmakeChildren ?? {})) {
    if ((await read(join(p.root, file))) !== expected)
      throw Error(file + " 在扫描后已被修改，请重新检测后再操作")
  }
  const current = await read(join(p.root, "CMakeLists.txt"))
  checkSource(p, current)
  return current
}

/** 供首次打开面板时预览要生成的新工程结构。 */
export function previewCmakeModel(p: Project, o: Options) {
  const { source, entries } = initialSource(p, o)
  return buildCmakeModel(p, o, source, entries)
}

export function compileConfigActive(p: Project, o: Options) {
  // 首次验证就使用相同的编译参数，避免解锁编辑后改变 CMakeCache。
  return !p.existing || o.standardOverride || !!(p.formatted || p.managed)
}

/** 插件负责管理的 CMake cache 配置；切换模式时必须整体增删，不能与旧值合并。 */
export const MANAGED_CMAKE_VARIABLES = [
  "CMAKE_EXPORT_COMPILE_COMMANDS",
  "CMAKE_BUILD_TYPE",
  "CMAKE_C_COMPILER",
  "CMAKE_CXX_COMPILER",
  "CMAKE_C_STANDARD",
  "CMAKE_CXX_STANDARD",
  "CMAKE_C_EXTENSIONS",
  "CMAKE_CXX_EXTENSIONS",
  "CMAKE_CXX_STANDARD_REQUIRED",
  "CMAKE_C_STANDARD_REQUIRED",
  "CMAKE_SYSTEM_NAME",
  "CMAKE_SYSTEM_PROCESSOR",
  "CMAKE_C_COMPILER_TARGET",
  "CMAKE_CXX_COMPILER_TARGET",
  "CMAKE_SYSROOT",
  "CMAKE_FIND_ROOT_PATH",
  "CMAKE_FIND_ROOT_PATH_MODE_PROGRAM",
  "CMAKE_FIND_ROOT_PATH_MODE_LIBRARY",
  "CMAKE_FIND_ROOT_PATH_MODE_INCLUDE",
  "CMAKE_FIND_ROOT_PATH_MODE_PACKAGE",
  "CMAKE_TOOLCHAIN_FILE",
  "VCPKG_CHAINLOAD_TOOLCHAIN_FILE",
  "VCPKG_TARGET_TRIPLET",
  "VCPKG_INSTALLED_DIR",
  "CPPPLUS_TARGET_ENV",
  "CPPPLUS_TARGET_TRIPLE",
] as const

const resolvedPath = (root: string, value: string) =>
  value.trim()
    ? slash(
        isAbsolute(value.trim()) ? value.trim() : resolve(root, value.trim()),
      )
    : ""

export function cmakeVars(
  p: Project,
  o: Options,
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> = currentHost(),
) {
  const [cc, cxx] = compilers(o)
  const vars: Record<string, string> = {
    CMAKE_EXPORT_COMPILE_COMMANDS: "ON",
    CMAKE_BUILD_TYPE: o.build,
  }
  const active = compileConfigActive(p, o)
  const target = targetFacts(o, host, p.dependencies)
  if (target.kind === "cross" && target.system === "Windows")
    throw Error("交叉编译模式仅支持 Linux / ELF。Windows 目标请使用自定义 CMake Toolchain。")
  const env = target.kind
  const cmake = modeStrategy(o.mode).cmake
  const cross = cmake && env === "cross"
  const toolchain = active && cmake && env === "toolchain"
  const vcpkg = o.useVcpkg || o.ports.length > 0
  const toolchainFile = resolvedPath(p.root, o.toolchainFile ?? "")
  if (toolchain && !toolchainFile)
    throw Error("自定义 CMake Toolchain 模式需要填写工具链文件")
  const make = p.windows?.paths[o.generator === "Ninja" ? "ninja" : "make"]
  if (make && ["Ninja","MinGW Makefiles"].includes(o.generator)) vars.CMAKE_MAKE_PROGRAM = slash(make)
  if (active) {
    const standards = {
      CMAKE_C_STANDARD: o.c,
      CMAKE_CXX_STANDARD: o.cpp,
      CMAKE_C_EXTENSIONS: "OFF",
      CMAKE_CXX_EXTENSIONS: "OFF",
      CMAKE_CXX_STANDARD_REQUIRED: "ON",
      CMAKE_C_STANDARD_REQUIRED: "ON",
    }
    if (toolchain) {
      vars.CPPPLUS_TARGET_ENV = "toolchain"
      Object.assign(vars, standards)
    } else {
      if (cross && !(o.targetTriple ?? "").trim())
        throw Error("交叉编译需要填写目标三元组，例如 aarch64-linux-gnu")
      Object.assign(vars, standards, {
        CMAKE_C_COMPILER: p.windows ? slash(p.windows.paths[cc] || cc) : cc,
        CMAKE_CXX_COMPILER: p.windows ? slash(p.windows.paths[cxx] || cxx) : cxx,
      })
      if (cross) {
        const triple = (o.targetTriple ?? "").trim()
        vars.CPPPLUS_TARGET_ENV = "cross"
        vars.CPPPLUS_TARGET_TRIPLE = triple
        vars.CMAKE_SYSTEM_NAME = "Linux"
        vars.CMAKE_SYSTEM_PROCESSOR = triple.split("-")[0]
        if (o.compiler === "Clang") {
          vars.CMAKE_C_COMPILER_TARGET = triple
          vars.CMAKE_CXX_COMPILER_TARGET = triple
        }
        const sysroot = resolvedPath(p.root, o.sysroot ?? "")
        if (sysroot) {
          vars.CMAKE_SYSROOT = sysroot
          vars.CMAKE_FIND_ROOT_PATH = sysroot
          vars.CMAKE_FIND_ROOT_PATH_MODE_PROGRAM = "NEVER"
          vars.CMAKE_FIND_ROOT_PATH_MODE_LIBRARY = "ONLY"
          vars.CMAKE_FIND_ROOT_PATH_MODE_INCLUDE = "ONLY"
          vars.CMAKE_FIND_ROOT_PATH_MODE_PACKAGE = "ONLY"
        }
      }
    }
  }
  if (vcpkg) {
    vars.VCPKG_TARGET_TRIPLET = target.vcpkgTriplet ?? host.defaultTriplet
    vars.CMAKE_TOOLCHAIN_FILE = slash(
      join(o.vcpkg, "scripts/buildsystems/vcpkg.cmake"),
    )
    if (toolchain) vars.VCPKG_CHAINLOAD_TOOLCHAIN_FILE = toolchainFile
    if (env !== "native") {
      const triplet = target.vcpkgTriplet ?? ""
      if (!triplet)
        throw Error(
          "交叉或自定义 Toolchain 使用 vcpkg 时需要填写 vcpkg 目标 triplet",
        )
      if (!/^[\w][\w.-]*$/.test(triplet) || triplet.includes(".."))
        throw Error("无效的 vcpkg 目标 triplet")
      vars.VCPKG_TARGET_TRIPLET = triplet
    }
    vars.VCPKG_INSTALLED_DIR = slash(
      join(p.root, envFolder, vars.VCPKG_TARGET_TRIPLET),
    )
    // vcpkg's manifest install otherwise runs on every configure and may
    // bootstrap host tools even when every requested port is already present
    // in the project environment. Set both states explicitly so a cached OFF
    // cannot leak into a later apply that actually needs an installation.
    const targetTriplet = vcpkgTargetTriplet(
      o,
      p.dependencies,
      host.defaultTriplet,
    )
    const installed = targetTriplet
      ? (p.dependencies?.installedByTarget?.[targetTriplet] ??
          (p.dependencies?.installed ?? []).filter((x) => x.triplet === targetTriplet))
      : []
    const names = new Set(installed.map((x) => x.name))
    vars.VCPKG_MANIFEST_INSTALL = o.ports.every((name) => names.has(name))
      ? "OFF"
      : "ON"
  } else if (toolchain) vars.CMAKE_TOOLCHAIN_FILE = toolchainFile
  return vars
}
export function sourceDirectory(p: Project) {
  return posix.dirname(p.cmakeGraph?.selected.build ?? "CMakeLists.txt")
}
export function manifestPath(p: Project) {
  return posix.join(sourceDirectory(p), "vcpkg.json")
}
export function presetPath(p: Project) {
  return posix.join(sourceDirectory(p), "CMakePresets.json")
}

export function cmakeArgs(
  p: Project,
  o: Options,
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> = currentHost(),
) {
  return [
    "-S",
    sourceDirectory(p),
    "-B",
    o.directory,
    "-G",
    o.generator,
    ...Object.entries(cmakeVars(p, o, host)).map(([k, v]) => "-D" + k + "=" + v),
  ]
}
const profile = {
  Debug: ["-g", "-O0"],
  Release: ["-O3", "-DNDEBUG"],
  RelWithDebInfo: ["-O2", "-g", "-DNDEBUG"],
  MinSizeRel: ["-Os", "-DNDEBUG"],
}
export function executableName(p: Project, name: string) {
  return p.windows && !/\.exe$/i.test(name) ? name + ".exe" : name
}

function prepareDirectories(p: Project, ...paths: string[]) {
  if (!p.windows) return call("准备目录", "mkdir", "-p", "--", ...paths)
  const script = "$ErrorActionPreference = 'Stop';" + paths.map(path =>
    "[void][IO.Directory]::CreateDirectory([IO.Path]::Combine($PWD.Path, '" + path.replace(/'/g, "''") + "'))"
  ).join(";")
  return call("准备目录", systemPowerShell, "-NoProfile", "-NonInteractive",
    "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"))
}

export function direct(p: Project, o: Options, src: string[], active = "") {
  const [cc, cxx] = compilers(o).map(bin => {
    if (!p.windows) return bin
    const executable = p.windows.paths[bin]
    if (!executable || !isAbsolute(executable)) throw Error("未找到编译器 " + bin)
    return executable
  })
  const commands: Command[] = [],
    database = [],
    objs: string[] = []
  const output = executableName(p, active
    ? active.slice(0, -extname(active).length)
    : (p.windows ? slash(o.program) : o.program) || "bin/" + o.name)
  const outputFolder = output.includes("/")
    ? output.slice(0, output.lastIndexOf("/"))
    : "."
  if (!active)
    commands.push(
      prepareDirectories(p, o.directory, outputFolder),
    )
  for (const [i, s] of src.entries()) {
    const c = isC(s),
      compiler = c ? cc : cxx,
      obj = o.directory + "/" + i + ".o"
    const args = [
      "-std=" + std(o, c),
      ...profile[o.build as keyof typeof profile],
      "-Isrc",
      "-Iinclude",
      ...list(o.warnings),
      ...list(o.defines).map((x) => "-D" + x),
      ...list(o.includes).map((x) => "-I" + x),
      ...list(o.flags),
      ...(o.sanitize
        ? ["-fsanitize=" + o.sanitize, "-fno-omit-frame-pointer"]
        : []),
    ]
    const input = "./" + relative(s)
    database.push({
      directory: p.root,
      file: s,
      arguments: [compiler, ...args, "-c", input, "-o", obj],
    })
    if (active) {
      if (active === s)
        commands.push(
          call("当前文件", compiler, ...args, input, "-o", "./" + output),
        )
    } else {
      commands.push(
        call("编译 " + s, compiler, ...args, "-c", input, "-o", obj),
      )
      objs.push(obj)
    }
  }
  if (!active)
    commands.push(
      call(
        "链接",
        src.every(isC) ? cc : cxx,
        ...objs,
        ...(o.sanitize ? ["-fsanitize=" + o.sanitize] : []),
        "-o",
        output,
      ),
    )
  return { commands, database, output }
}
function mergeArray(
  old: string | null,
  key: string,
  id: string,
  items: any[],
  version: string,
) {
  const values = json(old)[key] ?? []
  return patch(old, {
    version: json(old).version ?? version,
    [key]: [...values.filter((v: any) => !ownedLabel(v[id])), ...items],
  })
}
async function clearManaged(plan: Plan, file: string, key: string, id: string) {
  await plan.put(file, (s) => {
    if (s === null) return null
    const data = json(s)
    const items = Array.isArray(data[key]) ? data[key] : []
    const kept = items.filter((value: any) => !ownedLabel(value?.[id]))
    if (kept.length === items.length) return s
    if (
      !kept.length &&
      Object.keys(data).every((name) => name === "version" || name === key)
    )
      return null
    return patch(s, { [key]: kept })
  })
}

export async function selectDirectory(
  p: Project,
  o: Options,
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> = currentHost(),
) {
  if (modeStrategy(o.mode).cmake && p.cmakeGraph?.selected.build) {
    const base = o.directory
    for (let i=0; i<100; i++) {
      const candidate = i ? base+"-entry-"+i : base
      const cache = await read(join(p.root,relative(candidate),"CMakeCache.txt"))
      const home = cache?.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m)?.[1]
      if (!cache || sameHostPath(home, resolve(p.root, sourceDirectory(p)))) {
        o.directory = candidate
        break
      }
    }
  }
  if (!modeStrategy(o.mode).cmake || !(o.useVcpkg || o.ports.length)) return
  const cache = await read(
    join(p.root, relative(o.directory), "CMakeCache.txt"),
  )
  if (!cache) return
  const current = cache.match(/^CMAKE_TOOLCHAIN_FILE:[^=]+=(.+)$/m)?.[1]
  const desired = join(o.vcpkg, "scripts/buildsystems/vcpkg.cmake")
  const currentResolved = current ? resolve(p.root, current) : ""
  const desiredResolved = resolve(p.root, desired)
  if (sameHostPath(currentResolved, desiredResolved)) {
    const vars = cmakeVars(p, o, host)
    const installed = cache
      .match(/^VCPKG_INSTALLED_DIR:[^=]+=(.+)$/m)?.[1]
      ?.trim()
    if (sameHostPath(installed, vars.VCPKG_INSTALLED_DIR)) return
    const next = o.directory + "-venv-" + vars.VCPKG_TARGET_TRIPLET
    const other = await read(join(p.root, next, "CMakeCache.txt"))
    if (
      other &&
      !sameHostPath(other.match(/^VCPKG_INSTALLED_DIR:[^=]+=(.+)$/m)?.[1]?.trim(), vars.VCPKG_INSTALLED_DIR)
    )
      throw Error("备用目录已包含其他环境，请指定新的构建目录")
    o.directory = next
    return
  }
  const userToolchain =
    o.targetEnv === "toolchain" && o.toolchainFile?.trim()
      ? resolve(p.root, o.toolchainFile.trim())
      : ""
  if (currentResolved && !sameHostPath(currentResolved, userToolchain))
    throw Error("已有项目使用其他工具链，请先在工程中配置工具链串联")
  const next = o.directory + "-vcpkg"
  const other = await read(join(p.root, next, "CMakeCache.txt"))
  if (
    other &&
    !sameHostPath(other.match(/^CMAKE_TOOLCHAIN_FILE:[^=]+=(.+)$/m)?.[1], desired)
  )
    throw Error("备用目录已包含其他配置，请指定新的构建目录")
  o.directory = next
}
export function buildEnv(o: Options): Record<string, string> {
  const env: Record<string, string> = {}
  if (o.systemBinaries) env.VCPKG_FORCE_SYSTEM_BINARIES = "1"
  if (o.assetMirror && modeStrategy(o.mode).cmake && (o.useVcpkg || o.ports.length))
    env.X_VCPKG_ASSET_SOURCES = mirrorSource(o)
  return env
}

export async function configuredCompilers(
  root: string,
  build: string,
): Promise<{ c?: string; cxx?: string }> {
  const buildDir = isAbsolute(build) ? build : join(root, build)
  const cache = await read(join(buildDir, "CMakeCache.txt"))
  const value = (text: string | null, key: string) =>
    text
      ?.split(/\r?\n/)
      .map((line) => line.match(new RegExp(`^${key}:[^=]+=(.+)$`))?.[1])
      .find(Boolean) ?? undefined
  const result: { c?: string; cxx?: string } = {
    c: value(cache, "CMAKE_C_COMPILER"),
    cxx: value(cache, "CMAKE_CXX_COMPILER"),
  }
  if (result.c && result.cxx) return result
  const compilerDir = join(buildDir, "CMakeFiles")
  const versionDirs = await fs
    .readdir(compilerDir, { withFileTypes: true })
    .catch(() => [])
  for (const dir of versionDirs) {
    if (!dir.isDirectory()) continue
    for (const lang of ["C", "CXX"]) {
      const text = await read(
        join(compilerDir, dir.name, `CMake${lang}Compiler.cmake`),
      )
      const compiler = text?.match(
        /set\(CMAKE_(?:C|CXX)_COMPILER "([^"]+)"\)/,
      )?.[1]
      if (compiler && lang === "C") result.c ??= compiler
      if (compiler && lang === "CXX") result.cxx ??= compiler
    }
  }
  return result
}

export async function compilerDrivers(
  root: string,
  o: Options,
  build = o.directory,
  locate: ProgramLocator = hostPrograms,
): Promise<string[]> {
  const cmake = modeStrategy(o.mode).cmake
  const nativeWindows = process.platform === "win32" && (!cmake || o.targetEnv === "native")
  if (!cmake && !nativeWindows) return []
  const env = cmake ? o.targetEnv ?? "native" : "native"
  if (env === "native" && ((!nativeWindows && o.compiler !== "Custom") || o.compiler === "MSVC")) return []
  const configured = cmake ? await configuredCompilers(root, build) : { c: "", cxx: "" }
  const fromBuild = [configured.c, configured.cxx].filter(
    (x): x is string => !!x,
  )
  const resolveDriver = async (bin: string) => {
    if (isAbsolute(bin)) return bin
    if (bin.includes("/")) return resolve(root, bin)
    return locate.locate(bin, root)
  }
  if (fromBuild.length) {
    const resolved = (await Promise.all(fromBuild.map(resolveDriver))).filter(
      Boolean,
    )
    return [...new Set(resolved)]
  }
  if (env === "toolchain") return []
  const result: string[] = (
    await Promise.all(compilers(o).filter(Boolean).map(resolveDriver))
  ).filter(Boolean)
  return [...new Set(result)]
}

export function driverList(drivers: string[]) {
  return (process.platform === "win32" ? drivers.map(slash) : drivers).join(",")
}

export function analysisSettings(
  root: string,
  build: string,
  o: Options,
  old: Record<string, any>,
  drivers: string[] = [],
) {
  const path = resolve(root, build)
  const sub = projectRelative(root, path) ?? ""
  const local = !!sub
  const args = (old["clangd.arguments"] ?? []).filter(
    (a: string) =>
      !/^--(compile-commands-dir|clang-tidy|background-index|query-driver)(=|$)/.test(
        a,
      ),
  )
  return {
    "C_Cpp.default.compileCommands": local
      ? ws + sub + "/compile_commands.json"
      : join(path, "compile_commands.json"),
    "clangd.arguments": [
      ...args,
      "--background-index",
      ...(o.tidy ? ["--clang-tidy"] : []),
      "--compile-commands-dir=" + path,
      ...(drivers.length ? ["--query-driver=" + driverList(drivers)] : []),
    ],
  }
}

function cmakeSettings(p: Project, o: Options) {
  const settings: Record<string, any> = {
    "clangd.enable": o.clangd,
    "C_Cpp.intelliSenseEngine": o.clangd ? "disabled" : "default",
  }
  settings["cmake.useCMakePresets"] = "always"
  if (p.managed || !p.existing)
    settings["cmake.debugConfig"] = {
      args: list(o.args),
      cwd: "${workspaceFolder}",
      ...(usesMsvcAbi(o, p.dependencies) ? { type: "cppvsdbg" } :
        p.windows && !p.windows.gdb ? {} : { MIMode: "gdb", miDebuggerPath: windowsTool(p, "gdb") }),
    }
  return settings
}

async function planCmake(
  p: Project,
  o: Options,
  plan: Plan,
  intent: PlanIntent,
  source: string[],
  entries: string[],
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> = currentHost(),
) {
  let model: CmakeModel
  if (!p.existing) {
    model = buildCmakeModel(p, o, source, entries)
  } else if (p.managed) {
    model = intent.cmake ?? p.cmake!
    if (!model) throw Error("无法解析当前 CMakeLists.txt，不能生成受管格式")
  } else {
    model = p.cmake!
  }
  if (p.managed && intent.cmake) {
    const issues = cmakeSemanticIssues(model)
    if (issues.length) throw Error(issues.join("\n"))
  }
  if (!p.existing || p.managed)
    await plan.put("CMakeLists.txt", (current) => {
      checkSource(p, current)
      return renderCmake(model)
    })
  else if (p.dependencyFiles && intent.cmake) {
    await planDependencyFiles(plan, p, o, intent.cmake)
  }
  else if ((!p.cmakeGraph || allowsDependencies(p)) && p.linkBase && intent.cmake) {
    await plan.put("CMakeLists.txt", (current) => {
      checkSource(p, current)
      if (current === null) throw Error("CMakeLists.txt 已删除")
      return withLinkBlock(current, p.linkBase!, intent.cmake!)
    })
  }
  const useEnv = o.useVcpkg || o.ports.length > 0
  if (useEnv && !intent.dependenciesOnly && p.dependencies?.warning) throw Error(p.dependencies.warning)
  const src = sourceDirectory(p)
  const preserveOriginal = p.existing && !p.managed
  if (!intent.dependenciesOnly || JSON.stringify(p.options.ports) !== JSON.stringify(o.ports) ||
      JSON.stringify(p.options.links) !== JSON.stringify(o.links))
    if (!p.cmakeGraph || !preserveOriginal || allowsDependencies(p)) await manifest(plan, o, p.manifestSource, preserveOriginal, manifestPath(p))

  // Only the first vcpkg port needs new toolchain / install paths in the preset.
  if (intent.dependenciesOnly && (!useEnv || p.options.useVcpkg || p.options.ports.length))
    return plan

  await plan.put(presetPath(p), (s) => {
    const vars = cmakeVars(p, o, host)
    if (useEnv)
      vars.VCPKG_INSTALLED_DIR =
        "${sourceDir}/" + envFolder + "/" + vars.VCPKG_TARGET_TRIPLET
    const base = src === "." ? "${sourceDir}" : "${sourceDir}/" + posix.relative(src, ".")
    if (useEnv && src !== ".") {
      vars.VCPKG_INSTALLED_DIR = base + "/" + envFolder + "/" + vars.VCPKG_TARGET_TRIPLET
      vars.VCPKG_MANIFEST_DIR = "${sourceDir}"
    }
    const preset = {
      name: "cpp-plus",
      displayName: "vscode-cpp-autoenv",
      generator: o.generator,
      binaryDir: base + "/" + slash(o.directory),
      cacheVariables: vars,
      environment: buildEnv(o),
    }
    const data = json(s)
    const replace = (items: any[] = [], item: any) => [
      ...items.filter((v) => v.name !== "cpp-plus"),
      item,
    ]
    return patch(s, {
      version: Math.max(data.version ?? 2, 2),
      configurePresets: replace(data.configurePresets, preset),
      buildPresets: replace(data.buildPresets, {
        name: "cpp-plus",
        configurePreset: "cpp-plus",
      }),
    })
  })

  if (intent.dependenciesOnly) {
    await ignoreEnvironment(plan, o)
    return plan
  }
  const settings = cmakeSettings(p, o)
  if (p.cmakeGraph?.selected.build)
    settings["cmake.sourceDirectory"] = src === "." ? "${workspaceFolder}" : ws + src
  // CMake Tools may report an external build directory. Keep clangd aligned
  // until the user explicitly selects another directory.
  const settingsBuild = p.actualBuild && o.directory === p.options.directory
    ? p.actualBuild
    : o.directory
  const settingsDrivers = await compilerDrivers(p.root, o, settingsBuild)
  await plan.put(".vscode/settings.json", (s) => {
    const old = json(s)
    Object.assign(
      settings,
      analysisSettings(p.root, settingsBuild, o, old, settingsDrivers),
    )
    for (const key of ["[c]", "[cpp]"]) {
      settings[key] = {
        ...old[key],
        "editor.formatOnSave": o.format,
        "editor.defaultFormatter": o.format
          ? "xaver.clang-format"
          : o.clangd
            ? "llvm-vs-code-extensions.vscode-clangd"
            : "ms-vscode.cpptools",
      }
    }
    if (p.managed || !p.existing) {
      const debug = { ...old["cmake.debugConfig"], ...settings["cmake.debugConfig"] }
      if (p.windows && debug.type === "cppvsdbg" && !usesMsvcAbi(o, p.dependencies)) delete debug.type
      if (p.windows && (usesMsvcAbi(o, p.dependencies) || !p.windows.gdb)) {
        delete debug.MIMode
        delete debug.miDebuggerPath
      }
      settings["cmake.debugConfig"] = debug
    }
    return patch(s, settings)
  })
  await plan.put(".vscode/extensions.json", (s) =>
    patch(s, {
      recommendations: [
        ...new Set([...(json(s).recommendations ?? []), ...Object.keys(pack)]),
      ],
    }),
  )
  // CMake 的构建、调试和测试交给 CMake Tools；清理旧版本插件生成的条目。
  await clearManaged(plan, ".vscode/tasks.json", "tasks", "label")
  await clearManaged(plan, ".vscode/launch.json", "configurations", "name")

  if (o.extras || o.format)
    await plan.put(
      ".clang-format",
      (s) => s ?? "BasedOnStyle: " + o.style + "\n",
    )
  if (o.extras) {
    await plan.put(
      ".clang-tidy",
      (s) => s ?? "Checks: 'clang-analyzer-*,bugprone-*,performance-*'\n",
    )
    await plan.put(".clangd", (s) => s ?? "Index:\n  Background: Build\n")
  }
  await ignoreEnvironment(plan, o)
  return plan
}

async function ignoreEnvironment(plan: Plan, o: Options) {
  const useEnv = o.useVcpkg || o.ports.length > 0
  if (o.extras || useEnv)
    await plan.put(".gitignore", (s) => {
      const text =
        s ??
        (o.extras
          ? "/build/\n/bin/\n/.cache/\n/vcpkg_installed/\n/compile_commands.json\n"
          : "")
      if (!useEnv || /^\/?\.venv_cxx\/?\r?$/m.test(text)) return text
      const eol = text.includes("\r\n") ? "\r\n" : "\n"
      return (
        text +
        (text && !text.endsWith("\n") ? eol : "") +
        "/" +
        envFolder +
        "/" +
        eol
      )
    })
}

export async function scopedPlan(
  p: Project,
  o: Options,
  scope: Scope,
  intent: PlanIntent = {},
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> = currentHost(),
) {
  const plan = new Plan(p.root)
  if (scope === "none") return plan
  if (scope !== "settings") {
    await ensureWindowsCompilers(p, o)

    if (modeStrategy(o.mode).cmake && p.cmakeGraph && !p.cmakeGraph.files.length && p.cmakeGraph.diagnostics.length)
      throw Error(p.cmakeGraph.diagnostics.join("；"))
    if (modeStrategy(o.mode).cmake && p.cmakeGraph?.files.length && !p.cmakeGraph.selected.build)
      throw Error("请先在 CMake 工程结构中选择生成入口")
    // Never reuse or clear the previous toolchain's cache. Pick the same free
    // sibling for preview and apply, respecting explicit directory choices.
  if (scope === "full" && modeStrategy(o.mode).cmake && o.directory === p.options.directory &&
        toolchainChanged(p, o) && await read(await safe(p.root, join(relative(o.directory), "CMakeCache.txt"))) !== null) {
      const base = suggestedBuildDirectory(o)
      let directory = base
      for (let i = 2; await exists(await safe(p.root, directory)); i++)
        directory = base + "-" + i
      o.directory = directory
    }
  if (scope !== "dependencies" || !p.options.useVcpkg) await selectDirectory(p, o, host)
  return planFor(p, o, { ...intent, dependenciesOnly: scope === "dependencies" }, host)
  }
  // A change to editor preferences must not regenerate the project, or
  // replace a user's compile database path / query drivers.
  const changed = (key: keyof Options) => o[key] !== p.options[key]
  if (editorKeys.some(changed) || (p.managed && changed("args"))) {
    await plan.put(".vscode/settings.json", raw => {
      const old = json(raw)
      const settings: Record<string, unknown> = {}
      if (changed("clangd")) {
        settings["clangd.enable"] = o.clangd
        settings["C_Cpp.intelliSenseEngine"] = o.clangd ? "disabled" : "default"
      }
      if (changed("tidy") || changed("clangd"))
        settings["clangd.arguments"] = [
          ...(old["clangd.arguments"] ?? []).filter((a: string) => !/^--(clang-tidy|background-index)(=|$)/.test(a)),
          "--background-index", ...(o.tidy ? ["--clang-tidy"] : []),
        ]
      if (changed("format") || (changed("clangd") && !o.format))
        for (const key of ["[c]", "[cpp]"])
          settings[key] = {
            ...old[key],
            ...(changed("format") ? { "editor.formatOnSave": o.format } : {}),
            "editor.defaultFormatter": o.format ? "xaver.clang-format" :
              o.clangd ? "llvm-vs-code-extensions.vscode-clangd" : "ms-vscode.cpptools",
          }
      if (p.managed && changed("args"))
        settings["cmake.debugConfig"] = { ...old["cmake.debugConfig"], args: list(o.args) }
      return Object.keys(settings).length ? patch(raw, settings) : raw
    })
    if ((o.format && (changed("format") || changed("style"))) || (changed("extras") && o.extras))
      await plan.put(".clang-format", s => s ?? "BasedOnStyle: " + o.style + "\n")
    if (changed("extras") && o.extras) {
      await plan.put(".clang-tidy", s => s ?? "Checks: 'clang-analyzer-*,bugprone-*,performance-*'\n")
      await plan.put(".clangd", s => s ?? "Index:\n  Background: Build\n")
      await ignoreEnvironment(plan, o)
    }
  }
  if (changed("assetMirror") || changed("systemBinaries")) {
    const env = buildEnv(o)
  if (modeStrategy(o.mode).cmake && (p.managed || p.buildReady))
      await plan.put(presetPath(p), raw => {
        const presets = json(raw).configurePresets
        if (!presets?.some((v: any) => v.name === "cpp-plus"))
          throw Error("受管 Preset 已变化，请重新检测")
        for (const preset of presets) if (preset.name === "cpp-plus") {
          const environment = { ...preset.environment }
          for (const k of Object.keys(buildEnv(p.options))) delete environment[k]
          preset.environment = { ...environment, ...env }
        }
        return patch(raw, { configurePresets: presets })
      })
  }
  return plan
}

export async function planFor(
  p: Project,
  o: Options,
  intent: PlanIntent = {},
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> = currentHost(),
) {
  const strategy = modeStrategy(o.mode)
  if (o.compiler === "MSVC" && strategy.plan !== "manual" &&
      (!p.windows || strategy.plan !== "cmake" || o.generator !== "Ninja" || o.targetEnv !== "native"))
    throw Error("MSVC 需要在 Windows 开发者命令提示符中使用 CMake、Ninja 和本机编译")
  await ensureWindowsCompilers(p, o)
  if (strategy.plan === "manual") return planEditor(p, o, new Plan(p.root))
  if (strategy.plan === "cmake") {
    await assertCmakeUnchanged(p)
    assertSources(p.options, o)
  }
  if (!/^[\w-]+$/.test(o.name) || !(/^\d+$/.test(o.c) && /^\d+$/.test(o.cpp)))
    throw Error("请检查工程名和语言标准")
  relative(o.directory)
  if (o.directory.split(/[\\/]/).includes(envFolder))
    throw Error("构建目录不能放在 .venv_cxx 内")
  if (o.program) relative(o.program)
  const plan = new Plan(p.root)
  const initial = initialSource(p, o)
  const source = initial.source,
    entries = initial.entries
  if (initial.created)
    await plan.put(initial.created.file, (s) => s ?? initial.created!.content)

  if (strategy.plan === "cmake")
    return planCmake(p, o, plan, intent, source, entries, host)

  if (o.system.length) throw Error("依赖自动链接需要 CMake 模式")
  const commands: Command[] = [],
    launches: any[] = [],
    tasks: any[] = []
  const buildLabel = prefix + "构建"
  function launch(name: string, program: string, task: string) {
    const vsdbg = !!p.windows && usesMsvcAbi(o, p.dependencies)
    // Build tasks remain usable even without a debugger.
    if (p.windows && !p.windows.gdb && !vsdbg) return
    launches.push({
      name: prefix + (vsdbg && name === "GDB" ? "Windows" : name),
      type: vsdbg ? "cppvsdbg" : "cppdbg",
      request: "launch",
      program,
      args: list(o.args),
      cwd: "${workspaceFolder}",
      externalConsole: false,
      preLaunchTask: task,
      ...(!vsdbg && {
        MIMode: "gdb",
        miDebuggerPath: windowsTool(p, "gdb"),
        setupCommands: [{ text: "-enable-pretty-printing", ignoreFailures: true }],
      }),
    })
  }
  function task(c: Command, main = false) {
    tasks.push({
      type: "process",
      ...c,
      options: { cwd: "${workspaceFolder}", env: buildEnv(o) },
      problemMatcher: ["$gcc"],
      ...(main ? { group: { kind: "build", isDefault: true } } : {}),
    })
  }
  if (strategy.plan === "make") {
    commands.push(call("Make", windowsTool(p, "make"), "-j4"))
    launch("GDB", ws + executableName(p, o.program || "bin/" + o.name), buildLabel)
  } else {
    if (!source.length) throw Error("请先添加源文件")
    const d = direct(p, o, source)
    await plan.put(
      "compile_commands.json",
      () => JSON.stringify(d.database, null, 2) + "\n",
    )
    if (strategy.plan === "active") {
      for (const c of [false, true]) {
        const s = source.find((f) => isC(f) === c)
        if (!s) continue
        const cmd = direct(p, o, source, s).commands[0]
        cmd.label = prefix + (c ? "当前 C" : "当前 C++")
        cmd.args.splice(
          -3,
          3,
          "${file}",
          "-o",
          executableName(p, "${fileDirname}/${fileBasenameNoExtension}"),
        )
        task(cmd, !tasks.length)
        launch(
          c ? "当前 C" : "当前 C++",
          executableName(p, "${fileDirname}/${fileBasenameNoExtension}"),
          cmd.label,
        )
      }
    } else {
      commands.push(...d.commands)
      launch("GDB", ws + d.output, buildLabel)
    }
  }
  if (commands.length) {
    commands.forEach((c) => task(c))
    tasks.push({
      label: buildLabel,
      dependsOrder: "sequence",
      dependsOn: commands.map((c) => c.label),
      group: { kind: "build", isDefault: true },
      problemMatcher: [],
    })
  }
  await plan.put(".vscode/tasks.json", (s) => {
    if (
      json(s).tasks?.some(
        (v: any) => !ownedLabel(v.label) && v.group?.isDefault,
      )
    )
      for (const t of tasks) if (t.group) t.group.isDefault = false
    return mergeArray(s, "tasks", "label", tasks, "2.0.0")
  })
  await plan.put(".vscode/launch.json", (s) =>
    mergeArray(s, "configurations", "name", launches, "0.2.0"),
  )
  return planEditor(p, o, plan)
}

async function planEditor(p: Project, o: Options, plan: Plan) {
  const manual = modeStrategy(o.mode).plan === "manual"
  const settings: Record<string, unknown> = {
    "clangd.enable": o.clangd,
    "C_Cpp.intelliSenseEngine": o.clangd ? "disabled" : "default",
  }
  const drivers = p.windows && !manual ? await compilerDrivers(p.root, o) : []
  if (!manual)
    settings["C_Cpp.default.compileCommands"] = ws + "compile_commands.json"
  await plan.put(".vscode/settings.json", (s) => {
    const old = json(s)
    const args = (old["clangd.arguments"] ?? []).filter(
      (a: string) =>
        !/^--(clang-tidy|background-index)(=|$)/.test(a) &&
        (!drivers.length || !a.startsWith("--query-driver=")) &&
        (manual || !/^--compile-commands-dir(=|$)/.test(a)),
    )
    settings["clangd.arguments"] = [
      ...args,
      "--background-index",
      ...(o.tidy ? ["--clang-tidy"] : []),
      ...(manual ? [] : ["--compile-commands-dir=" + p.root]),
      ...(drivers.length ? ["--query-driver=" + driverList(drivers)] : []),
    ]
    for (const key of ["[c]", "[cpp]"]) {
      settings[key] = {
        ...old[key],
        "editor.formatOnSave": o.format,
        "editor.defaultFormatter": o.format
          ? "xaver.clang-format"
          : o.clangd
            ? "llvm-vs-code-extensions.vscode-clangd"
            : "ms-vscode.cpptools",
      }
    }
    return patch(s, settings)
  })
  await plan.put(".vscode/extensions.json", (s) =>
    patch(s, {
      recommendations: [
        ...new Set([...(json(s).recommendations ?? []), ...Object.keys(pack)]),
      ],
    }),
  )
  if (o.extras || o.format)
    await plan.put(
      ".clang-format",
      (s) => s ?? "BasedOnStyle: " + o.style + "\n",
    )
  if (o.extras) {
    await plan.put(
      ".clang-tidy",
      (s) => s ?? "Checks: 'clang-analyzer-*,bugprone-*,performance-*'\n",
    )
    await plan.put(".clangd", (s) => s ?? "Index:\n  Background: Build\n")
    await plan.put(
      ".gitignore",
      (s) =>
        s ??
        "/build/\n/bin/\n/.cache/\n/vcpkg_installed/\n/compile_commands.json\n",
    )
  }
  return plan
}
