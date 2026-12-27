import { ensureWindowsCompilers, peArchitecture, windowsGdbSources, windowsTool, windowsTriplet } from "./host/windows"
import { portRequirements } from "./platform"
import { hostPrograms, type ProgramLocator } from "./host/programs"
import { currentHost, type HostEnvironment } from "./host/environment"
import {
  hostProcess,
  type ProcessRunner,
} from "./host/process"
import { projectRelative, sameHostPath } from "./host/paths"
import { targetFacts, vcpkgHostTriplet, compilerTriplet, usesMsvcAbi } from "./target/facts"
import { assertNever, modeStrategy } from "./build/modes"
import { checkAdditions } from "./dependencyCheck"
import { additions, type Scope } from "./scope"
import * as fs from "node:fs/promises"
import { dirname, isAbsolute, join, resolve, relative as rel } from "node:path"
import { relative as relFile, read, exists, commit, safe, json, patch } from "./io"
import {
  installedPackages,
  dependencyEnvironment,
} from "./packages"
import { allowsDependencies, Project, Options, suggestedBuildDirectory, envFolder } from "./model"
import { targets, ignored, isC, probeVcpkg } from "./inspect"
import {
  analysisSettings,
  assertCmakeUnchanged,
  cmakeVars,
  compilerDrivers,
  driverList,
  compileConfigActive,
  configuredCompilers,
  direct,
  executableName,
  MANAGED_CMAKE_VARIABLES,
  cmakeArgs,
  sourceDirectory,
  presetPath,
  planFor,
  scopedPlan,
  selectDirectory,
  buildEnv,
  PlanIntent,
} from "./generate"
import type { CmakeModel } from "./cmake"
export type Log = ((line: string) => void) & { write?: (chunk: string) => void }
type EngineHost = Pick<
  HostEnvironment,
  "arch" | "defaultTriplet" | "hostTriplet"
> & { env?: HostEnvironment["env"]; os?: HostEnvironment["os"] }

function runner(log: Log, process: ProcessRunner = hostProcess) {
  return async (
    cwd: string,
    file: string,
    args: string[],
    timeout?: number,
    env?: Record<string, string>,
  ) => {
    if (log.write)
      log(
        "$ " +
          [file, ...args]
            .map((a) => (/^[\w./+=:-]+$/.test(a) ? a : JSON.stringify(a)))
            .join(" "),
      )
    try {
      return await process(cwd, file, args, timeout, env, log.write)
    } finally {
      log.write?.("\n")
    }
  }
}
// CMake Tools can be silent while vcpkg fetches its own build tools.
function watchDownloads(
  o: Options,
  log: Log,
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const dir = environment.VCPKG_DOWNLOADS || join(o.vcpkg, "downloads")
  const start = Date.now()
  let active = true,
    checking = false
  const timer = setInterval(async () => {
    if (checking) return
    checking = true
    try {
      const parts = (await fs.readdir(dir).catch(() => [] as string[])).filter(
        (x) => /^[\w.+-]+\.part$/.test(x),
      )
      const progress: string[] = []
      for (const file of parts.slice(-50)) {
        const info = await fs.stat(join(dir, file)).catch(() => null)
        if (info && info.mtimeMs >= start)
          progress.push(
            file.replace(/\.\d+\.part$/, "") +
              " · " +
              (info.size / 1048576).toFixed(1) +
              " MiB",
          )
      }
      const seconds = Math.floor((Date.now() - start) / 1000)
      if (active && (progress.length || seconds >= 60))
        log(
          "配置中 · " +
            seconds +
            " 秒 · " +
            (progress.length
              ? "vcpkg 下载目录 · " + progress.slice(-3).join("，")
              : "请查看 CMake Tools 输出，检查构建进度或其他 vcpkg 进程是否占用锁"),
        )
    } finally {
      checking = false
    }
  }, 15000)
  return () => {
    active = false
    clearInterval(timer)
  }
}
export type EngineHooks = {
  beforeCommit?: (files: string[]) => void | Promise<void>
  onCommitted?: () => PromiseLike<void>
  /** Re-checked immediately before removing a cache after overwrite confirmation. */
  authorizeCacheOverwrite?: () => void | Promise<void>
  /** Non-interactive process adapter; tests can inject without changing PATH. */
  process?: ProcessRunner
  configure?: (
    p: Project,
    o: Options,
    log: Log,
    refresh?: import("./presets").PresetRefresh,
  ) => Promise<string | void>
  build?: (p: Project, o: Options, log: Log) => Promise<void>
}
export type ApplyIntent = PlanIntent & {
  scope?: Scope
  omitted?: ReadonlySet<string>
  /** Confirmed by the user after CacheConflictError: clear the old cache and reconfigure in place. */
  overwriteCache?: boolean
}

