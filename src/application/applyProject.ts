import { basename, join, posix, relative as pathRelative, resolve } from "node:path"
import { createHash } from "node:crypto"
import * as fs from "node:fs/promises"
import { assertCmakeUnchanged, sourceDirectory } from "../generate"
import {
  applyConfig,
  CacheConflictError,
  verify,
  type ApplyIntent,
  type EngineHooks,
  type Log,
} from "../engine"
import { cmakeRevisionOf } from "../inspect"
import { read } from "../io"
import type { Options, Project } from "../model"
import type { Scope } from "../scope"
import type { HostEnvironment } from "../host/environment"
import type { ProjectStateRepository } from "../state/projectState"
import { modeStrategy } from "../build/modes"
import { ConfigurationFailed } from "../presets"
import { assertBatchChild, assertWorkspaceAccess } from "./writeGuards"

/**
 * Dependencies supplied by the extension assembly. The application layer owns
 * the apply sequence and state transitions. VS Code dialogs, scanning, the
 * engine and process/host adapters are injected. CMake file revision helpers
 * remain domain reads shared with the generator; they do not touch VS Code.
 */
export type ApplyProjectDeps = {
  checkEditors(root: string, files?: string[]): void
  workspaceRoots(): string[]
  batchParent?: string
  isTrusted(): boolean
  state: ProjectStateRepository
  snapshot(root: string): string
  dialog(message: string, label: string, detail?: string): Promise<boolean>
  log: Log
  host: Pick<HostEnvironment, "arch" | "defaultTriplet" | "hostTriplet">
  hooks: EngineHooks
  applyConfig: typeof applyConfig
  verify: typeof verify
  scan(
    root: string,
    afterFailure?: boolean,
    configured?: string,
  ): Promise<Project>
  notifyLanguageSwitch(options: Options): void
}

/**
 * Execute one validated apply/configure request. It keeps the existing order:
 * pre-checks, cache confirmation (one retry only), file commit, then state
 * transitions, re-scan, optional verification and revision race checks.
 */
