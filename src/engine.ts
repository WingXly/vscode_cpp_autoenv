import * as fs from "node:fs/promises"
import { isAbsolute, join, resolve, relative as rel } from "node:path"
import { run as execute, read, exists, commit, safe, json, patch } from "./io"
import { Project, Options } from "./model"
import { targets, ignored, isC } from "./inspect"
import {
  analysisSettings,
  cmakeVars,
  compilerDrivers,
  compileConfigActive,
  configuredCompilers,
  direct,
  cmakeArgs,
  formatPlan,
  planFor,
  selectDirectory,
  buildEnv,
  PlanIntent,
} from "./generate"
import type { CmakeModel } from "./cmake"
export type Log = ((line: string) => void) & { write?: (chunk: string) => void }

function runner(log: Log) {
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
      return await execute(cwd, file, args, timeout, env, log.write)
    } finally {
      log.write?.("\n")
    }
  }
}
export type EngineHooks = {
  onCommitted?: () => PromiseLike<void>
  configure?: (p: Project, o: Options, log: Log) => Promise<string | void>
  build?: (p: Project, o: Options, log: Log) => Promise<void>
}
export type ApplyIntent = PlanIntent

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
export async function preflight(p: Project, o: Options) {
  const root = p.root
  await safe(root, o.directory)
  if (o.mode === "CMake") {
    const custom = !o.preset && p.hasPresets
    const dir =
      custom && p.actualBuild ? p.actualBuild : join(root, o.directory)
    const cache = await read(join(dir, "CMakeCache.txt"))
    const home = cache?.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m)?.[1]
    const generator = cache?.match(/^CMAKE_GENERATOR:INTERNAL=(.*)$/m)?.[1]
    if (
      (home && home !== root) ||
      (!custom && generator && generator !== o.generator)
    )
      throw Error("已有缓存属于其他工程或生成器，请换一个构建目录")
    if (cache && !custom && compileConfigActive(p, o)) {
      const vars = cmakeVars(p, o)
      const configured = await configuredCompilers(root, dir)
      const cached = (key: string) =>
        cache
          .match(new RegExp(`^${key}:[^=]+=(.*)$`, "m"))?.[1]
          ?.trim()
      const actualPath = async (value: string) => {
        let bin = value
        if (!isAbsolute(bin)) {
          const found = (await execute(root, "which", [bin]).catch(() => ""))
            .trim()
            .split(/\r?\n/)[0]
          if (!found) return ""
          bin = found
        }
        return fs.realpath(bin).catch(() => bin)
      }
      const changed: string[] = []
      for (const [key, have] of [
        ["CMAKE_C_COMPILER", configured.c],
        ["CMAKE_CXX_COMPILER", configured.cxx],
      ] as const) {
        const want = vars[key]
        if (!want || !have) continue
        const a = await actualPath(want)
        const b = await actualPath(have)
        if (!a) throw Error("找不到编译器 " + want)
        if (a !== b) changed.push(key)
      }
      for (const key of [
        "CMAKE_TOOLCHAIN_FILE",
        "CMAKE_SYSROOT",
      ]) {
        const want = vars[key]
        const have = cached(key)
        if (!want || !have) continue
        if (resolve(root, have) !== resolve(root, want)) changed.push(key)
      }
      for (const key of [
        "CMAKE_SYSTEM_NAME",
        "CMAKE_SYSTEM_PROCESSOR",
        "CMAKE_C_COMPILER_TARGET",
        "CMAKE_CXX_COMPILER_TARGET",
      ]) {
        const want = vars[key]
        const have = cached(key)
        if (want && have && want !== have) changed.push(key)
      }
      if (changed.length)
        throw Error(
          "编译器或工具链已变更，当前构建目录的 CMakeCache 属于旧配置（" +
            changed.join("、") +
            "）。请更换构建目录后重试",
        )
    }
    if (
      (o.useVcpkg || o.ports.length) &&
      !(await exists(join(o.vcpkg, "scripts/buildsystems/vcpkg.cmake")))
    )
      throw Error("请在工具链页面安装 vcpkg 或指定根目录")
  }
  if (o.mode === "Make" && !p.make) throw Error("找不到 Makefile")
}