export class CacheConflictError extends Error {
  constructor(
    public dir: string,
    public actualHome: string | undefined,
    public actualGenerator: string | undefined,
    public wantedHome: string,
    public wantedGenerator: string,
  ) {
    super("已有缓存属于其他工程或生成器，请换一个构建目录")
    this.name = "CacheConflictError"
  }
}

const ELF_MACHINE_NAMES: Record<number, string> = {
  3: "x86",
  8: "MIPS",
  20: "PowerPC",
  21: "PowerPC64",
  40: "ARM",
  62: "x86-64",
  183: "AArch64",
  243: "RISC-V",
}

/** 由三元组前缀或 Node 架构名推导 ELF e_machine。 */
export function elfMachineForTarget(
  target: string,
): { code: number; name: string } | undefined {
  const token = target.trim().toLowerCase().split("-")[0]
  if (!token) return undefined
  if (/^(aarch64|arm64)/.test(token))
    return { code: 183, name: ELF_MACHINE_NAMES[183] }
  if (/^arm/.test(token)) return { code: 40, name: ELF_MACHINE_NAMES[40] }
  if (/^riscv/.test(token)) return { code: 243, name: ELF_MACHINE_NAMES[243] }
  if (/^(x86_64|amd64|x64)/.test(token))
    return { code: 62, name: ELF_MACHINE_NAMES[62] }
  if (/^(i[3-6]86|x86|ia32)/.test(token))
    return { code: 3, name: ELF_MACHINE_NAMES[3] }
  return undefined
}

async function readElfMachine(file: string): Promise<number | undefined> {
  let handle
  try {
    handle = await fs.open(file, "r")
    const header = Buffer.alloc(20)
    const { bytesRead } = await handle.read(header, 0, 20, 0)
    if (bytesRead < 20 || header.subarray(0, 4).toString("hex") !== "7f454c46")
      return undefined
    const little = header[5] !== 2
    return little ? header.readUInt16LE(18) : header.readUInt16BE(18)
  } finally {
    await handle?.close()
  }
}

async function configuredTriple(root: string, dbdir: string, run: ProcessRunner) {
  const binary = await configuredCompilers(root, dbdir)
  const compiler = binary.c || binary.cxx
  if (!compiler) return ""
  return (await run(root, compiler, ["-dumpmachine"], 4000).catch(() => ""))
    .trim().split(/\r?\n/)[0]
}