export async function applyProject(
  p: Project,
  o: Options,
  scope: Scope,
  intent: ApplyIntent,
  deps: ApplyProjectDeps,
): Promise<Project> {
  const {
    checkEditors,
    state,
    snapshot,
    dialog,
    log,
    host,
    hooks,
    scan,
  } = deps
  if (scope === "none") return p
  const strategy = modeStrategy(o.mode)
  const configure = scope === "configure" || scope === "full"
  if (configure) checkEditors(p.root)
  if (scope === "dependencies")
    checkEditors(p.root, p.cmakeGraph?.files.map((f) => f.path))
  if (configure && strategy.cmake && !deps.workspaceRoots().includes(p.root))
    throw Error(
      "请先将子工程作为独立的工作区文件夹打开，以免 CMake Tools 配置父工程",
    )
  if (configure && strategy.cmake && p.cmakeGraph?.selected.build) {
    if (intent.omitted?.has(posix.join(sourceDirectory(p), "CMakePresets.json")))
      throw Error("配置入口需要同步 Preset")
    if (intent.omitted?.has(".vscode/settings.json"))
      throw Error("配置入口需要同步工作区设置")
    const selected = p.cmakeGraph.files.find(
      (f) => f.path === p.cmakeGraph?.selected.build,
    )
    if (
      !selected ||
      createHash("sha256")
        .update(await fs.readFile(join(p.root, selected.path)))
        .digest("hex") !== selected.revision
    )
      throw Error("生成入口已变化，请重新检测")
  }
  const previous = state.options(p.root)
  const presetFiles = ["CMakePresets.json", "CMakeUserPresets.json"].map((file) =>
    posix.join(sourceDirectory(p), file),
  )
  const readPresets = () =>
    Promise.all(presetFiles.map((file) => read(join(p.root, file))))
  const before = p.managed ? await readPresets() : []
  if (
    p.managed &&
    cmakeRevisionOf(await assertCmakeUnchanged(p), before) !== p.cmakeRevision
  )
    throw Error("CMake 工程已变化，请重新检测")
  const authorizeWorkspace = async (message?: string) => {
    const parent = deps.batchParent
    if (parent) await assertBatchChild(parent, p.root)
    const roots = deps.workspaceRoots()
    // CMake Tools still requires a separately opened workspace folder.
    assertWorkspaceAccess(
      deps.isTrusted(),
      roots.includes(parent ?? p.root) && (!strategy.cmake || roots.includes(p.root)),
      message,
    )
  }
  const authorizeCache = () =>
    authorizeWorkspace("工作区或信任状态已变化，已取消覆盖缓存")
  const runApply = (overwriteCache: boolean) =>
    deps.applyConfig(
      p,
      o,
      snapshot(p.root),
      log,
      { ...intent, scope, ...(overwriteCache ? { overwriteCache: true } : {}) },
      {
        ...hooks,
        authorizeCacheOverwrite: overwriteCache ? authorizeCache : undefined,
        beforeCommit: async (files) => {
          await authorizeWorkspace()
          checkEditors(p.root, files)
          if (p.dependencyFiles) {
            const owned = state.ownedFiles(p.root)
            for (const file of files)
              if (basename(file) === "CMakeLists.txt" && !owned.includes(file))
                throw Error("编辑权限已变化，请重新检测")
          }
        },
        onCommitted: async () => {
          await state.recordFilesCommitted(p.root, previous)
        },
      },
      host,
    )
  let changes
  try {
    changes = await runApply(false)
  } catch (e) {
    if (!(e instanceof CacheConflictError)) throw e
    const actual = [
      e.actualHome ? "源目录：" + e.actualHome : "",
      e.actualGenerator ? "生成器：" + e.actualGenerator : "",
    ]
      .filter(Boolean)
      .join("\n")
    const accepted = await dialog(
      "构建目录已有其他工程或生成器的缓存，是否覆盖缓存？",
      "覆盖缓存",
      "构建目录：" +
        (pathRelative(p.root, e.dir) || ".") +
        "\n" +
        (actual ? "现有缓存：\n" + actual + "\n" : "") +
        "当前入口源目录：" +
        e.wantedHome +
        "\n当前生成器：" +
        e.wantedGenerator +
        "\n\n覆盖会删除该目录下的 CMakeCache.txt 和 CMakeFiles，然后重新配置；不会删除其他构建产物。",
    )
    if (!accepted) throw Error("已保留原缓存，未应用更改")
    await authorizeCache()
    changes = await runApply(true)
  }
  if (intent.omitted?.has(".vscode/settings.json")) {
    const { clangd, tidy, format, args } = p.options
    o = { ...o, clangd, tidy, format, args }
  }
  if (!strategy.cmake) p.buildReady = false
  await state.completeApply(p.root, o, {
    scope,
    dependencySource: resolve(p.root, sourceDirectory(p)),
  })
  if (p.options.clangd !== o.clangd) deps.notifyLanguageSwitch(o)
  const latest =
    scope === "settings" && o.vcpkg === p.options.vcpkg
      ? {
          ...p,
          options: o,
          snap: !!changes.length || p.snap,
          cmakeRevision: p.managed
            ? cmakeRevisionOf(p.cmakeSource ?? null, await readPresets())
            : undefined,
        }
      : await scan(p.root, !configure, configure ? p.actualBuild : undefined)
  if (scope === "full") await deps.verify(latest, o, log, hooks, host)
  if (latest.cmakeRevision && (scope === "full" || p.managed)) {
    const source = await assertCmakeUnchanged(latest)
    const presets = await readPresets()
    const after = (file: string, original?: string | null) =>
      changes.find((c) => c.file === file)?.after ?? original
    // Never inherit verification for an unrelated edit made while applying.
    if (
      cmakeRevisionOf(source, presets) !== latest.cmakeRevision ||
      source !== after("CMakeLists.txt", p.cmakeSource) ||
      (p.managed &&
        presetFiles.some(
          (file, i) => presets[i] !== after(file, before[i]),
        ))
    )
      throw Error("应用期间 CMake 工程已变化，请重新检测")
    await state.markVerified(p.root, latest.cmakeRevision)
    latest.managed = true
  }
  if (configure && strategy.cmake && latest.cmakeGraph?.selected.build) {
    await state.markBuiltEntry(p.root, latest.cmakeGraph.selected.build)
    latest.buildReady = true
  }
  await state.clearFailedWrite(p.root)
  if (latest.managed || latest.buildReady) await state.retireBackup(p.root)
  latest.canDiscard = false
  return latest
}

/**
 * Recover from an apply failure inside the application boundary: record the
 * configuration-failure options and rescan with the existing afterFailure /
 * configured rules. The caller only maps the returned project and error to UI.
 */
export async function recoverApplyFailure(
  root: string,
  o: Options,
  execution: Scope,
  error: unknown,
  deps: {
    state: ProjectStateRepository
    scan(root: string, afterFailure?: boolean): Promise<Project>
  },
): Promise<Project> {
  const configurationFailed = error instanceof ConfigurationFailed
  if (configurationFailed) await deps.state.setOptions(root, o)
  return deps.scan(
    root,
    configurationFailed || execution === "dependencies",
  )
}