/** 配置完成后把 CMake Tools 实际使用的构建目录同步到选项与分析工具配置。 */
export async function syncBuildDirectory(
  root: string,
  o: Options,
  snapshot: string,
  log: Log,
  changes: { file: string; before: string | null; after: string | null }[],
  actualBuild: string,
  customPresets = false,
) {
  actualBuild = resolve(root, actualBuild)
  const relativeBuild = rel(root, actualBuild).replace(/\\/g, "/")
  const inside =
    !!relativeBuild &&
    !/^\.\.(\/|$)/.test(relativeBuild) &&
    !isAbsolute(relativeBuild)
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
  if (inside && !o.preset && !customPresets)
    updates["cmake.buildDirectory"] = "${workspaceFolder}/" + relativeBuild
  const after = patch(before, updates)
  if (after !== before) {
    log(
      "同步 CMake Tools 实际构建目录 · " +
        (inside ? relativeBuild : actualBuild),
    )
    await commit(root, [{ file, before, after }], snapshot, changes)
  }
}

/** 仅写入格式化后的 CMakeLists.txt 和可选备份，不触发全量配置应用。 */
export async function formatCmake(
  p: Project,
  snapshot: string,
  log: Log,
  backup?: string | null,
) {
  const changes = await formatPlan(p, backup)
  if (!changes.length) return changes
  await commit(p.root, changes, snapshot)
  log("已写入格式化 CMakeLists.txt" + (backup ? "，并保留备份 " + backup : ""))
  return changes
}

export async function applyConfig(
  p: Project,
  o: Options,
  snapshot: string,
  log: Log,
  intent: ApplyIntent = {},
  hooks: EngineHooks = {},
) {
  const run = runner(log)
  const initialDir = o.directory
  await selectDirectory(p, o)
  if (o.directory !== initialDir) log("为 vcpkg 切换构建目录 · " + o.directory)
  await preflight(p, o)
  const plan = await planFor(p, o, intent)
  const root = p.root
  const previous = json(await read(join(root, ".vscode/settings.json")))
  const changes = plan.changes
  await commit(root, changes, snapshot)
  if (changes.length) await hooks.onCommitted?.()
  log("已写入 " + changes.length + " 个文件")
  if (previous["clangd.enable"] !== o.clangd)
    log("语言服务设置已更新，建议重新加载窗口")
  let db = join(root, "compile_commands.json")
  if (o.mode === "CMake") {
    let actualBuild: string | undefined
    if (hooks.configure) {
      actualBuild = (await hooks.configure(p, o, log)) || undefined
    } else {
      log("正在配置 CMake 并导出编译数据库…")
      const q = await safe(root, o.directory + "/.cmake/api/v1/query")
      await fs.mkdir(q, { recursive: true })
      await fs.writeFile(
        await safe(root, o.directory + "/.cmake/api/v1/query/codemodel-v2"),
        "",
      )
      await run(root, "cmake", cmakeArgs(p, o), 1800000, buildEnv(o))
      actualBuild = join(root, o.directory)
    }
    if (actualBuild) {
      const firstWrite = !changes.length
      await syncBuildDirectory(
        root,
        o,
        snapshot,
        log,
        changes,
        actualBuild,
        !o.preset && p.hasPresets,
      )
      if (firstWrite && changes.length) await hooks.onCommitted?.()
    }
    const buildDir = resolve(root, actualBuild || o.directory)
    p.actualBuild = buildDir
    if (o.ports.length) {
      const cache = await read(join(buildDir, "CMakeCache.txt"))
      const location =
        cache?.match(/^VCPKG_INSTALLED_DIR:PATH=(.+)$/m)?.[1] ??
        join(buildDir, "vcpkg_installed")
      const status = await read(join(location, "vcpkg/status"))
      const installed = new Set(
        status
          ?.split(/\r?\n\r?\n/)
          .filter((s) => s.includes("Status: install ok installed"))
          .map((s) => s.match(/^Package: (.+)$/m)?.[1]),
      )
      const missing = o.ports.filter((name) => !installed.has(name))
      if (missing.length)
        throw Error(
          "vcpkg 未安装以下依赖，请检查工具链和清单配置 " + missing.join(", "),
        )
      log("✓ 已验证 vcpkg 依赖 · " + o.ports.join(", "))
    }
    p.targets = await targets(root, buildDir)
    db = join(buildDir, "compile_commands.json")
    if (!(await exists(db)))
      throw Error("未生成 compile_commands.json，请确认 CMake Tools 已成功配置")
    if (o.target && !p.targets.some((t) => t.name === o.target))
      throw Error("找不到选定目标 " + o.target)
  } else if (o.mode === "Make") {
    if (p.versions.bear) {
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
      const latest = await planFor(p, o)
      const launch = latest.changes.filter(
        (c) => c.file === ".vscode/launch.json",
      )
      await commit(root, launch, snapshot, changes)
    } else if (!(await exists(db)))
      throw Error("已生成 Make 任务。请安装 Bear 后再次应用以生成编译数据库")
    else log("当前沿用已有编译数据库。安装 Bear 可以重新捕获")
  }
  log("编译数据库 · " + rel(root, db))
  return changes
}