async function executables(
  root: string,
  sub = "",
  depth = 0,
): Promise<string[]> {
  const result: string[] = []
  for (const item of await fs.readdir(join(root, sub), {
    withFileTypes: true,
  })) {
    const name = join(sub, item.name)
    if (
      item.isDirectory() &&
      depth < 3 &&
      (!ignored.test(item.name) || item.name === "bin" || item.name === "build")
    )
      result.push(...(await executables(root, name, depth + 1)))
    if (item.isFile() && !/\.(so|a|o)(\.|$)/.test(name)) {
      const full = join(root, name)
      if (process.platform === "win32") {
        if (/\.exe$/i.test(name) && await peArchitecture(full)) result.push(name)
        continue
      }
      if (!((await fs.stat(full)).mode & 0o111)) continue
      const handle = await fs.open(full, "r")
      try {
        const data = Buffer.alloc(4)
        await handle.read(data)
        if (data.toString("hex") === "7f454c46") result.push(name)
      } finally {
        await handle.close()
      }
    }
  }
  return result
}
export async function preflight(
  p: Project,
  o: Options,
  isolated = false,
  overwriteCache = false,
  locate: ProgramLocator = hostPrograms,
  host: EngineHost = currentHost(),
  authorizeOverwrite?: () => void | Promise<void>,
) {
  const strategy = modeStrategy(o.mode)
  if (strategy.preflight === "none") return
  const root = p.root
  await safe(root, o.directory)
  if (strategy.preflight === "cmake") {
    const dir = join(root, o.directory)
    let cache = isolated ? null : await read(join(dir, "CMakeCache.txt"))
    const home = cache?.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m)?.[1]
    const generator = cache?.match(/^CMAKE_GENERATOR:INTERNAL=(.*)$/m)?.[1]
    const sourceDir = p.cmakeGraph?.selected.build
      ? resolve(root, dirname(p.cmakeGraph.selected.build))
      : root
    const conflict =
      (home && !sameHostPath(home, sourceDir)) ||
      (generator && generator !== o.generator)
    if (conflict) {
      if (!overwriteCache)
        throw new CacheConflictError(
          dir,
          home,
          generator,
          sourceDir,
          o.generator,
        )
      // A confirmed overwrite removes only CMake's own cache/state. Build
      // artifacts and unrelated files in the directory are left untouched.
      await authorizeOverwrite?.()
      await fs.rm(join(dir, "CMakeCache.txt"), { force: true })
      await fs.rm(join(dir, "CMakeFiles"), { recursive: true, force: true })
      cache = null
    }
    if (cache && compileConfigActive(p, o)) {
      const vars = cmakeVars(p, o, host)
      const configured = await configuredCompilers(root, dir)
      const cacheValues = new Map<string, string>()
      for (const line of cache.split(/\r?\n/)) {
        const match = line.match(/^([A-Za-z0-9_]+):[^=]+=(.*)$/)
        if (match) cacheValues.set(match[1], match[2].trim())
      }
      const cached = (key: string) => cacheValues.get(key)
      const actualPath = async (value: string) => {
        let bin = value
        if (!isAbsolute(bin)) {
          const found = await locate.locate(bin, root)
          if (!found) return ""
          bin = found
        }
        return fs.realpath(bin).catch(() => bin)
      }
      const changed: string[] = []
      const toolchainMode = (o.targetEnv ?? "native") === "toolchain"
      if (!toolchainMode) {
        for (const [key, have] of [
          ["CMAKE_C_COMPILER", configured.c],
          ["CMAKE_CXX_COMPILER", configured.cxx],
        ] as const) {
          const want = vars[key]
          if (!want || !have) continue
          const a = await actualPath(want)
          const b = await actualPath(have)
          if (!a) throw Error("找不到编译器 " + want)
          if (!sameHostPath(a, b)) changed.push(key)
        }
      }
      const managedKeys = toolchainMode
        ? [
            "CPPPLUS_TARGET_ENV",
            "CMAKE_TOOLCHAIN_FILE",
            "VCPKG_CHAINLOAD_TOOLCHAIN_FILE",
            "VCPKG_TARGET_TRIPLET",
            "VCPKG_INSTALLED_DIR",
          ]
        // Standards and build type can be updated in-place. Only a change
        // to the toolchain / target platform requires a fresh build tree.
        : MANAGED_CMAKE_VARIABLES.filter(
            key => !/^CMAKE_(BUILD_TYPE|EXPORT_COMPILE_COMMANDS|C(XX)?_(COMPILER|STANDARD(_REQUIRED)?|EXTENSIONS))$/.test(key),
          )
      const pathKeys = new Set([
        "CMAKE_TOOLCHAIN_FILE",
        "VCPKG_CHAINLOAD_TOOLCHAIN_FILE",
        "VCPKG_INSTALLED_DIR",
        "CMAKE_SYSROOT",
        "CMAKE_FIND_ROOT_PATH",
      ])
      const legacyMarker = !cached("CPPPLUS_TARGET_ENV")
      for (const key of managedKeys) {
        const want = vars[key]
        const have = cached(key)
        if (want === undefined && have === undefined) continue
        if (
          legacyMarker &&
          (key === "CPPPLUS_TARGET_ENV" || key === "CPPPLUS_TARGET_TRIPLE") &&
          want &&
          !have
        )
          continue
        if (want === undefined || have === undefined) {
          changed.push(key)
          continue
        }
        if (pathKeys.has(key)) {
          if (!sameHostPath(resolve(root, have), resolve(root, want))) changed.push(key)
        } else if (want !== have) changed.push(key)
      }
      if (changed.length)
        throw Error(
          "编译器或工具链已变更，当前构建目录的 CMakeCache 属于旧配置（" +
            changed.join("、") +
            "）。请改用独立构建目录，例如 " +
            suggestedBuildDirectory(o) +
            " 后重试",
        )
    }
    if (o.useVcpkg || o.ports.length) {
      const state = await dependencyEnvironment(root, host)
      if (state.warning) throw Error(state.warning)
      const check = await probeVcpkg(o.vcpkg, 6000, host.env ?? process.env)
      if (check.state !== "ready")
        throw Error("vcpkg " + check.message + "，请查看工具链页面")
      if (!(await exists(join(o.vcpkg, "scripts/buildsystems/vcpkg.cmake"))))
        throw Error("找不到 vcpkg.cmake，请检查 vcpkg 根目录")
      const triplet = cmakeVars(p, o, host).VCPKG_TARGET_TRIPLET
      await safe(root, join(envFolder, triplet))
    }
  }
  if (strategy.preflight === "make" && !p.make) throw Error("找不到 Makefile")
}

