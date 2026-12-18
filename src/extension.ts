import * as v from "vscode"
import { Installer } from "./installer"
import * as fs from "node:fs/promises"
import { join, basename } from "node:path"
import { createHash, randomBytes } from "node:crypto"
import { Change, exists, restore, read } from "./io"
import { discover, ignored } from "./inspect"
import { planFor, selectDirectory } from "./generate"
import { applyConfig, verify } from "./engine"
import { aptCommand, aptPreview, search } from "./packages"
import { Project, Options, pack, tools } from "./model"
const title = "C/C++ Extension Pack++"
export function activate(ctx: v.ExtensionContext) {
  const register = (name: string, run: () => any) =>
    ctx.subscriptions.push(v.commands.registerCommand("cppPlus." + name, run))
  const output = v.window.createOutputChannel(title)
  const docs = new Map<string, string>()
  ctx.subscriptions.push(
    output,
    v.workspace.registerTextDocumentContentProvider("cppplus", {
      provideTextDocumentContent: (uri) => docs.get(uri.toString()) ?? "",
    }),
    v.window.registerTreeDataProvider("cppPlus.start", {
      getChildren: () => [],
      getTreeItem: (item) => item as v.TreeItem,
    }),
  )
  let panel: v.WebviewPanel | undefined,
    project: Project | undefined,
    busy = false,
    preview: Change[] = []
  const roots = () =>
    v.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? []
  const key = (root: string) => createHash("sha256").update(root).digest("hex")
  const snapshot = (root: string) =>
    join(ctx.globalStorageUri.fsPath, key(root) + ".json")
  const send = (type: string, data?: any) =>
    panel?.webview.postMessage({ type, data })
  const installer = new Installer(
    (id) => !!v.extensions.getExtension(id),
    (id) =>
      v.commands.executeCommand("workbench.extensions.installExtension", id),
    (items) => void send("inventory", items),
  )
  ctx.subscriptions.push(v.extensions.onDidChange(() => installer.refresh()))
  const log = (line: string) => {
    output.appendLine(line)
    void send("log", line)
  }
  async function scan(root: string) {
    const p = await discover(
      root,
      ctx.workspaceState.get<Options>(key(root)),
      roots(),
    )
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
  async function apply(p: Project, o: Options, test: boolean) {
    checkEditors(p.root)
    const k = key(p.root)
    const previous = ctx.workspaceState.get<Options>(k)
    const changes = await applyConfig(p, o, snapshot(p.root), log)
    if (changes.length)
      await ctx.workspaceState.update(k + ".before", previous ?? null)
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
    if (test) await verify(latest, o, log)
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
  async function terminal(parts: string[], root: string) {
    const display = parts
      .map((a) => (/^[\w.+/-]+$/.test(a) ? a : JSON.stringify(a)))
      .join(" ")
    let detail = display
    if (parts[1] === "apt-get") {
      const summary = await aptPreview(root, parts[2], parts[3])
      log(summary)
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
        ' "$@"; rc=$?; echo; echo "exit $rc"; read -rp "Enter to close" ',
        "cpp-plus",
        ...parts,
      ],
    })
    t.show()
    log("已交给终端，完成后请重新检测 · " + display)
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
    const p = project,
      o: Options = m.options ?? p.options
    switch (m.type) {
      case "preview": {
        await selectDirectory(p, o)
        preview = (await planFor(p, o)).changes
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
        for (const c of preview)
          if ((await read(join(root, c.file))) !== c.before) {
            preview = []
            throw Error("预览后文件发生变化，请重新检测并预览 " + c.file)
          }
        preview = []
        try {
          project = await apply(p, o, m.type === "validate")
          log("配置已应用 · " + root)
        } catch (e) {
          project = await scan(root)
          void send("failed", project)
          throw e
        }
        void send("project", project)
        break
      }
      case "verify":
        await verify(p, p.options, log)
        break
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
          await search(root, o, m.backend, String(m.query), !!m.installed),
        )
        break
      case "apt":
        await terminal(aptCommand(m.action, m.name), root)
        break
      case "tool": {
        if (m.name === "vcpkg")
          await terminal(
            [
              "/bin/bash",
              "-c",
              'set -e; git clone --depth 1 https://github.com/microsoft/vcpkg.git "$1" && "$1/bootstrap-vcpkg.sh" -disableMetrics',
              "cpp-plus",
              o.vcpkg,
            ],
            root,
          )
        else if (Object.hasOwn(tools, m.name))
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
  async function dispatch(m: any) {
    if (m.type === "install") return installer.request(m.id)
    if (m.type === "inventory") return installer.refresh()
    if (m.type === "details" && Object.hasOwn(pack, m.id))
      return v.commands.executeCommand("extension.open", m.id)
    if (m.type === "reload")
      return v.commands.executeCommand("workbench.action.reloadWindow")
    if (m.type === "scan") installer.refresh()
    if (busy) return
    busy = true
    void send("busy", true)
    try {
      await action(m)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      log("✗ " + msg)
      void send("error", msg)
      if (!panel) void v.window.showErrorMessage(msg)
    } finally {
      busy = false
      void send("busy", false)
    }
  }
  function open(initial = "scan") {
    if (panel) {
      panel.reveal()
      installer.refresh()
      if (initial === "extensions") return send("extensions")
      if (initial !== "scan") return dispatch({ type: initial })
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
      project = undefined
      docs.clear()
    })
    web.onDidReceiveMessage((m) => {
      if (m.type !== "ready") return dispatch(m)
      installer.refresh()
      if (
        initial === "extensions" ||
        !roots().length ||
        process.platform !== "linux"
      )
        void send("extensions")
      if (!roots().length || process.platform !== "linux") {
        void send(
          "error",
          "工程配置需要打开 Linux 工作区。可先在此安装扩展，再通过 Remote SSH 打开工程。",
        )
        return send("busy", false)
      }
      return dispatch({ type: initial === "extensions" ? "scan" : initial })
    })
    web.html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; font-src ${web.cspSource}; script-src 'nonce-${nonce}'"><link rel="stylesheet" href="${uri("web.css")}"></head><body><div id="root"></div><script nonce="${nonce}" src="${uri("web.js")}"></script></body></html>`
  }
  register("open", () => open())
  register("extensions", () => open("extensions"))
  for (const cmd of ["verify", "undo", "batch"]) register(cmd, () => open(cmd))
}
