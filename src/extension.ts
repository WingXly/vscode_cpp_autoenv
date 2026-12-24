import * as v from "vscode"
import { createSidebar } from "./sidebar"
import { treeFiles, treePath } from "./treeFiles"
import type { Route } from "./navigation"
import { Installer } from "./installer"
import * as fs from "node:fs/promises"
import { join, basename, relative as pathRelative } from "node:path"
import { createHash, randomBytes } from "node:crypto"
import { Change, exists, restore, read } from "./io"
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
  planFor,
  previewCmakeModel,
  selectDirectory,
} from "./generate"
import { applyConfig, formatCmake, verify } from "./engine"
import type { ApplyIntent, EngineHooks } from "./engine"
import { renderCmake } from "./cmake"
import type { CmakeModel } from "./cmake"
import {
  buildWithCMakeTools,
  configuredBuildDirectory,
  configureWithCMakeTools,
} from "./cmaketools"
import { ConfigurationFailed, firstConfigurePreset } from "./presets"
import { editLinks } from "./linking"
import {
  aptCommand,
  aptPreview,
  search,
  usageFor,
  packageCatalog,
} from "./packages"
import { Project, Options, pack, tools, envFolder, canFormatCmake } from "./model"
const title = "C/C++ Extension Pack++"
export function activate(ctx: v.ExtensionContext) {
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
  let manual = false
  function updateMode(mode?: string) {
    manual = mode === "Manual"
    void v.commands.executeCommand("setContext", "cppPlus.manual", manual)
  }
  function restoreMode() {
    const root = roots()[0]
    updateMode(
      root ? ctx.workspaceState.get<Options>(key(root))?.mode : undefined,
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
    configure: (p, o, write, refresh) =>
      configureWithCMakeTools(p.root, o, write, refresh),
    build: (p, o, write) => buildWithCMakeTools(p.root, o, write),
  }
  async function scan(root: string, afterFailure = false) {
    const p = await discover(
      root,
      ctx.workspaceState.get<Options>(key(root)),
      roots(),
      ctx.workspaceState.get<string>(key(root) + ".verified"),
    )
    if (p.options.mode === "CMake" && !p.cmake)
      p.cmake = previewCmakeModel(p, p.options)
    if (!afterFailure && p.options.mode === "CMake" && p.existing) {
      const build =
        (await configuredBuildDirectory(root)) ??
        (await firstConfigurePreset(root))?.binaryDir
      if (build) {
        p.actualBuild = build
        p.targets = await targets(root, build)
        const rel = pathRelative(root, build).replace(/\\/g, "/")
        if (rel && rel !== "." && !rel.startsWith("..") && !rel.startsWith("/"))
          p.options.directory = rel
      }
    }
    p.snap = await exists(snapshot(root))
    p.env =
      (v.env.remoteName ? v.env.remoteName + " · " : "") +
      "Linux " +
      process.arch
    return p
  }
  function checkEditors(root: string) {
    const doc = v.workspace.textDocuments.find(
      (d) => d.isDirty && d.uri.fsPath.startsWith(root + "/"),
    )
    if (doc) throw Error("请先保存 " + basename(doc.fileName))
  }
  async function apply(
    p: Project,
    o: Options,
    test: boolean,
    intent: ApplyIntent = {},
  ) {
    checkEditors(p.root)
    if (o.mode === "CMake" && !roots().includes(p.root))
      throw Error(
        "请先将子工程作为独立的工作区文件夹打开，以免 CMake Tools 配置父工程",
      )
    const k = key(p.root)
    const previous = ctx.workspaceState.get<Options>(k)
    await ctx.workspaceState.update(k + ".verified", undefined)
    await applyConfig(p, o, snapshot(p.root), log, intent, {
      ...hooks,
      onCommitted: () =>
        ctx.workspaceState.update(k + ".before", previous ?? null),
    })
    await ctx.workspaceState.update(k, o)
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
    const latest = await scan(p.root)
    if (test) {
      await verify(latest, o, log, hooks)
      if (o.mode === "CMake" && o.preset && latest.cmakeRevision) {
        const source = await assertCmakeUnchanged(latest)
        const presets = await Promise.all(
          ["CMakePresets.json", "CMakeUserPresets.json"].map((file) =>
            read(join(p.root, file)),
          ),
        )
        if (cmakeRevisionOf(source, presets) !== latest.cmakeRevision)
          throw Error("验证期间 CMake Presets 已变化，请重新应用并验证")
        await ctx.workspaceState.update(k + ".verified", latest.cmakeRevision)
        latest.managed = true
      }
    }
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
    const display = parts
      .map((a) => (/^[\w.+/-]+$/.test(a) ? a : JSON.stringify(a)))
      .join(" ")
    let detail = display
    if (parts[1] === "apt-get") {
      const summary = await aptPreview(root, parts[2], parts[3])
      detail +=
        "\n\n" + summary + "\n\n请在终端核对最终清单，配置回滚不包含系统软件。"
    }
    if (!(await dialog("在 Linux 终端执行以下命令？", "执行", detail))) return
    const t = v.window.createTerminal({
      name: title,
      cwd: root,
      shellPath: "/bin/bash",
      shellArgs: [
        "-c",
        ' "$@"; rc=$?; echo; echo "exit $rc"; ' +
          (onSuccess ? 'if [ "$rc" = 0 ]; then exit 0; fi; ' : "") +
          'read -rp "Enter to close"; exit "$rc"',
        "cpp-plus",
        ...parts,
      ],
    })
    if (onSuccess) {
      const listener = v.window.onDidCloseTerminal((closed) => {
        if (t !== closed) return
        listener.dispose()
        if (
          closed.exitStatus?.code === 0 &&
          v.workspace.isTrusted &&
          roots().includes(root)
        )
          void onSuccess().catch((e) => v.window.showWarningMessage(String(e)))
      })
      ctx.subscriptions.push(listener)
    }
    t.show()
  }
  async function backupName(root: string) {
    let name = "CMakeLists.txt.bak"
    if (await exists(join(root, name))) {
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)
      name = "CMakeLists.txt.bak-" + stamp
      let n = 1
      while (await exists(join(root, name)))
        name = "CMakeLists.txt.bak-" + stamp + "-" + n++
    }
    return name
  }
  function cmakeDynamics(model: CmakeModel) {
    let count = 0
    for (const target of model.targets)
      for (const list of [
        target.sources,
        target.includes,
        target.compileFeatures,
        target.defines,
        target.compileOptions,
        target.linkOptions,
        target.links,
      ])
        count += list.filter((x) => x.dynamic).length
    for (const entry of model.pkgConfig)
      count += entry.modules.filter((x) => x.dynamic).length
    return count
  }
  async function action(m: any) {
    let root = project?.root ?? roots()[0]
    if (m.type === "scan" && roots().includes(m.root)) root = m.root
    if (!roots().includes(root)) root = roots()[0]
    if (!root) throw Error("请先打开一个 Linux 工程目录")
    if (!v.workspace.isTrusted || process.platform !== "linux")
      throw Error("请在受信任的 Linux 工作区或 Remote SSH 窗口运行")
    if (m.type === "scan" || !project || project.root !== root) {
      project = await scan(root)
      preview = []
      void send("project", project)
      if (m.type === "scan") return
    }
    const o: Options = m.options ?? project.options
    const originalProject = project
    const p =
      project.managed && (!o.preset || o.mode !== "CMake")
        ? { ...project, managed: false }
        : project
    switch (m.type) {
      case "editLinks": {
        if (p.existing && !p.managed && !p.linkBase)
          throw Error("此手写工程不能安全地自动改写链接")
        const input = m.links as import("./cmake").CmakeScopedValue[]
        try {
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
          void send("linkEdit", { ...state, root, target: m.target })
        } catch (e) {
          void send("linkEdit", {
            root,
            target: m.target,
            error: e instanceof Error ? e.message : String(e),
          })
        }
        break
      }
      case "preview": {
        await selectDirectory(p, o)
        preview = (await planFor(p, o, m.cmake ? { cmake: m.cmake } : {}))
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
      case "format": {
        if (!canFormatCmake(p, o))
          throw Error("请先选择 CMake 并勾选「由插件管理 CMake」，仅未格式化的现有工程可转换。")
        checkEditors(root)
        if (!p.cmake) throw Error("无法解析当前 CMakeLists.txt")
        await assertCmakeUnchanged(p)
        let generated: string
        try {
          generated = renderCmake(p.cmake)
        } catch (e) {
          throw Error(
            "生成 CMakeLists.txt 失败：" +
              (e instanceof Error ? e.message : String(e)),
          )
        }
        const unsupported = p.cmake.unsupported ?? []
        const dynamic = cmakeDynamics(p.cmake)
        const detail = [
          "将按受管规范格式重新生成 CMakeLists.txt（" +
            generated.split("\n").length +
            " 行），并在首行加入受管标记。",
          "新文件包含 " +
            p.cmake.targets.length +
            " 个目标、" +
            p.cmake.packages.length +
            " 个 find_package 声明。",
          unsupported.length
            ? "以下 " +
              unsupported.length +
              " 条命令/写法未识别，不会写入新文件：\n" +
              [
                ...new Set(
                  unsupported.map(
                    (x) => x.command + (x.reason ? "（" + x.reason + "）" : ""),
                  ),
                ),
              ]
                .slice(0, 12)
                .join("、")
            : "未发现未识别的 CMake 命令。",
          dynamic > 0
            ? "另有 " +
              dynamic +
              " 个变量/生成表达式条目无法静态确定，不会写入新文件。"
            : "",
          p.cmake.targets.length
            ? ""
            : "没有识别到 add_executable / add_library 目标；生成后的文件暂无构建目标，请确认后再接管。",
          "保留备份后可在工程根目录找回原文件。格式化后还需通过「应用并验证」才能托管。",
        ]
          .filter(Boolean)
          .join("\n\n")
        const choice = await v.window.showWarningMessage(
          "生成格式化 CMakeLists.txt？",
          { modal: true, detail },
          "保留备份并生成",
          "直接生成",
        )
        if (!choice) return
        const backup =
          choice === "保留备份并生成" ? await backupName(root) : null
        preview = []
        try {
          checkEditors(root)
          const k = key(root)
          const previous = ctx.workspaceState.get<Options>(k)
          await ctx.workspaceState.update(k + ".verified", undefined)
          const changes = await formatCmake(p, snapshot(root), log, backup)
          if (changes.length) {
            await ctx.workspaceState.update(k + ".before", previous ?? null)
            await ctx.workspaceState.update(k, p.options)
          }
          project = await scan(root)
          project.options.mode = o.mode
          project.options.preset = o.preset
          log("已格式化 CMakeLists.txt，尚未托管 · " + root)
        } catch (e) {
          project = await scan(root)
          void send("failed", project)
          throw e
        }
        void send("project", project)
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
        for (const c of preview)
          if ((await read(join(root, c.file))) !== c.before) {
            preview = []
            throw Error("预览后文件发生变化，请重新检测并预览 " + c.file)
          }
        preview = []
        try {
          project = await apply(
            p,
            o,
            m.type === "validate",
            m.cmake ? { cmake: m.cmake } : {},
          )
          log("配置已应用 · " + root)
        } catch (e) {
          if (e instanceof ConfigurationFailed)
            await ctx.workspaceState.update(key(root), o)
          project = await scan(root, e instanceof ConfigurationFailed)
          void send("failed", project)
          throw e
        }
        void send("project", project)
        break
      }
      case "verify": {
        const latest = p.options.mode === "CMake" ? await scan(root) : p
        await verify(latest, latest.options, log, hooks)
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
        await ctx.workspaceState.update(key(root) + ".verified", undefined)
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
          const pkg = (await search(root, o, "APT", m.name, true)).find(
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
            await apply(sub, sub.options, false)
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
        process.platform !== "linux"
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
      if (!roots().length || process.platform !== "linux") {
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
      root, mode: ctx.workspaceState.get<Options>(key(root))?.mode ?? "CMake",
      targets: [], editable: false, linkEditable: false,
    })
  }
  resetSidebar()
}