export function missingVcpkgPorts(
  status: string | null,
  ports: string[],
  triplet?: string,
) {
  const installed = new Set(
    installedPackages(status)
      .filter((pkg) => !triplet || pkg.triplet === triplet)
      .map((pkg) => pkg.name),
  )
  return ports.filter((name) => !installed.has(name))
}

/** 配置完成后把 CMake Tools 实际使用的构建目录同步到选项与分析工具配置。 */
export async function syncBuildDirectory(
  root: string,
  o: Options,
  snapshot: string,
  log: Log,
  changes: { file: string; before: string | null; after: string | null }[],
  actualBuild: string,
  beforeCommit?: EngineHooks["beforeCommit"],
) {
  actualBuild = resolve(root, actualBuild)
  const relativeBuild = projectRelative(root, actualBuild)
  const inside = !!relativeBuild
  // 选项中的相对路径会用于写文件，外部目录仅用于读取和语言服务。
  if (inside) o.directory = relativeBuild
  const file = ".vscode/settings.json"
  const before = await read(join(root, file))
  if (before === null) return
  const updates: Record<string, unknown> = analysisSettings(
    root,
    actualBuild,
    o,
    json(before),
    await compilerDrivers(root, o, actualBuild),
  )
  const after = patch(before, updates)
  if (after !== before) {
    log(
      "同步 CMake Tools 实际构建目录 · " +
        (inside ? relativeBuild : actualBuild),
    )
    await beforeCommit?.([file])
    await commit(root, [{ file, before, after }], snapshot, changes)
  }
}