export async function verify(
  p: Project,
  o: Options,
  log: Log,
  hooks: EngineHooks = {},
) {
  const run = runner(log)
  const root = p.root,
    dbdir =
      o.mode === "CMake" ? (p.actualBuild ?? join(root, o.directory)) : root
  const settings = json(await read(join(root, ".vscode/settings.json")))
  if (
    settings["clangd.enable"] !== o.clangd ||
    settings["C_Cpp.intelliSenseEngine"] !== (o.clangd ? "disabled" : "default")
  )
    throw Error("语言服务设置不匹配，请重新应用")
  log("✓ " + (o.clangd ? "clangd" : "IntelliSense") + " 已配置")
  const db = JSON.parse(
    (await read(join(dbdir, "compile_commands.json"))) ?? "[]",
  )
  if (!db.length) throw Error("未找到有效编译数据库")
  const sources: string[] = db
    .map((x: any) => rel(root, joinOrAbsolute(x.directory, x.file)))
    .filter((n: string) => !n.startsWith("../"))
  log("✓ 编译数据库 · " + db.length + " 条记录")
  const bins: string[] = []
  if (o.mode === "CMake") {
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
  } else if (o.mode === "Make") {
    await run(root, "make", ["-j4"])
    bins.push(o.program || "bin/" + o.name)
  } else {
    const active = o.mode === "Active" ? p.entries : [""]
    if (!active.length) throw Error("找不到 main() 入口")
    for (const entry of active) {
      const d = direct(p, o, p.source, entry)
      for (const cmd of d.commands) await run(root, cmd.command, cmd.args)
      bins.push(d.output)
    }
  }
  log("✓ 构建成功")
  const crossTarget =
    o.mode === "CMake" && (o.targetEnv ?? "native") !== "native"
  if (crossTarget)
    log("⚠ 交叉编译或自定义 Toolchain 目标，跳过本机 GDB 符号检查")
  for (const file of bins) {
    if (crossTarget) continue
    if (!(await exists(join(root, file)))) {
      if (o.mode !== "CMake") throw Error("未找到调试程序 " + file)
      log("⚠ 未找到调试程序（可能未包含在默认构建中），跳过符号检查 · " + file)
      continue
    }
    let out = ""
    try {
      out = await run(root, "gdb", [
        "-nx",
        "-batch",
        "-iex",
        "set auto-load off",
        "-iex",
        "set debuginfod enabled off",
        "-ex",
        "info sources",
        join(root, file),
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
  if (o.clangd) {
    const drivers = await compilerDrivers(root, o, dbdir)
    const optional = new Set<string>()
    const required = new Set<string>()
    if (o.mode === "CMake") {
      for (const target of p.cmake?.targets ?? []) {
        const set = target.flags?.includes("EXCLUDE_FROM_ALL")
          ? optional
          : required
        for (const source of target.sources)
          set.add(rel(root, resolve(root, source.value)))
      }
    }
    const candidates = sources.filter(
      (s) => !optional.has(s) || required.has(s),
    )
    for (const file of [
      candidates.find(isC),
      candidates.find((s) => !isC(s)),
    ].filter(Boolean) as string[]) {
      const result = await run(root, "clangd", [
        "--check=" + join(root, file),
        "--compile-commands-dir=" + dbdir,
        ...(drivers.length
          ? ["--query-driver=" + drivers.join(",")]
          : []),
      ])
      if (!result.includes("Compile command from CDB"))
        throw Error("clangd 未使用编译数据库 " + file)
      log("✓ clangd 编译参数及语法检查 · " + file)
    }
  }
  log("✓ 验证完成")
}
function joinOrAbsolute(dir: string, file: string) {
  return file.startsWith("/") ? file : join(dir, file)
}
