import { allowsDependencies } from "./model"
import * as v from "vscode"
import { createSidebar } from "./sidebar"
import { treeFiles, treePath } from "./treeFiles"
import type { Route } from "./navigation"
import { Installer } from "./installer"
import * as fs from "node:fs/promises"
import { join, basename, dirname, resolve, relative as pathRelative } from "node:path"
import { createHash, randomBytes } from "node:crypto"
import { Change, commit, exists, restore, read, safe, run } from "./io"
import { runRegisteredTests, testRegistration } from "./ctest"
import { discardPlan, legacyBackup } from "./discard"
import {
  cmakeRevisionOf,
  discover,
  ignored,
  probeCompilers,
  probeVcpkg,
  targets,
} from "./inspect"
import {
  assertCmakeUnchanged,
  scopedPlan,
  sourceDirectory,
  previewCmakeModel,
} from "./generate"
import { scopeFor, preferenceKeys, type Scope } from "./scope"
import { applyConfig, CacheConflictError, verify } from "./engine"
import type { ApplyIntent, EngineHooks } from "./engine"
import {
  buildWithCMakeTools,
  configuredBuildDirectory,
  configureWithCMakeTools,
} from "./cmaketools"
import {
  ConfigurationFailed,
  firstConfigurePreset,
  managedPresetGenerator,
  managedPresetVariables,
} from "./presets"
import { collectDependencyFiles } from "./dependencyFiles"
import { editLinks } from "./linking"
import {
  aptCommand,
  aptPreview,
  search,
  usageFor,
  packageCatalog,
} from "./packages"
import { Project, Options, pack, tools, envFolder } from "./model"
import {
  scanCmakeGraph,
  normalizeGraphPath,
  type EntryRole,
  type EntrySelection,
} from "./cmakeGraph"
import { applyLocalEdit, type LocalEdit } from "./cmakeLocalEdit"
import { initCmakeSyntax } from "./cmakeSyntax"
import { currentHost, isLinuxHost } from "./host/environment"
import {
  aptSimulation,
  commandDisplay,
  interactiveShell,
  terminalSucceeded,
} from "./host/terminal"
import { projectRelative } from "./host/paths"
const title = "vscode-cpp-autoenv"
export function activate(ctx: v.ExtensionContext) {
  const host = currentHost(v.env.remoteName)
  const register = (name: string, run: () => any) =>
    ctx.subscriptions.push(v.commands.registerCommand("cppPlus." + name, run))
  let output: v.Terminal | undefined
  let shown = false
  const writer = new v.EventEmitter<string>()
  let pending: string[] | undefined
  const write = (chunk: string) => {
    if (!output) {
      pending = []
      const terminal = v.window.createTerminal({
        name: title + " · 输出",
        pty: {
          onDidWrite: writer.event,
          open() {
            if (output !== terminal) return
            const buffered = pending
            pending = undefined
            if (buffered?.length) writer.fire(buffered.join(""))
          },
          close() {
            if (output === terminal) output = undefined
          },
        },
      })
      output = terminal
      shown = false
    }
    if (!shown) {
      output.show(true)
      shown = true
    }
    const text = chunk.replace(/\r?\n/g, "\r\n")
    if (pending) pending.push(text)
    else writer.fire(text)
  }
  const docs = new Map<string, string>()
  ctx.subscriptions.push(
    writer,
    { dispose: () => output?.dispose() },
    v.workspace.registerTextDocumentContentProvider("cppplus", {
      provideTextDocumentContent: (uri) => docs.get(uri.toString()) ?? "",
    }),
  )
  let panel: v.WebviewPanel | undefined,
    project: Project | undefined,
    busy = false,
    preview: Change[] = []
  const roots = () =>
    v.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? []
  let ready = false
  let destination: { route: Route; add: boolean } | undefined
  function flushNavigation() {
    if (!ready || busy || !project || !destination) return
    void send("navigate", destination)
    destination = undefined
  }
  const key = (root: string) => createHash("sha256").update(root).digest("hex")
  const selectedMode = (root: string) =>
    ctx.workspaceState.get<string>(key(root) + ".mode") ??
    ctx.workspaceState.get<Options>(key(root))?.mode
  let manual = false
  function updateMode(mode?: string) {
    manual = mode === "Manual"
    void v.commands.executeCommand("setContext", "cppPlus.manual", manual)
  }
  function restoreMode() {
    const root = roots()[0]
    updateMode(
      root ? selectedMode(root) : undefined,
    )
  }
  restoreMode()
  ctx.subscriptions.push(
    v.workspace.onDidChangeWorkspaceFolders(() => {
      if (!project || !roots().includes(project.root)) {
        restoreMode()
        resetSidebar()
      }
    }),
  )
  const snapshot = (root: string) =>
    join(ctx.globalStorageUri.fsPath, key(root) + ".json")
  const send = (type: string, data?: any) => {
    if (type === "project") updateMode(data.options.mode)
    return panel?.webview.postMessage({ type, data })
  }
  const installer = new Installer(
    (id) => !!v.extensions.getExtension(id),
    (id) =>
      v.commands.executeCommand("workbench.extensions.installExtension", id),
    (items) => void send("inventory", items),
  )
  ctx.subscriptions.push(v.extensions.onDidChange(() => installer.refresh()))
  const log = Object.assign((line: string) => write(line + "\n"), { write })
  const hooks: EngineHooks = {
    configure: (p, _o, write, refresh) =>
      configureWithCMakeTools(p.root, write, refresh),
    build: (p, o, write) => buildWithCMakeTools(p.root, o, write),
  }
  async function scan(root: string, afterFailure = false, configured?: string, diagnose = false, detectedEntry?: string): Promise<Project> {
    const storedBuild = ctx.workspaceState.get<string>(key(root) + ".buildEntry")
    const entryPath = detectedEntry ?? storedBuild
    const source = entryPath && normalizeGraphPath(root, entryPath)
      ? dirname(await safe(root, entryPath))
      : root
    let saved = ctx.workspaceState.get<Options>(key(root))
    const previousSource = ctx.workspaceState.get<string>(key(root) + ".dependencySource")
    if (saved && previousSource && source !== previousSource)
      saved = { ...saved, ports: [], links: {}, linkChoices: {}, system: [], useVcpkg: false }
    const mode = selectedMode(root)
    const p = await discover(
      root,
      mode && mode !== saved?.mode ? { ...saved, mode } : saved,
      roots(),
      ctx.workspaceState.get<string>(key(root) + ".verified"),
      source,
      host,
    )
    p.buildPending = saved?.mode !== p.options.mode
    p.needsConfigure = !!ctx.workspaceState.get(key(root) + ".needsConfigure")

    if (!afterFailure && p.options.mode === "CMake" && (p.existing || source !== root)) {
      const config = v.workspace.getConfiguration("cmake", v.Uri.file(root))
      const setting = config.get<string>("buildDirectory")?.replaceAll("${workspaceFolder}", () => root)
      const usePresets = config.get<string>("useCMakePresets") !== "never"
      let active = configured ?? await configuredBuildDirectory(root, diagnose || !!p.managed && !p.needsConfigure)
      if (active && entryPath) {
        const cache = await read(join(active, "CMakeCache.txt"))
        const home = cache?.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m)?.[1]
        if (home ? resolve(home) !== source : !configured) active = undefined
      }
      const build = active ??
        (usePresets ? (await firstConfigurePreset(source, "cpp-plus"))?.binaryDir : undefined) ??
        (setting && !setting.includes("${") ? resolve(root, setting) : undefined)
      if (build) {
        p.actualBuild = resolve(root, build)
        p.targets = await targets(root, p.actualBuild)
        // A CMakeTools-owned cache may live in a directory other than the
        // saved/default one. Respect its real generator when no cpp-plus
        // preset owns the choice.
        const actualCache = await read(join(p.actualBuild, "CMakeCache.txt"))
        const actualGenerator = actualCache?.match(
          /^CMAKE_GENERATOR:INTERNAL=(.+)$/m,
        )?.[1]
        if (
          actualGenerator === "Ninja" ||
          actualGenerator === "Unix Makefiles"
        )
          p.options.generator = actualGenerator
        const rel = pathRelative(root, p.actualBuild).replace(/\\/g, "/")
        if (!p.needsConfigure && rel && rel !== "." && !rel.startsWith("..") && !rel.startsWith("/"))
          p.options.directory = rel
      }
    }
    if (p.options.mode === "CMake") {
      try {
        await initCmakeSyntax()
        const config = v.workspace.getConfiguration("cmake", v.Uri.file(root))
        let preferred: string | undefined
        const setting = config.get<string|string[]>("sourceDirectory")
        const sourceSetting = typeof setting==="string" ? setting.replaceAll("${workspaceFolder}", () => root) : undefined
        if (sourceSetting) {
          if(resolve(root,sourceSetting)===resolve(root) && config.inspect("sourceDirectory")?.workspaceValue) preferred="CMakeLists.txt"
          const sourcePath = normalizeGraphPath(root, sourceSetting)
          if (sourcePath)
            preferred = (await exists(join(root, sourcePath, "CMakeLists.txt")))
              ? (sourcePath ? sourcePath + "/CMakeLists.txt" : "CMakeLists.txt")
              : undefined
        }
        if (!preferred && p.actualBuild) {
          const cache = await read(join(p.actualBuild, "CMakeCache.txt")).catch(() => null)
          const home = cache?.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m)?.[1]
          if (home) {
            if (resolve(home)===resolve(root)) preferred="CMakeLists.txt"
            const sourcePath = normalizeGraphPath(root, home)
            if (sourcePath)
              preferred = sourcePath ? sourcePath + "/CMakeLists.txt" : "CMakeLists.txt"
          }
        }
        const selection: EntrySelection = {}
        const storedTest = ctx.workspaceState.get<string>(key(root) + ".testEntry")
        if (storedBuild !== undefined) selection.build = storedBuild
        if (storedTest !== undefined) selection.test = storedTest
        const owned = ctx.workspaceState.get<string[]>(key(root) + ".ownedFiles") ?? []
        p.cmakeGraph = await scanCmakeGraph(root, p.options, selection, detectedEntry ?? preferred, owned, p.needsConfigure ? undefined : p.actualBuild, host)
        const entry = p.cmakeGraph.selected.build
        // Auto-discovery can select a nested source before a choice is persisted.
        if (!detectedEntry && entry && resolve(root, dirname(entry)) !== source)
          return scan(root, afterFailure, configured, diagnose, entry)
        if (p.cmakeGraph.files.length) {
          if (p.cmakeGraph.files.length > 1) p.linkBase=undefined
          p.existing = true
          if (entry !== "CMakeLists.txt" || p.cmakeGraph.files.length > 1) {
            p.managed = false
            p.cmakeRevision = undefined
            p.formatted = false
          }
          if (entry && entry !== "CMakeLists.txt") {
            p.cmake = undefined
            p.linkBase = undefined
          }
          p.buildReady = !!entry && ctx.workspaceState.get(key(root) + ".builtEntry") === entry
          if (p.buildReady && !p.needsConfigure) {
            const cache = await read(join(p.actualBuild ?? resolve(root,p.options.directory),"CMakeCache.txt"))
            const home = cache?.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m)?.[1]
            p.buildReady = !!home && resolve(home) === resolve(root,sourceDirectory(p))
          }
        }
        // Drop stale selections instead of silently falling back to the root.
        if (selection.build && !p.cmakeGraph.selected.build)
          await ctx.workspaceState.update(key(root) + ".buildEntry", "")
        if (selection.test && !p.cmakeGraph.selected.test)
          await ctx.workspaceState.update(key(root) + ".testEntry", undefined)
        if (owned.some((file) => !p.cmakeGraph!.ownedFiles.includes(file)))
          await ctx.workspaceState.update(
            key(root) + ".ownedFiles",
            p.cmakeGraph.ownedFiles,
          )
      } catch (e) {
        p.managed = false
        p.cmakeGraph = {
          files: [],
          nodes: [],
          edges: [],
          selected: {},
          ownedFiles: [],
          diagnostics: [
            "CMake 多文件解析不可用：" +
              (e instanceof Error ? e.message : String(e)),
          ],
        }
      }
    }
    if (p.options.mode === "CMake" && p.existing) {
      await collectDependencyFiles(p)
      try {
        // Heal presets left by older versions: a generator drift from the
        // real cache, or a preset without the explicit manifest-install flag,
        // should prompt one re-apply instead of silently keeping stale data.
        const presetGenerator = await managedPresetGenerator(source)
        const presetVars = await managedPresetVariables(source)
        const generatorDrift =
          !!presetGenerator && presetGenerator !== p.options.generator
        const manifestDrift =
          !!presetVars &&
          !("VCPKG_MANIFEST_INSTALL" in presetVars) &&
          (p.options.useVcpkg || p.options.ports.length > 0)
        if (generatorDrift || manifestDrift) p.needsConfigure = true
      } catch {}
    }
    if (p.options.mode === "CMake" && !p.existing && !p.cmake)
      p.cmake = previewCmakeModel(p, p.options)
    p.snap = await exists(snapshot(root))
    const k = key(root)
    const backup = ctx.workspaceState.get<string>(k + ".backup")
    // Retire legacy recovery pointers once verified, even if a later edit invalidated the revision.
    if (backup && (p.managed || p.buildReady || ctx.workspaceState.get(k + ".verified") || ctx.workspaceState.get(k + ".builtEntry")))
      await ctx.workspaceState.update(k + ".backup", undefined)
    p.canDiscard = !!ctx.workspaceState.get(k + ".failedWrite") ||
      (await legacyBackup(p, ctx.workspaceState.get<string>(k + ".backup"))) !== null
    p.env =
      (host.remoteName ? host.remoteName + " · " : "") +
      "Linux " +
      host.arch
    return p
  }
  function checkEditors(root: string, files?: string[]) {
    const doc = v.workspace.textDocuments.find(
      (d) => {
        if (!d.isDirty) return false
        const rel = projectRelative(root, d.uri.fsPath)
        return !!rel && (!files || files.includes(rel))
      },
    )
    if (doc) throw Error("请先保存 " + basename(doc.fileName))
  }
  async function apply(
    p: Project,
    o: Options,
    scope: Scope,
    intent: ApplyIntent = {},
  ) {
    if (scope === "none") return p
    const configure = scope === "configure" || scope === "full"
    if (configure) checkEditors(p.root)
    if (scope === "dependencies")
      checkEditors(p.root, p.cmakeGraph?.files.map(f=>f.path))
    if (configure && o.mode === "CMake" && !roots().includes(p.root))
      throw Error(
        "请先将子工程作为独立的工作区文件夹打开，以免 CMake Tools 配置父工程",
      )
    const k = key(p.root)
    if (configure && o.mode === "CMake" && p.cmakeGraph?.selected.build) {
      if (intent.omitted?.has(join(sourceDirectory(p),"CMakePresets.json")))
        throw Error("配置入口需要同步 Preset")
      if (intent.omitted?.has(".vscode/settings.json"))
        throw Error("配置入口需要同步工作区设置")
      const selected = p.cmakeGraph.files.find(f => f.path === p.cmakeGraph?.selected.build)
      if (!selected || createHash("sha256").update(await fs.readFile(join(p.root, selected.path))).digest("hex") !== selected.revision)
        throw Error("生成入口已变化，请重新检测")
    }
    const previous = ctx.workspaceState.get<Options>(k)
    const presetFiles = ["CMakePresets.json", "CMakeUserPresets.json"].map(file => join(sourceDirectory(p), file))
    const readPresets = () => Promise.all(presetFiles.map(file => read(join(p.root, file))))
    const before = p.managed ? await readPresets() : []
    if (p.managed && cmakeRevisionOf(await assertCmakeUnchanged(p), before) !== p.cmakeRevision)
      throw Error("CMake 工程已变化，请重新检测")
    const runApply = (overwriteCache: boolean) =>
      applyConfig(
        p,
        o,
        snapshot(p.root),
        log,
        { ...intent, scope, ...(overwriteCache ? { overwriteCache: true } : {}) },
        {
          ...hooks,
          beforeCommit: files => {
            checkEditors(p.root, files)
            if (p.dependencyFiles) {
              const owned = ctx.workspaceState.get<string[]>(k + ".ownedFiles") ?? []
              for (const file of files)
                if (basename(file)==="CMakeLists.txt" && !owned.includes(file))
                  throw Error("编辑权限已变化，请重新检测")
            }
          },
          onCommitted: async () => {
            await ctx.workspaceState.update(k + ".before", previous ?? null)
            await ctx.workspaceState.update(k + ".failedWrite", true)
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
      changes = await runApply(true)
    }
    if (intent.omitted?.has(".vscode/settings.json")) {
      const {clangd, tidy, format, args} = p.options
      o = { ...o, clangd, tidy, format, args }
    }
    if (o.mode !== "CMake") {
      await ctx.workspaceState.update(k+".builtEntry",undefined)
      p.buildReady=false
    }
    if (scope === "full") await ctx.workspaceState.update(k + ".verified", undefined)
    if (o.mode === "CMake" && scope !== "settings")
      await ctx.workspaceState.update(k + ".needsConfigure", scope === "dependencies")
    await ctx.workspaceState.update(k, o)
    if (o.mode === "CMake")
      await ctx.workspaceState.update(k + ".dependencySource", resolve(p.root,sourceDirectory(p)))
    await ctx.workspaceState.update(k + ".mode", o.mode)
    if (p.options.clangd !== o.clangd)
      void v.window
        .showInformationMessage(
          "语言服务已切换至 " +
            (o.clangd ? "clangd" : "IntelliSense") +
            "，重新加载窗口后完全生效。",
          "重新加载窗口",
        )
        .then((x) => {
          if (x) void v.commands.executeCommand("workbench.action.reloadWindow")
        })
    const latest = scope === "settings" && o.vcpkg === p.options.vcpkg
      ? { ...p, options: o, snap: !!changes.length || p.snap,
          cmakeRevision: p.managed ? cmakeRevisionOf(p.cmakeSource ?? null, await readPresets()) : undefined }
      : await scan(p.root, !configure, configure ? p.actualBuild : undefined)
    if (scope === "full") await verify(latest, o, log, hooks)
    if (latest.cmakeRevision && (scope === "full" || p.managed)) {
      const source = await assertCmakeUnchanged(latest)
      const presets = await readPresets()
      const after = (file: string, original?: string | null) =>
        changes.find(c => c.file === file)?.after ?? original
      // Never inherit verification for an unrelated edit made while applying.
      if (cmakeRevisionOf(source, presets) !== latest.cmakeRevision ||
          source !== after("CMakeLists.txt", p.cmakeSource) ||
          (p.managed && presetFiles.some((file,i) => presets[i] !== after(file, before[i]))))
        throw Error("应用期间 CMake 工程已变化，请重新检测")
      await ctx.workspaceState.update(k + ".verified", latest.cmakeRevision)
      latest.managed = true
    }
    if (configure && o.mode === "CMake" && latest.cmakeGraph?.selected.build) {
      await ctx.workspaceState.update(k + ".builtEntry", latest.cmakeGraph.selected.build)
      latest.buildReady = true
    }
    await ctx.workspaceState.update(k + ".failedWrite", undefined)
    if (latest.managed || latest.buildReady)
      await ctx.workspaceState.update(k + ".backup", undefined)
    latest.canDiscard = false
    return latest
  }
  async function dialog(message: string, label: string, detail?: string) {
    return (
      (await v.window.showWarningMessage(
        message,
        { modal: true, detail },
        label,
      )) === label
    )
  }
  async function terminal(
    parts: string[],
    root: string,
    onSuccess?: () => Promise<void>,
  ) {
    const display = commandDisplay(parts)
    let detail = display
    const simulated = aptSimulation(parts)
    if (simulated) {
      const summary = await aptPreview(root, simulated.action, simulated.name)
      detail +=
        "\n\n" + summary + "\n\n请在终端核对最终清单，配置回滚不包含系统软件。"
    }
    if (!(await dialog("在 Linux 终端执行以下命令？", "执行", detail))) return
    const t = v.window.createTerminal({
      name: title,
      cwd: root,
      ...interactiveShell(parts, !!onSuccess),
    })
    if (onSuccess) {
      const listener = v.window.onDidCloseTerminal((closed) => {
        if (t !== closed) return
        listener.dispose()
        if (
          terminalSucceeded(
            closed.exitStatus?.code,
            v.workspace.isTrusted,
            roots().includes(root),
          )
        )
          void onSuccess().catch((e) => v.window.showWarningMessage(String(e)))
      })
      ctx.subscriptions.push(listener)
    }
    t.show()
  }
  async function action(m: any) {
    let root = project?.root ?? roots()[0]
    if (m.type === "scan" && roots().includes(m.root)) root = m.root
    if (!roots().includes(root)) root = roots()[0]
    if (!root) throw Error("请先打开一个 Linux 工程目录")
    if (!v.workspace.isTrusted || !isLinuxHost(host))
      throw Error("请在受信任的 Linux 工作区或 Remote SSH 窗口运行")
    if (m.type === "scan" || !project || project.root !== root) {
      const fresh = await scan(root)
      if (m.type === "scan" && m.keepDraft && project?.root === root) {
        const base = (p: Project) => JSON.stringify([
          p.cmakeSource, p.cmakeChildren, p.manifestSource, p.cmakeRevision,
          p.managed, p.cmakeGraph?.selected.build, p.cmakeGraph?.files.map(f => [f.path, f.revision]),
        ])
        if (base(project) !== base(fresh))
          throw Error("工程文件已变化。已保留草稿，请先核对外部修改或放弃草稿后重新检测。")
        project = fresh
        void send("rescanned", fresh)
        return
      }
      project = fresh
      preview = []
      void send("project", project)
      if (m.type === "scan") return
    }
    let o: Options = m.options ?? project.options
    const originalProject = project
    const p =
      project.managed && o.mode !== "CMake"
        ? { ...project, managed: false }
        : project
    if ((o.mode !== "CMake" || !allowsDependencies(p)) &&
        (m.type === "editLinks" || (m.type === "apt" && m.link) || m.type === "apply"))
      throw Error("请先应用并验证 CMake 配置，并确认目标文件可编辑")
    if ((m.type === "preview" || m.type === "validate") && o.mode === "Manual") {
      // Never persist a stale build or dependency draft when disabling management.
      const preferences = Object.fromEntries(preferenceKeys.map(k => [k, o[k]]))
      o = { ...p.options, ...preferences, mode: o.mode }
    }
    const scope = () => scopeFor(p, o, m.cmake)
    switch (m.type) {
      case "discard": {
        const k = key(root)
        const {plan, restored, rollback} = await discardPlan(
          originalProject, snapshot(root), !!ctx.workspaceState.get(k + ".failedWrite"),
          ctx.workspaceState.get<string>(k + ".backup") ?? null,
        )
        checkEditors(root, plan.map(c => c.file))
        await commit(root, plan)
        if (rollback || restored) {
          if (rollback) await ctx.workspaceState.update(k, ctx.workspaceState.get<Options>(k + ".before") ?? undefined)
          await ctx.workspaceState.update(k + ".verified", undefined)
          await ctx.workspaceState.update(k + ".needsConfigure", undefined)
          await ctx.workspaceState.update(k + ".failedWrite", undefined)
          if (restored) await ctx.workspaceState.update(k + ".backup", undefined)
          if (rollback) await fs.rm(snapshot(root), { force: true })
        }
        await ctx.workspaceState.update(k + ".mode", undefined)
        if(rollback) await ctx.workspaceState.update(k+".builtEntry",undefined)
        preview = []
        project = await scan(root)
        void send("project", project)
        break
      }
      case "editLinks": {
        if (p.existing && !p.managed && !p.linkBase)
          throw Error("此手写工程不能安全地自动改写链接")
        const input = m.links as import("./cmake").CmakeScopedValue[]
        try {
          if (p.dependencyFiles && !p.dependencyFiles.some(d=>d.file===m.file &&
            d.targets.includes(m.target) && p.cmakeGraph?.ownedFiles.includes(d.file)))
            throw Error("当前目标不属于可编辑的生成入口")
          const hints = { ...p.packageHints }
          const prior = m.cmake.targets.find(
            (t: { name: string }) => t.name === m.target,
          )
          for (const link of input.slice(prior?.links.length ?? 0)) {
            const name = link.value
              .toLowerCase()
              .replace(/^boost::/, "boost-")
              .replaceAll("_", "-")
              .split("::")[0]
            const hint = await usageFor(root, o, name)
            if (hint) hints[name] = hint
          }
          const state = editLinks(
            { ...p, packageHints: hints },
            o,
            m.cmake,
            m.target,
            input,
            !!m.raw,
          )
          if (m.install && !m.raw && !m.omitted?.length &&
              JSON.stringify(m.cmake) === JSON.stringify(p.cmake) &&
              JSON.stringify(o) === JSON.stringify(p.options) &&
              scopeFor(p,state.options,state.model)==="dependencies") {
            // Reuse the same atomic verification, snapshot and refresh as the dependency page.
            await action({ type:"validate", root, options:state.options, cmake:state.model })
            void send("linkInstalled", {root,target:m.target})
          } else void send("linkEdit", { ...state, root, target: m.target })
        } catch (e) {
          void send("linkEdit", {
            root,
            target: m.target,
            error: e instanceof Error ? e.message : String(e),
          })
        }
        break
      }
      case "openScript": {
        if(!p.cmakeGraph?.files.some(f=>f.path===m.file)) throw Error("此文件不在当前工程内")
        await v.window.showTextDocument(v.Uri.file(await safe(root,m.file)),{viewColumn:v.ViewColumn.Beside})
        break
      }
      case "runTests": {
        const entry = p.cmakeGraph?.selected.test
        if (!entry || p.options.targetEnv && p.options.targetEnv !== "native" || o.targetEnv && o.targetEnv !== "native")
          throw Error("请选择已配置的本机测试入口")
        const source = resolve(root,dirname(entry))
        const { dir, configs } = await testRegistration(source, [
          p.actualBuild,
          (await firstConfigurePreset(resolve(root, sourceDirectory(p)), "cpp-plus"))?.binaryDir,
          resolve(root, p.options.directory),
          (await firstConfigurePreset(source, "cpp-plus"))?.binaryDir,
          join(source, "build"),
        ])
        const config = configs.length > 1
          ? await v.window.showQuickPick(configs, { placeHolder: "选择已配置的测试构建类型" })
          : configs[0]
        if (configs.length > 1 && !config) return
        if (!(await dialog("运行该工程注册的测试？", "运行测试", dir))) return
        await runRegisteredTests(dir, config, log.write)
        return
      }
      case "localEdit": {
        if (m.root !== root || project.managed) throw Error("工程已切换，请重新选择文件")
        const file = String(m.file ?? "")
        const graphFile = project.cmakeGraph?.files.find((f) => f.path === file)
        if (!graphFile || !normalizeGraphPath(root, file))
          throw Error("找不到要修改的 CMakeLists.txt")
        const owned =
          ctx.workspaceState.get<string[]>(key(root) + ".ownedFiles") ?? []
        if (!owned.includes(file))
          throw Error("尚未授权修改此文件，请先勾选托管该文件")
        checkEditors(root, [file])
        const current = (await read(await safe(root, file))) ?? ""
        if (createHash("sha256").update(current).digest("hex") !== graphFile.revision)
          throw Error("文件在扫描后已被修改，请重新检测")
        if (m.edit?.op === "addLink") throw Error("请通过依赖编辑器添加链接")
        if (current.includes("# cpp-plus dependencies begin") && m.edit?.op?.endsWith("Link"))
          throw Error("请在项目依赖页管理依赖区块中的链接")
        const next = await applyLocalEdit(current, m.edit as LocalEdit)
        if (next !== current) {
          const node = project.cmakeGraph?.nodes.find(n => n.path === file)
          const shared = node?.build && node.test ? "生成和测试共享此文件。 " : ""
          const id = randomBytes(8).toString("hex")
          const uri = (name: string, text:string) => {
            const u = v.Uri.from({scheme:"cppplus",path:"/"+id+"/"+name+"/"+file})
            docs.set(u.toString(), text)
            return u
          }
          await v.commands.executeCommand("vscode.diff",uri("before", current),uri("after", next),
            file + " · 变更预览",{viewColumn:v.ViewColumn.Beside,preview:true})
          const choice = await v.window.showInformationMessage(shared + "应用 " + file + " 的变更？","应用更改","取消")
          if (choice !== "应用更改") return
          const k = key(root)
          if (!v.workspace.isTrusted || !roots().includes(root) ||
              !ctx.workspaceState.get<string[]>(k+".ownedFiles")?.includes(file))
            throw Error("文件授权已变化")
          checkEditors(root,[file])
          const previous = ctx.workspaceState.get<Options>(k)
          await commit(
            root,
            [{ file, before: current, after: next }],
            snapshot(root),
          )
          await ctx.workspaceState.update(k + ".before", previous ?? null)
        }
        log("已局部修改 " + file)
        preview = []
        await ctx.workspaceState.update(key(root)+".needsConfigure",true)
        project = await scan(root)
        void send("localResult", project)
        break
      }
      case "preview": {
        preview = (await scopedPlan(p, o, scope(), m.cmake ? { cmake: m.cmake } : {}, host))
          .changes
        void send(
          "preview",
          preview.map((c) => ({
            file: c.file,
            created: c.before === null,
            after: c.after?.slice(0, 9000),
          })),
        )
        break
      }
      case "diff": {
        const change = preview.find((c) => c.file === m.file)
        if (!change) return
        const doc = (s: string | null, kind: string) => {
          const uri = v.Uri.from({
            scheme: "cppplus",
            path: "/" + Date.now() + "/" + kind + "/" + change.file,
          })
          docs.set(uri.toString(), s ?? "")
          return uri
        }
        await v.commands.executeCommand(
          "vscode.diff",
          doc(change.before, "before"),
          doc(change.after, "after"),
          change.file + " · 变更预览",
          { viewColumn: v.ViewColumn.Beside, preview: true },
        )
        break
      }
      case "apply":
      case "validate": {
        const omitted = new Set<string>(m.omitted ?? [])
        if (omitted.size && !preview.some(c => !omitted.has(c.file)))
          throw Error("请重新预览并至少保留一项更改")
        const requested = scope()
        const pendingConfigure =
          m.type === "validate" &&
          requested === "none" &&
          !!p.managed &&
          !!p.needsConfigure
        // An explicit environment restore can run without any option edits.
        const execution =
          m.type === "apply" && (requested === "none" || requested === "settings")
            ? "configure"
            : pendingConfigure
              ? "full"
              : requested
        if (execution === "none") return
        for (const c of preview.filter(c => !omitted.has(c.file)))
          if ((await read(join(root, c.file))) !== c.before) {
            preview = []
            throw Error("预览后文件发生变化，请重新检测并预览 " + c.file)
          }
        preview = []
        try {
          project = await apply(
            p,
            o,
            execution,
            { cmake: m.cmake, omitted },
          )
          log("配置已应用 · " + root)
        } catch (e) {
          if (e instanceof ConfigurationFailed)
            await ctx.workspaceState.update(key(root), o)
          project = await scan(root, e instanceof ConfigurationFailed || execution === "dependencies")
          void send("failed", project)
          if (execution === "dependencies") {
            log(String(e))
            throw Error("新增依赖检查失败，请查看终端输出")
          }
          throw e
        }
        void send("project", project)
        break
      }
      case "verify": {
        const latest = await scan(root, false, undefined, true)
        if ((latest.managed || latest.buildReady) && latest.needsConfigure) {
          project = await apply(latest, latest.options, "full")
          void send("project", project)
          break
        }
        await verify(latest, latest.options, log, hooks, host)
        break
      }
      case "checkVcpkg":
        void send("vcpkgCheck", {
          workspace: root,
          check: await probeVcpkg(o.vcpkg),
        })
        break
      case "probe": {
        void send("probe", {
          root,
          ...(await probeCompilers(root, o)),
        })
        break
      }
      case "undo": {
        preview = []
        if (
          !(await dialog(
            "回滚上次配置？",
            "回滚",
            "仅恢复配置与新建源码。保留构建目录、已安装的软件和依赖。",
          ))
        )
          return
        checkEditors(root)
        await restore(root, snapshot(root))
        await ctx.workspaceState.update(key(root)+".builtEntry",undefined)
        await ctx.workspaceState.update(key(root) + ".failedWrite", undefined)
        await ctx.workspaceState.update(key(root) + ".verified", undefined)
        await ctx.workspaceState.update(key(root) + ".mode", undefined)
        await ctx.workspaceState.update(key(root) + ".needsConfigure", undefined)
        await ctx.workspaceState.update(
          key(root),
          ctx.workspaceState.get(key(root) + ".before") ?? undefined,
        )
        project = await scan(root)
        void send("project", project)
        log("已回滚配置，请重新加载窗口")
        break
      }
      case "search":
        void send(
          "results",
          await search(
            root,
            o,
            m.backend,
            String(m.query),
            !!m.installed,
            p.dependencies?.installed
              .filter(
                (x) =>
                  x.triplet ===
                  (o.targetEnv === "native"
                    ? p.dependencies?.native
                    : o.vcpkgTriplet),
              )
              .map((x) => x.name),
            host,
          ),
        )
        break
      case "openEnvironment":
        await v.commands.executeCommand(
          "revealInExplorer",
          v.Uri.file(join(root, envFolder)),
        )
        break
      case "apt": {
        const parts = aptCommand(m.action, m.name)
        if (!m.link || m.action !== "install") {
          await terminal(parts, root, async () => {
            if (project === p) void send("refreshCatalog", root)
          })
          break
        }
        const targets: string[] = m.cmake.targets.map(
          (t: { name: string }) => t.name,
        )
        const target =
          targets.length === 1
            ? targets[0]
            : await v.window.showQuickPick(targets, {
                title: "将 " + m.name + " 链接到哪个目标？",
              })
        if (!target) break
        await terminal(parts, root, async () => {
          if (project === p) void send("refreshCatalog", root)
          const pkg = (await search(root, o, "APT", m.name, true, [], host)).find(
            (x) => x.name === m.name,
          )
          if (!pkg?.modules?.length) {
            void v.window.showWarningMessage(
              m.name + " 未检测到可用的 pkg-config 模块，未添加链接。",
            )
            return
          }
          const module =
            pkg.modules.length === 1
              ? pkg.modules[0]
              : await v.window.showQuickPick(pkg.modules, {
                  title: "选择 " + m.name + " 的链接模块",
                })
          if (!module) return
          if (project !== originalProject || !panel) {
            void v.window.showInformationMessage(
              m.name + " 已安装，工程已切换，请重新选择链接目标。",
            )
            return
          }
          p.availableModules = [
            ...new Set([...(p.availableModules ?? []), ...pkg.modules]),
          ]
          void send("aptLinked", { root, target, module, pkg })
        })
        break
      }
      case "tool": {
        if (m.name === "vcpkg") {
          const state = await probeVcpkg(o.vcpkg)
          if (state.state === "permission") {
            await terminal(["chmod", "u+x", "--", join(o.vcpkg, "vcpkg")], root)
            break
          }
          if (state.state !== "missing" && state.state !== "bootstrap")
            throw Error(state.message + "，请重新检测")
          await terminal(
            [
              "/bin/bash",
              "-c",
              'set -e; if [ ! -f "$1/bootstrap-vcpkg.sh" ]; then git clone --depth 1 https://github.com/microsoft/vcpkg.git "$1"; fi; "$1/bootstrap-vcpkg.sh" -disableMetrics',
              "cpp-plus",
              o.vcpkg,
            ],
            root,
          )
        } else if (Object.hasOwn(tools, m.name))
          await terminal(aptCommand("install", tools[m.name]), root)
        break
      }
      case "batch": {
        const folders = []
        for (const e of await fs.readdir(root, { withFileTypes: true })) {
          if (!e.isDirectory() || ignored.test(e.name)) continue
          const dir = join(root, e.name)
          const files = await fs.readdir(dir)
          if (
            files.some((x) =>
              /^(CMakeLists\.txt|[Mm]akefile|src)$|\.(cpp|cc|c|cxx)$/.test(x),
            )
          )
            folders.push({ label: e.name, dir })
        }
        if (!folders.length) throw Error("没有找到子项目")
        const selected = await v.window.showQuickPick(folders, {
          canPickMany: true,
          title: "按各工程自动检测结果生成配置和编译数据库",
        })
        if (
          !selected?.length ||
          !(await dialog(
            "配置所选的 " + selected.length + " 个工程并执行构建配置命令？",
            "批量配置",
          ))
        )
          return
        for (const f of selected) {
          try {
            const sub = await scan(f.dir)
            if (sub.options.mode === "CMake" && !sub.managed && !sub.buildReady) {
              log("跳过未验证的 CMake 工程 · " + f.label)
              continue
            }
            await apply(sub, sub.options, "configure")
            log("✓ " + f.label)
          } catch (e) {
            log("✗ " + f.label + " " + String(e))
          }
        }
        break
      }
    }
  }
  let latestCatalog = 0
  async function dispatch(m: any) {
    if (m.type === "selectEntry") {
      if (busy) return
      const p = project
      if (!p || p.root !== m.root || !roots().includes(m.root) || !v.workspace.isTrusted)
        return
      if (m.role !== "build" && m.role !== "test") return
      if (m.file !== undefined && m.file !== null) {
        if (!p.cmakeGraph?.files.some((f) => f.path === m.file)) {
          void v.window.showErrorMessage("入口文件不存在：" + m.file)
          return
        }
      }
      const k = key(p.root) + (m.role === "build" ? ".buildEntry" : ".testEntry")
      // An explicit empty string records "user cleared this entry" and must
      // prevent auto-preselection from bringing it back on the next scan.
      busy = true
      void send("busy", true)
      try {
        const selection: EntrySelection = {}
        const storedBuild = ctx.workspaceState.get<string>(key(p.root) + ".buildEntry")
        const storedTest = ctx.workspaceState.get<string>(key(p.root) + ".testEntry")
        if (storedBuild !== undefined) selection.build = storedBuild
        if (storedTest !== undefined) selection.test = storedTest
        const owned =
          ctx.workspaceState.get<string[]>(key(p.root) + ".ownedFiles") ?? []
        selection[m.role as EntryRole] = m.file ?? ""
        const graph = await scanCmakeGraph(
          p.root,
          m.options ?? p.options,
          selection,
          m.role === "test" ? p.cmakeGraph?.selected.build : undefined,
          owned,
          m.role==="test" && !p.needsConfigure ? p.actualBuild : undefined,
          host,
        )
        await ctx.workspaceState.update(k, m.file ?? "")
        const changed = p.cmakeGraph?.selected.build !== graph.selected.build
        if (changed) {
          preview = []
          await ctx.workspaceState.update(key(p.root) + ".builtEntry", undefined)
        }
        project = changed ? await scan(p.root) : { ...p, cmakeGraph: graph }
        if (changed) void send("entryChanged", project)
        else void send("graphState", { root: p.root, graph })
      } catch (e) {
        void v.window.showErrorMessage(e instanceof Error ? e.message : String(e))
      } finally {
        busy = false
        void send("busy", false)
        flushNavigation()
      }
      return
    }
    if (m.type === "authorizeFile") {
      const p = project
      if (busy || !p || p.root !== m.root || !roots().includes(m.root) || !v.workspace.isTrusted)
        return
      if (!p.cmakeGraph?.files.some((f) => f.path === m.file)) return
      const owned =
        ctx.workspaceState.get<string[]>(key(p.root) + ".ownedFiles") ?? []
      const next = m.authorized
        ? [...new Set([...owned, m.file])]
        : owned.filter((x) => x !== m.file)
      await ctx.workspaceState.update(key(p.root) + ".ownedFiles", next)
      p.cmakeGraph.ownedFiles = next
      void send("graphState", { root: p.root, graph: p.cmakeGraph })
      return
    }
    if (m.type === "selectMode") {
      if (project && project.root === m.root && roots().includes(m.root) &&
          ["CMake", "Manual", "Direct", "Active", "Make"].includes(m.mode)) {
        await ctx.workspaceState.update(key(m.root) + ".mode", m.mode)
        updateMode(m.mode)
        preview = []
        if (m.mode==="CMake" && !project.cmakeGraph && !busy) {
          const p=project
          const fresh=await scan(p.root)
          if (project===p && selectedMode(p.root)==="CMake") {
            project=fresh
            void send("localResult",fresh)
          }
        }
      }
      return
    }
    if (m.type === "treeFiles" || m.type === "treeOpen") {
      const p = project
      if (!p || m.root !== p.root || !roots().includes(p.root)) return
      const reply = (data: object) => {
        if (p === project) void send("treeFiles", { root: p.root, request: m.request, ...data })
      }
      try {
        if (!v.workspace.isTrusted) throw Error("请先信任工作区")
        if (m.type === "treeFiles") reply({ entries: await treeFiles(p.root, m.path) })
        else {
          const file = await treePath(p.root, m.path, false)
          if (project === p) await v.window.showTextDocument(v.Uri.file(file), {preview:true})
        }
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e)
        if (m.type === "treeFiles") reply({error})
        else void send("error", error)
      }
      return
    }
    if (m.type === "navigation") {
      if (project && m.nav.root === project.root && roots().includes(project.root)) {
        if (manual !== (m.nav.mode === "Manual")) updateMode(m.nav.mode)
        syncSidebar(m.nav, m.route)
      }
      return
    }
    if (manual && (m.type === "verify" || m.type === "batch")) return
    if (m.type === "dashboard") return void open()
    if (m.type === "copySnippet" && typeof m.text === "string") {
      await v.env.clipboard.writeText(m.text)
      void v.window.showInformationMessage("已复制 CMake 片段")
      return
    }
    if (m.type === "notice" && typeof m.message === "string")
      return v.window.showErrorMessage(m.message)
    if (m.type === "install") return installer.request(m.id)
    if (m.type === "inventory") return installer.refresh()
    if (m.type === "details" && Object.hasOwn(pack, m.id))
      return v.commands.executeCommand("extension.open", m.id)
    if (m.type === "reload")
      return v.commands.executeCommand("workbench.action.reloadWindow")
    if (m.type === "scan") installer.refresh()
    if (m.type === "packageCatalog") {
      const p = project
      if (
        !p ||
        p.root !== m.root ||
        !roots().includes(p.root) ||
        !v.workspace.isTrusted ||
        !isLinuxHost(host)
      )
        return
      const request = ++latestCatalog
      const catalog = await packageCatalog(p.root, m.vcpkg)
      if (project !== p || request !== latestCatalog) return
      if (!catalog.unavailable.includes("pkg-config"))
        p.availableModules = catalog.modules.map((m) => m.name)
      void send("packageCatalog", { root: p.root, request: m.request, catalog })
      return
    }
    if (m.type === "model") {
      // 新建工程的“CMake 工程结构”只是需求预览，不落盘。
      if (
        project &&
        !project.existing &&
        (m.options ?? project.options).mode === "CMake" &&
        m.root === project.root
      ) {
        try {
          void send("model", {
            root: project.root,
            model: previewCmakeModel(project, m.options ?? project.options),
          })
        } catch (e) {
          void send("error", e instanceof Error ? e.message : String(e))
        }
      }
      return
    }
    if (busy) return
    busy = true
    shown = false
    void send("busy", true)
    try {
      await action(m)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      log("✗ " + msg)
      const notice =
        e instanceof ConfigurationFailed || !msg.includes("\n")
          ? msg
          : m.type === "validate" || m.type === "verify"
            ? "项目验证失败，详情见终端"
            : "操作失败，详情见终端"
      if (!project) void send("error", notice)
      else void v.window.showErrorMessage(notice)
    } finally {
      busy = false
      void send("busy", false)
      flushNavigation()
    }
  }
  function open(initial = "scan") {
    if (panel) {
      panel.reveal()
      if (!ready) return
      if (destination && project) return flushNavigation()
      installer.refresh()
      if (initial === "extensions") return send("extensions")
      void send(initial === "tools" ? "tools" : "dashboard")
      if (initial === "tools") {
        if (!project) return dispatch({ type: "scan" })
        return
      }
      if (initial !== "scan" || !project) return dispatch({ type: initial })
      return
    }
    panel = v.window.createWebviewPanel(
      "cppPlus.dashboard",
      title,
      v.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [v.Uri.joinPath(ctx.extensionUri, "dist")],
      },
    )
    const web = panel.webview
    const uri = (name: string) =>
      web.asWebviewUri(v.Uri.joinPath(ctx.extensionUri, "dist", name))
    const nonce = randomBytes(24).toString("hex")
    panel.onDidDispose(() => {
      panel = undefined
      ready = false
      destination = undefined
      project = undefined
      restoreMode()
      resetSidebar()
      docs.clear()
    })
    web.onDidReceiveMessage((m) => {
      if (m.type !== "ready") return dispatch(m)
      ready = true
      installer.refresh()
      if (initial === "extensions" && !destination) {
        void send("extensions")
        return send("busy", false)
      }
      if (!roots().length || !isLinuxHost(host)) {
        void send(
          "error",
          "工程配置需要打开 Linux 工作区，请通过 Remote SSH 打开工程。",
        )
        return send("busy", false)
      }
      if (initial === "tools") void send("tools")
      return dispatch({ type: destination || initial === "tools" ? "scan" : initial })
    })
    web.html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; font-src ${web.cspSource}; script-src 'nonce-${nonce}'"><link rel="stylesheet" href="${uri("web.css")}"></head><body><div id="root"></div><script nonce="${nonce}" src="${uri("web.js")}"></script></body></html>`
  }
  register("open", () => open())
  for (const role of ["build","test"] as const)
    register(role === "build" ? "pickBuild" : "pickTest",async()=>{
      const p=project
      if (!p?.cmakeGraph || busy) return
      const choice=await v.window.showQuickPick([
        ...p.cmakeGraph.files.map(f=>({label:f.path,description:f.hasProject?"入口候选":"子目录",file:f.path})),
        {label:"取消选择",description:"",file:""},
      ],{title:role==="build"?"选择生成入口":"选择测试入口"})
      if (choice && p===project) await dispatch({type:"selectEntry",root:p.root,role,file:choice.file||null})
    })
  register("tools", () => open("tools"))
  register("extensions", () => open("extensions"))
  for (const cmd of ["verify", "undo", "batch"])
    register(cmd, () => {
      if (cmd === "undo" || !manual) return open(cmd)
    })
  const syncSidebar = createSidebar(ctx, (route, add = false) => {
    destination = { route, add }
    open()
  }, () => open("extensions"))
  function resetSidebar() {
    const root = roots()[0] ?? ""
    syncSidebar({
      root, mode: selectedMode(root) ?? "CMake",
      targets: [], editable: false, linkEditable: false,
    })
  }
  resetSidebar()
}

// Diagnostic hook used by the packaged-bundle parser smoke test. It is not
// part of the VS Code extension API surface.
export { initCmakeSyntax as __initCmakeSyntaxForTest, parseCmakeSyntax as __parseCmakeSyntaxForTest } from "./cmakeSyntax"