export async function applyConfig(
  p: Project,
  o: Options,
  snapshot: string,
  log: Log,
  intent: ApplyIntent = {},
  hooks: EngineHooks = {},
  host: EngineHost = currentHost(),
) {
  const run = runner(log, hooks.process)
  const strategy = modeStrategy(o.mode)
  if (intent.scope === "none") return []
  const include = (c: {file: string}) => !intent.omitted?.has(c.file)
  if (intent.scope === "settings") {
    const plan = await scopedPlan(p, o, intent.scope, intent, host)
    plan.changes = plan.changes.filter(include)
    await hooks.beforeCommit?.(plan.changes.map(c => c.file))
    await commit(p.root, plan.changes, snapshot)
    if (plan.changes.length) await hooks.onCommitted?.()
    log("已更新设置，未执行项目配置或构建")
    return plan.changes
  }
  await ensureWindowsCompilers(p, o)
  const initialDir = o.directory
  if (!intent.scope) await selectDirectory(p, o, host)
  const scoped = intent.scope && await scopedPlan(p, o, intent.scope, intent, host)
  if (o.directory !== initialDir) log("已切换到独立构建目录 · " + o.directory)
  const delta = intent.scope === "dependencies" && intent.cmake && additions(p, o, intent.cmake)
  const systemOnly = delta && !delta.ports.length && delta.libs.every(lib => lib.startsWith("PkgConfig::"))
  await preflight(
    p,
    systemOnly ? { ...o, useVcpkg: false, ports: [] } : o,
    !!delta,
    !!intent.overwriteCache,
    undefined,
    host,
    hooks.authorizeCacheOverwrite,
  )
  const plan = scoped || await planFor(p, o, intent, host)
  if (plan.changes.some(c=>!include(c) && /(^|\/)(CMakeLists\.txt|CMakePresets\.json|vcpkg\.json)$/.test(c.file)) &&
      (delta || (intent.cmake && JSON.stringify(p.cmake)!==JSON.stringify(intent.cmake))))
    throw Error("依赖声明、清单和预设必须一起应用")
  plan.changes = plan.changes.filter(include)
  const root = p.root
  const previous = json(await read(join(root, ".vscode/settings.json")))
  const changes = plan.changes
  // The vcpkg marker is a pre-commit side effect; revalidate write access
  // before touching it as well. The main save repeats the hook immediately
  // before committing the plan.
  if (intent.scope !== "dependencies" && strategy.apply === "cmake" &&
      (o.useVcpkg || o.ports.length))
    await hooks.beforeCommit?.(changes.map((c) => c.file))
  if (intent.scope !== "dependencies" && strategy.apply === "cmake" && (o.useVcpkg || o.ports.length)) {
    const triplet = cmakeVars(p, o, host).VCPKG_TARGET_TRIPLET
    const folder = await safe(root, join(envFolder, triplet))
    await fs.mkdir(folder, { recursive: true })
    const marker = await safe(root, join(envFolder, triplet, ".cpp-plus"))
    if (!(await exists(marker)))
      await fs.writeFile(marker, "1\n", { flag: "wx" })
    log("同步项目依赖 · " + folder)
    log(
      "vcpkg 下载 · " +
        (o.assetMirror || "默认源") +
        (o.systemBinaries ? " · 使用系统工具" : " · 自动获取构建工具"),
    )
  }
  const authorizeChanges = () => hooks.beforeCommit?.(changes.map(c => c.file))
  const save = async () => {
    if (delta) await assertCmakeUnchanged(p)
    await authorizeChanges()
    await commit(root, changes, snapshot)
  }
  if (intent.scope === "dependencies") {
    if (!allowsDependencies(p) || !intent.cmake) throw Error("请先授权编辑目标所在的 CMakeLists.txt")
    const stop =
      !systemOnly && o.useVcpkg
        ? watchDownloads(o, log, host.env ?? process.env)
        : undefined
    try {
      await checkAdditions(
        p,
        o,
        intent.cmake,
        plan,
        log,
        save,
        host,
        hooks.process ?? hostProcess,
        authorizeChanges,
      )
    } finally {
      stop?.()
    }
  } else await save()
  if (changes.length) await hooks.onCommitted?.()
  log("已写入 " + changes.length + " 个文件")
  if (previous["clangd.enable"] !== o.clangd)
    log("语言服务设置已更新，建议重新加载窗口")
  if (strategy.apply === "manual" || intent.scope === "dependencies") return changes
  let db = join(root, "compile_commands.json")
  if (strategy.apply === "cmake") {
    let actualBuild: string | undefined
    if (hooks.configure) {
      const stop =
        o.useVcpkg || o.ports.length
          ? watchDownloads(o, log, host.env ?? process.env)
          : undefined
      try {
        const modified = changes.find((c) => c.file === presetPath(p))
        const refresh = modified
          ? {
              environment: buildEnv(o),
              previousKeys: Object.keys(
                json(modified.before).configurePresets?.find(
                  (x: { name: string }) => x.name === "cpp-plus",
                )?.environment ?? {},
              ),
            }
          : undefined
        actualBuild = (await hooks.configure(p, o, log, refresh)) || undefined
      } finally {
        stop?.()
      }
    } else {
      log("正在配置 CMake 并导出编译数据库…")
      const q = await safe(root, o.directory + "/.cmake/api/v1/query")
      await fs.mkdir(q, { recursive: true })
      await fs.writeFile(
        await safe(root, o.directory + "/.cmake/api/v1/query/codemodel-v2"),
        "",
      )
      await run(root, "cmake", cmakeArgs(p, o, host), 1800000, buildEnv(o))
      actualBuild = join(root, o.directory)
    }
    if (p.cmakeGraph?.selected.build) {
      const cache = await read(join(resolve(root, actualBuild || o.directory), "CMakeCache.txt"))
      const home = cache?.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m)?.[1]
      if (!sameHostPath(home, resolve(root, sourceDirectory(p))))
        throw Error("CMake Tools 尚未加载所选入口，请检查 cmake.sourceDirectory 后重新配置")
    }
    if (actualBuild && !intent.omitted?.has(".vscode/settings.json")) {
      const firstWrite = !changes.length
      await syncBuildDirectory(
        root,
        o,
        snapshot,
        log,
        changes,
        actualBuild,
        hooks.beforeCommit,
      )
      if (firstWrite && changes.length) await hooks.onCommitted?.()
    }
    const buildDir = resolve(root, actualBuild || o.directory)
    p.actualBuild = buildDir
    if (o.useVcpkg || o.ports.length) {
      const cache = await read(join(buildDir, "CMakeCache.txt"))
      const location = cache
        ?.match(/^VCPKG_INSTALLED_DIR:[^=]+=(.+)$/m)?.[1]
        ?.trim()
      const architecture = cmakeVars(p, o, host).VCPKG_TARGET_TRIPLET
      const target = cache
        ?.match(/^VCPKG_TARGET_TRIPLET:[^=]+=(.+)$/m)?.[1]
        ?.trim()
      if (
        !location ||
        !sameHostPath(resolve(root, location), join(root, envFolder, architecture)) ||
        target !== architecture
      )
        throw Error(
          "CMake 未使用预期的 .venv_cxx 环境，请检查当前预设和构建目录",
        )
      const status = await read(
        await safe(root, join(envFolder, architecture, "vcpkg/status")),
      )
      const hostTriplet = vcpkgHostTriplet(
        cache?.match(/^VCPKG_HOST_TRIPLET:[^=]+=(.+)$/m)?.[1]?.trim(),
        p.dependencies,
        host,
      )
      const requiredByTriplet = new Map<string, string[]>()
      for (const name of o.ports) {
        const { required, unknown } = portRequirements(
          p,
          name,
          architecture,
          hostTriplet,
        )
        for (const t of required) {
          if (!requiredByTriplet.has(t)) requiredByTriplet.set(t, [])
          requiredByTriplet.get(t)!.push(name)
        }
        for (const t of unknown)
          if (missingVcpkgPorts(status, [name], t).length)
            throw Error(
              "无法确认 " + name + " 的平台条件，请检查清单和 triplet " + t,
            )
      }
      const missing = [...requiredByTriplet].flatMap(([t, names]) =>
        missingVcpkgPorts(status, names, t).map((name) => name + ":" + t),
      )
      if (missing.length)
        throw Error(
          "vcpkg 未安装以下依赖，请检查工具链和清单配置 " + missing.join(", "),
        )
      log(
        "✓ .venv_cxx 已同步 · " +
          architecture +
          " · " +
          (o.ports.join(", ") || "空环境"),
      )
    }
    p.targets = await targets(root, buildDir)
    db = join(buildDir, "compile_commands.json")
    if (!(await exists(db)) && !(await interfaceOnly(buildDir)))
      throw Error("未生成 compile_commands.json，请确认 CMake Tools 已成功配置")
    if (o.target && !p.targets.some((t) => t.name === o.target))
      throw Error("找不到选定目标 " + o.target)
  } else if (strategy.apply === "make") {
    const capture = p.versions.bear && !intent.omitted?.has("compile_commands.json")
    if (!p.windows && capture) {
      log("Bear 正在捕获 make -B 的完整编译命令…")
      await safe(root, "compile_commands.json")
      const staging = ".vscode/bear-" + Date.now() + ".json"
      try {
        await run(root, "bear", [
          "--output",
          staging,
          "--",
          "make",
          "-B",
          "-j4",
        ])
        const content = await read(join(root, staging))
        if (!content || !JSON.parse(content).length)
          throw Error("未捕获到编译命令")
        const before = await read(db)
        if (content !== before) {
          const extra = {
            file: "compile_commands.json",
            before,
            after: content,
          }
          await hooks.beforeCommit?.([extra.file])
          await commit(root, [extra], snapshot, changes)
        }
      } finally {
        await fs.rm(join(root, staging), { force: true })
      }
      if (!o.program) {
        const bins = await executables(root)
        if (bins.length === 1) o.program = bins[0]
        else log("检测到 " + bins.length + " 个可执行文件，请检查程序路径")
      }
      const latest = await planFor(p, o, {}, host)
      const launch = latest.changes.filter(
        (c) => c.file === ".vscode/launch.json" && include(c),
      )
      await hooks.beforeCommit?.(launch.map((c) => c.file))
      await commit(root, launch, snapshot, changes)
    } else if (p.windows) log("已生成 Make 任务，验证时构建")
    else if (!(await exists(db)))
      throw Error("已生成 Make 任务。请安装 Bear 后再次应用以生成编译数据库")
    else log("当前沿用已有编译数据库。安装 Bear 可以重新捕获")
  } else if (strategy.apply !== "databaseOnly") {
    assertNever(strategy.apply)
  }
  if (await exists(db)) log("编译数据库 · " + rel(root, db))
  return changes
}

// Absence of executable artifacts alone says nothing about compilable libraries.
export async function interfaceOnly(dir:string) {
  const folder = join(dir, ".cmake/api/v1/reply")
  const idx = (await fs.readdir(folder).catch(()=>[] as string[])).filter(n=>n.startsWith("index-")).sort().pop()
  if (!idx) return false
  const index = json(await read(join(folder,idx)))
  const ref = index.objects?.find((o:any)=>o.kind==="codemodel")?.jsonFile ?? index.reply?.["codemodel-v2"]?.jsonFile
  if (!ref) return false
  const model = json(await read(join(folder,relFile(ref))))
  if (!model.configurations?.length) return false
  for (const cfg of model.configurations) {
    const declared = [...(cfg.targets ?? []), ...(cfg.abstractTargets ?? [])]
    if (!declared.length) return false
    for (const t of declared) {
      if (!t.jsonFile) return false
      const target = json(await read(join(folder,relFile(t.jsonFile))))
      if (target.type !== "INTERFACE_LIBRARY") return false
    }
  }
  return true
}

export async function verify(
  p: Project,
  o: Options,
  log: Log,
  hooks: EngineHooks = {},
  host: EngineHost = currentHost(),
) {
  const run = runner(log, hooks.process)
  const root = p.root,
    strategy = modeStrategy(o.mode),
    dbdir =
      strategy.verify === "cmake" ? (p.actualBuild ?? join(root, o.directory)) : root
  const settings = json(await read(join(root, ".vscode/settings.json")))
  if (strategy.verify === "cmake" && !p.managed && !p.buildReady &&
      settings["clangd.enable"] === undefined && settings["C_Cpp.intelliSenseEngine"] === undefined)
    log("沿用工作区语言服务设置")
  else if (
    settings["clangd.enable"] !== o.clangd ||
    settings["C_Cpp.intelliSenseEngine"] !== (o.clangd ? "disabled" : "default")
  )
    throw Error("语言服务设置不匹配，请重新应用")
  else log("✓ " + (o.clangd ? "clangd" : "IntelliSense") + " 已配置")
  if (strategy.verify === "manual") return
  const db = JSON.parse(
    (await read(join(dbdir, "compile_commands.json"))) ?? "[]",
  )
  if (!db.length) {
    if (strategy.verify !== "cmake" && !(p.windows && strategy.verify === "make")) throw Error("未找到有效编译数据库")
    log(strategy.verify === "make" ? "⚠ Make 未导出编译数据库，跳过 clangd 校验" : "⚠ 未找到编译数据库（纯接口库或未导出），继续库/接口验证")
  }
  const sources: string[] = db
    .map((x: any) =>
      projectRelative(root, joinOrAbsolute(x.directory, x.file)),
    )
    .filter((n: string | undefined): n is string => !!n && n !== ".")
  if (db.length) log("✓ 编译数据库 · " + db.length + " 条记录")
  const bins: string[] = []
  if (strategy.verify === "cmake") {
    if (p.cmakeGraph?.selected.build) {
      const home = (await read(join(dbdir,"CMakeCache.txt")))?.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m)?.[1]
      if (!sameHostPath(home, resolve(root, sourceDirectory(p))))
        throw Error("所选生成入口尚未配置，请先应用并验证")
    }
    if (hooks.build) await hooks.build(p, o, log)
    else
      await run(
        root,
        "cmake",
        ["--build", dbdir, "--parallel", "4"],
        600000,
        buildEnv(o),
      )
    const all = await targets(root, dbdir)
    for (const t of all)
      if (t.type === "EXECUTABLE" && (!o.target || t.name === o.target))
        bins.push(t.program)
    if (!db.length && !(await interfaceOnly(dbdir)))
      throw Error("未找到有效编译数据库")
    if (!bins.length) log("✓ 构建成功 · 无可执行目标，按库工程验证")
  } else if (strategy.verify === "make") {
    await run(root, windowsTool(p, "make"), ["-j4"])
    const program = executableName(p, o.program || "bin/" + o.name)
    if (p.windows && !o.program && !(await exists(resolve(root, program)))) {
      const found = await executables(root)
      if (found.length !== 1) throw Error("请指定 Make 生成的可执行文件路径")
      bins.push(found[0])
      log("检测到 " + found[0] + "，请将调试程序路径设为该文件")
    } else bins.push(program)
  } else if (strategy.verify === "direct") {
    const active = strategy.verifyEntries === "all" ? p.entries : [""]
    if (!active.length) throw Error("找不到 main() 入口")
    for (const entry of active) {
      const d = direct(p, o, p.source, entry)
      for (const cmd of d.commands) await run(root, cmd.command, cmd.args)
      bins.push(d.output)
    }
  } else {
    assertNever(strategy.verify)
  }
  log("✓ 构建成功")
  const target = targetFacts(o, host, p.dependencies)
  const windows = strategy.verify !== "cmake" ? !!p.windows : target.system === "Windows"
  const triple = strategy.verify === "cmake" && target.kind === "toolchain"
    ? await configuredTriple(root, dbdir, run) : target.triple
  const expectedElf = !windows && strategy.verify === "cmake"
    ? elfMachineForTarget(target.kind === "native" ? host.arch : triple ?? "") : undefined
  if (!windows && strategy.verify === "cmake" && !expectedElf)
    log("⚠ 无法识别目标架构，跳过架构比对")
  const crossTarget = strategy.verify === "cmake" && target.kind !== "native"
  if (crossTarget && o.crossGdbSkip !== false)
    log("⚠ 交叉编译或自定义 Toolchain 目标，跳过本机 GDB 符号检查")
  for (const file of bins) {
    if (!(await exists(resolve(root, file)))) {
      if (strategy.verify !== "cmake" || crossTarget || o.target) throw Error("未找到调试程序 " + file)
      log("⚠ 未找到调试程序（可能未包含在默认构建中），跳过符号检查 · " + file)
      continue
    }
    const arch = windows || target.kind === "toolchain"
      ? await peArchitecture(resolve(root, file)) : undefined
    if (windows || arch || (target.kind === "toolchain" && windowsTriplet(triple ?? ""))) {
      if (!arch) throw Error("无法识别 Windows PE 程序 · " + file)
      const expected = target.kind === "toolchain"
        ? windowsTriplet(triple ?? "")?.split("-")[0]
        : strategy.verify === "direct" || (strategy.verify === "cmake" && compileConfigActive(p, o))
          ? compilerTriplet(o, p.dependencies)?.split("-")[0] : undefined
      if (expected && arch !== expected && !(expected === "arm64" && arch.startsWith("arm64"))) throw Error("目标架构不匹配：预期 " + expected + "，实际 " + arch)
      log("✓ 产物架构 · " + file + " · Windows PE " + arch)
      if (usesMsvcAbi(o, p.dependencies)) continue
    } else if (expectedElf) {
      const actualMachine = await readElfMachine(resolve(root, file))
      if (actualMachine === undefined)
        throw Error("无法读取 ELF 架构信息 · " + file)
      const actualName =
        ELF_MACHINE_NAMES[actualMachine] ?? "e_machine=" + actualMachine
      if (actualMachine !== expectedElf.code)
        throw Error(
          "目标架构不匹配：预期 " +
            expectedElf.name +
            "，实际 " +
            actualName +
            " · " +
            file,
        )
      log("✓ 产物架构 · " + file + " · " + actualName)
    }
    if (crossTarget && o.crossGdbSkip !== false) continue
    let out = ""
    try {
      out = p.windows
        ? await windowsGdbSources(run, windowsTool(p, "gdb"), resolve(root, file))
        : await run(root, "gdb", [
            "-nx",
            "-batch",
            "-iex",
            "set auto-load off",
            "-iex",
            "set debuginfod enabled off",
            "-ex",
            "info sources",
            resolve(root, file),
          ])
    } catch (e) {
      log(
        "⚠ 未能用 GDB 检查调试符号（不影响 CMake Tools 调试）· " +
          file +
          "：" +
          (e instanceof Error ? e.message.split("\n")[0] : String(e)),
      )
      continue
    }
    if (
      !out.includes("Source files") &&
      !out.includes("Full debug") &&
      !out.includes(".cpp") &&
      !out.includes(".c,") &&
      !out.match(/\.c\b/)
    )
      log("⚠ " + file + " 可能缺少调试符号")
    else log("✓ GDB 已读取符号 · " + file)
  }
  if (o.clangd && db.length) {
    const drivers = await compilerDrivers(root, o, dbdir)
    const optional = new Set<string>()
    const required = new Set<string>()
  if (strategy.verify === "cmake") {
      for (const target of p.cmake?.targets ?? []) {
        const set = target.flags?.includes("EXCLUDE_FROM_ALL")
          ? optional
          : required
        for (const source of target.sources)
          set.add(projectRelative(root, resolve(root, source.value)) ?? source.value)
      }
    }
    const candidates = sources.filter(
      (s) => !optional.has(s) || required.has(s),
    )
    for (const file of [
      candidates.find(isC),
      candidates.find((s) => !isC(s)),
    ].filter(Boolean) as string[]) {
      const result = await run(root, windowsTool(p, "clangd"), [
        "--check=" + resolve(root, file),
        "--compile-commands-dir=" + dbdir,
        ...(drivers.length ? ["--query-driver=" + driverList(drivers)] : []),
      ])
      if (!result.includes("Compile command from CDB"))
        throw Error("clangd 未使用编译数据库 " + file)
      log("✓ clangd 编译参数及语法检查 · " + file)
    }
  }
  log("✓ 验证完成")
}
function joinOrAbsolute(dir: string, file: string) {
  return isAbsolute(file) ? file : join(dir, file)
}
