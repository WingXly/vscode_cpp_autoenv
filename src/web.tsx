import React, { useEffect, useState } from "react"
import type { Inventory, Status } from "./installer"
import { createRoot } from "react-dom/client"
import {
  pack,
  tools,
  Options,
  Package,
  Project,
  defaults,
  mappings,
  cVersions,
  cppVersions,
} from "./model"
import "@vscode/codicons/dist/codicon.css"
import "./web.css"
declare function acquireVsCodeApi(): { postMessage(m: any): void }
const host = acquireVsCodeApi()
const tabs = [
  ["settings-gear", "工程配置"],
  ["package", "包管理器"],
  ["tools", "工具链"],
  ["extensions", "扩展"],
  ["pulse", "诊断与日志"],
]
const icon = (name: string) => (
  <i aria-hidden className={"codicon codicon-" + name} />
)
const nameOf = (path: string) => path.split("/").pop()
const labels: Record<Status, string> = {
  installed: "已安装",
  pending: "已完成 · 待确认",
  installing: "正在安装",
  queued: "排队中",
  failed: "安装失败",
  missing: "未检测到",
}
function Extensions({ items }: { items: Inventory }) {
  const install = (id: string) => host.postMessage({ type: "install", id })
  const counts = (...states: Status[]) =>
    Object.values(items).filter((x) => states.includes(x.state)).length
  const failed = counts("failed"),
    missing = counts("missing"),
    active = counts("queued", "installing")
  return (
    <section className="addons">
      <div className="row wrap">
        <h2>配套扩展 · {Object.keys(pack).length}</h2>
        <span className="spacer" />
        <button onClick={() => host.postMessage({ type: "inventory" })}>
          {icon("refresh")} 刷新状态
        </button>
        {failed > 0 && (
          <button onClick={() => install("retry")}>
            重试失败项 ({failed})
          </button>
        )}
        <button
          className="primary"
          disabled={!missing && !failed}
          onClick={() => install("all")}
        >
          {icon("cloud-download")} 安装全部缺失扩展
        </button>
      </div>
      <p aria-live="polite">
        已安装 {counts("installed")}　未检测到 {missing}　处理中 {active}　失败{" "}
        {failed}　待确认 {counts("pending")}
      </p>
      <p>
        检测范围为当前扩展宿主。已禁用或仅安装在另一端的扩展可能不可见。安装由
        VS Code 执行，扩展包可能同时安装其成员。
      </p>
      {counts("pending") > 0 && (
        <p>
          安装命令已完成，当前宿主尚未检测到。请查看详情或{" "}
          <button
            className="link"
            onClick={() => host.postMessage({ type: "reload" })}
          >
            重新加载窗口
          </button>
          。
        </p>
      )}
      {Object.entries(pack).map(([id, name]) => {
        const row = items[id],
          s = row?.state
        return (
          <div className="item" key={id}>
            <div>
              <b>{name}</b>
              <small className="desc">{id}</small>
              {row?.error && <small className="desc error">{row.error}</small>}
            </div>
            <span
              className={
                s === "installed" ? "good" : s === "failed" ? "warn" : "muted"
              }
            >
              {s ? labels[s] : "检测中…"}
            </span>
            {(s === "missing" || s === "failed") && (
              <button onClick={() => install(id)}>
                {s === "failed" ? "重试" : "安装"}
              </button>
            )}
            <button onClick={() => host.postMessage({ type: "details", id })}>
              详情
            </button>
          </div>
        )
      })}
    </section>
  )
}
function App() {
  const [items, inventory] = useState<Inventory>({})
  const missing = Object.values(items).filter(
    (x) => x.state === "missing" || x.state === "failed",
  ).length
  const [p, set] = useState<Project>(),
    [o, opts] = useState(defaults),
    [tab, go] = useState(0),
    [busy, wait] = useState(true),
    [error, fail] = useState(""),
    [logs, log] = useState<string[]>([]),
    [files, show] = useState<any[] | null>(null)
  const [backend, source] = useState("vcpkg"),
    [query, querySet] = useState(""),
    [installed, filter] = useState(false),
    [results, found] = useState<Package[]>([])
  const [notice, note] = useState("")
  const send = (type: string, data: any = {}) => {
    if (busy) return
    wait(true)
    fail("")
    note("")
    host.postMessage({ type, options: o, ...data })
  }
  const dirty = JSON.stringify(o) !== JSON.stringify(p?.options)
  useEffect(() => {
    if (files)
      document.querySelector(".preview")?.scrollIntoView({ block: "center" })
  }, [files])
  const update = (part: Partial<Options>) => {
    opts({ ...o, ...part })
    show(null)
    note("")
  }
  useEffect(() => {
    function receive({ data: { type, data } }: MessageEvent) {
      if (type === "inventory") inventory(data)
      if (type === "extensions") go(3)
      if (type === "project") {
        set(data)
        opts(data.options)
        show(null)
      }
      if (type === "failed") {
        set(data)
        show(null)
      }
      if (type === "busy") wait(data)
      if (type === "error") fail(data)
      if (type === "log") {
        log((l) => [...l.slice(-199), data])
        note(data)
      }
      if (type === "preview") show(data)
      if (type === "results") found(data)
    }
    window.addEventListener("message", receive)
    host.postMessage({ type: "ready" })
    return () => window.removeEventListener("message", receive)
  }, [])
  const search = (be = backend, q = query, only = installed) => {
    source(be)
    filter(only)
    querySet(q)
    found([])
    send("search", { backend: be, query: q, installed: only })
  }
  function field(
    k: keyof Options,
    title: string,
    items?: (string | string[])[],
    hint = "",
    disable = false,
  ) {
    const value = String(o[k])
    const change = (
      e: React.ChangeEvent<HTMLSelectElement | HTMLInputElement>,
    ) => update({ [k]: e.target.value })
    return (
      <label className="field">
        <span>{title}</span>
        {items ? (
          <select value={value} disabled={disable} onChange={change}>
            {items.map((x) => (
              <option
                key={typeof x === "string" ? x : x[0]}
                value={typeof x === "string" ? x : x[0]}
              >
                {typeof x === "string" ? x : x[1]}
              </option>
            ))}
          </select>
        ) : (
          <input
            disabled={disable}
            value={value}
            onChange={change}
            placeholder={hint}
          />
        )}
      </label>
    )
  }
  function toggle(k: keyof Options, title: string, help = "") {
    return (
      <button
        className="toggle"
        type="button"
        role="switch"
        aria-checked={!!o[k]}
        onClick={() => update({ [k]: !o[k] })}
      >
        <span>
          <b>{title}</b>
          {help && <small>{help}</small>}
        </span>
        <span className="switch" />
      </button>
    )
  }
  const top = (
    <header>
      <div className="logo">
        C<span>++</span>
      </div>
      <div>
        <h1>C/C++ Extension Pack++</h1>
        <div className="muted">
          {p?.env ?? "VS Code"} &nbsp; / &nbsp; 开发环境
        </div>
      </div>
      <div className="spacer" />
      <button onClick={() => send("scan")} disabled={busy}>
        {icon("refresh")} 重新检测
      </button>
    </header>
  )
  if (!p)
    return (
      <main>
        {top}
        <p>{error || "正在检测工程与工具链…"}</p>
        <Extensions items={items} />
      </main>
    )
  const cm = o.mode === "CMake",
    existing = cm && p.existing,
    locked = existing && !o.standardOverride
  const bins =
    o.compiler === "Clang"
      ? ["clang", "clang++"]
      : o.compiler === "GCC"
        ? ["gcc", "g++"]
        : [o.cc, o.cxx]
  function versions(values: string[], i: number) {
    const result = values.map((n) => [
      n,
      (i ? "C++" : "C") +
        n +
        (p?.standards[bins[i]] && !p.standards[bins[i]].includes(n)
          ? " · 未通过探测"
          : ""),
    ])
    const current = i ? o.cpp : o.c
    if (!values.includes(current)) result.push([current, current])
    return result
  }
  function modifyPackage(x: Package, remove: boolean) {
    if (backend === "APT")
      return send("apt", {
        action: remove ? "remove" : "install",
        name: x.name,
      })
    if (backend === "pkg-config")
      update({
        system: remove
          ? o.system.filter((n) => n !== x.name)
          : [...o.system, x.name],
      })
    else {
      const links = { ...o.links }
      if (remove) delete links[x.name]
      else links[x.name] = mappings[x.name] ?? ""
      update({
        useVcpkg: true,
        ports: remove
          ? o.ports.filter((n) => n !== x.name)
          : [...o.ports, x.name],
        links,
      })
    }
  }
  const summary = [
    bins[1],
    o.clangd ? "clangd" : "gdb",
    cm ? "cmake" : o.mode === "Make" ? "make" : bins[0],
    cm && o.generator === "Ninja" ? "ninja" : "gdb",
  ]
  const badge = (v: string) => (
    <span className={v ? "good" : "warn"}>
      {icon(v ? "pass" : "warning")} {v || "未检测到"}
    </span>
  )
  const rootSelect =
    p.folders.length > 1 ? (
      <select
        aria-label="工作区"
        value={p.root}
        onChange={(e) => send("scan", { root: e.target.value })}
      >
        {p.folders.map((x) => (
          <option key={x}>{x}</option>
        ))}
      </select>
    ) : (
      <strong>{nameOf(p.root)}</strong>
    )
  return (
    <main aria-busy={busy}>
      {top}
      <nav>
        {tabs.map(([ico, label], i) => (
          <button
            className={i === tab ? "selected" : ""}
            key={label}
            onClick={() => {
              go(i)
              if (i === 1 && !results.length) search()
            }}
          >
            {icon(ico)} {label}
            {i === 3 && missing > 0 ? " (" + missing + ")" : ""}
          </button>
        ))}
      </nav>
      {busy && <div className="progress" />}
      {tab === 3 && <Extensions items={items} />}
      <fieldset disabled={busy} hidden={tab === 3}>
        <div className="row project">
          {icon("folder-opened")}
          {rootSelect}
          <span className="path" title={p.root}>
            {p.root}
          </span>
          <span className="spacer" />
          <small>
            {p.source.length} 个源文件 · {p.entries.length} 个入口
          </small>
        </div>
        {tab === 0 && (
          <>
            <div className="summary">
              {[...new Set(summary)].map((key) => (
                <button key={key} onClick={() => go(2)}>
                  <span>{key}</span>
                  {badge(p.versions[key])}
                </button>
              ))}
            </div>
            <div className="layout">
              <section>
                <h2>{icon("symbol-structure")} 构建配置</h2>
                <div className="grid">
                  {field("mode", "构建方式", [
                    "CMake",
                    "Make",
                    ["Direct", "直接编译"],
                    ["Active", "当前文件"],
                  ])}
                  {field("name", "工程名称", undefined, "app", existing)}
                  {!p.source.length &&
                    !existing &&
                    field("language", "新建源码", ["C++", "C"])}
                  {cm &&
                    !existing &&
                    field("type", "产物类型", [
                      ["Executable", "可执行文件"],
                      ["Static", "静态库"],
                      ["Shared", "动态库"],
                    ])}
                  {cm &&
                    field("generator", "生成器", ["Ninja", "Unix Makefiles"])}
                  {o.mode !== "Make" && (
                    <>
                      {field(
                        "compiler",
                        "编译器",
                        ["GCC", "Clang", ["Custom", "自定义"]],
                        "",
                        locked,
                      )}
                      {field("build", "构建类型", [
                        "Debug",
                        "Release",
                        "RelWithDebInfo",
                        "MinSizeRel",
                      ])}
                      {o.compiler === "Custom" && (
                        <>
                          {field("cc", "C 编译器")}
                          {field("cxx", "C++ 编译器")}
                        </>
                      )}
                      {field("c", "C 标准", versions(cVersions, 0), "", locked)}
                      {field(
                        "cpp",
                        "C++ 标准",
                        versions(cppVersions, 1),
                        "",
                        locked,
                      )}
                    </>
                  )}
                  {cm && field("directory", "构建目录")}
                  {cm &&
                    field("target", "构建目标", [
                      ["", "全部目标"],
                      ...p.targets.map((t) => [t.name, t.name]),
                    ])}
                </div>
                {existing &&
                  toggle(
                    "standardOverride",
                    "指定编译器与语言标准",
                    "已有工程默认沿用项目设置，目标级设置优先。",
                  )}
                {o.mode === "Make" && (
                  <p>
                    编译参数由 Makefile 控制。应用时使用 Bear 执行完整构建。
                  </p>
                )}
                {p.entries.length > 1 && cm && !existing && (
                  <p>将为每个 main() 生成独立目标。</p>
                )}
              </section>
              <section>
                <h2>{icon("symbol-method")} 语言服务</h2>
                {toggle(
                  "clangd",
                  "clangd",
                  o.clangd
                    ? "已选 clangd · 关闭 IntelliSense"
                    : "已选 IntelliSense · 关闭 clangd",
                )}
                {o.clangd && toggle("tidy", "clang-tidy", "后台静态检查")}
                {toggle("format", "保存时格式化", "使用 Clang-Format")}
                {o.format &&
                  field("style", "新建格式规范", [
                    "LLVM",
                    "Google",
                    "Microsoft",
                    "WebKit",
                    "Mozilla",
                    "GNU",
                  ])}
                {cm && toggle("preset", "生成 CMake Presets")}
                {toggle(
                  "extras",
                  "补全工程辅助文件",
                  ".clang-format · .clang-tidy · .clangd · .gitignore",
                )}
                <p>
                  语言服务切换后如未生效，可
                  <button className="link" onClick={() => send("reload")}>
                    重新加载窗口
                  </button>
                  。
                </p>
              </section>
            </div>
            <details>
              <summary>高级编译与调试选项</summary>
              <div className="grid">
                {!existing && o.mode !== "Make" && (
                  <>
                    {field("warnings", "编译警告", [
                      "-Wall",
                      "-Wall,-Wextra",
                      "-Wall,-Wextra,-Werror",
                      ["", "默认"],
                    ])}
                    {field("sanitize", "运行时检查", [
                      ["", "无"],
                      ["address", "ASan"],
                      ["undefined", "UBSan"],
                      ["thread", "TSan"],
                    ])}
                    {field("defines", "宏定义", undefined, "DEBUG,VERSION=2")}
                    {field(
                      "includes",
                      "头文件目录",
                      undefined,
                      "inc,lib/include",
                    )}
                    {field(
                      "flags",
                      "附加编译选项",
                      undefined,
                      "-pthread,-fPIC",
                    )}
                  </>
                )}
                {o.mode !== "Active" &&
                  field(
                    "program",
                    "调试程序路径",
                    undefined,
                    "自动识别，或指定项目内路径",
                  )}
                {field("args", "运行参数", undefined, "--verbose,input.txt")}
              </div>
              <p>列表项请用英文逗号分隔。更换工具链时建议指定新的构建目录。</p>
            </details>
            <div className="row end">
              <button onClick={() => send("batch")}>
                {icon("files")} 批量配置子项目
              </button>
              <button disabled={!p.snap} onClick={() => send("undo")}>
                {icon("discard")} 回滚上次配置
              </button>
            </div>
          </>
        )}
        {tab === 1 && (
          <>
            <section>
              <h2>
                {icon("library")} 依赖库{" "}
                <small>
                  项目清单 {o.ports.length} · 系统链接 {o.system.length}
                </small>
              </h2>
              <div className="row wrap">
                <select
                  className="compact"
                  value={backend}
                  onChange={(e) => search(e.target.value, "", false)}
                >
                  {["vcpkg", "APT", "pkg-config"].map((b) => (
                    <option key={b}>{b}</option>
                  ))}
                </select>
                <input
                  className="grow"
                  placeholder="搜索包名，如 fmt"
                  value={query}
                  onChange={(e) => querySet(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") search()
                  }}
                />
                <button onClick={() => search()}>{icon("search")} 搜索</button>
                <button
                  className={installed ? "primary" : ""}
                  onClick={() => search(backend, query, !installed)}
                >
                  {backend === "vcpkg" ? "项目依赖" : "已安装"}
                </button>
              </div>
              {backend === "vcpkg" && (
                <p>
                  添加到项目清单后，应用配置将通过 CMake 安装。
                  {!p.versions.vcpkg && (
                    <button className="link" onClick={() => go(2)}>
                      设置 vcpkg 路径或安装工具
                    </button>
                  )}
                </p>
              )}
              {backend === "APT" && (
                <p>系统级操作将在终端中确认，配置回滚不会卸载软件。</p>
              )}
              {backend === "pkg-config" && (
                <p>选择已安装的系统模块，添加至 CMake 链接目标。</p>
              )}
              {!busy && !results.length && (
                <p>没有匹配项，请检查关键词或工具链。</p>
              )}
              <div className="results">
                {results.map((x) => {
                  const added =
                    backend === "vcpkg"
                      ? o.ports.includes(x.name)
                      : backend === "APT"
                        ? x.installed
                        : o.system.includes(x.name)
                  return (
                    <div className="item" key={x.name}>
                      <div>
                        <b>{x.name}</b> <small>{x.version}</small>
                        <small className="desc">{x.description}</small>
                      </div>
                      <button
                        disabled={!cm && backend !== "APT"}
                        onClick={() => modifyPackage(x, added)}
                      >
                        {added ? "移除" : backend === "APT" ? "安装" : "添加"}
                      </button>
                    </div>
                  )
                })}
              </div>
            </section>
            {!cm && <p>切换到 CMake 模式即可自动链接依赖。</p>}
            {cm && (
              <section>
                <h2>项目链接</h2>
                {field(
                  "linkTarget",
                  "链接到目标",
                  undefined,
                  "新建工程默认全部，已有工程可填写目标名称",
                )}
                {o.ports.map((name) => (
                  <div className="item" key={name}>
                    <b>{name}</b>
                    <input
                      value={o.links[name] ?? ""}
                      onChange={(e) =>
                        update({
                          links: { ...o.links, [name]: e.target.value },
                        })
                      }
                      placeholder="仅安装，或填写 包名 目标名"
                    />
                    <button
                      onClick={() =>
                        update({ ports: o.ports.filter((x) => x !== name) })
                      }
                    >
                      移除
                    </button>
                  </div>
                ))}
                {o.system.map((x) => (
                  <div key={x} className="item">
                    {x}
                    <button
                      onClick={() =>
                        update({ system: o.system.filter((s) => s !== x) })
                      }
                    >
                      移除
                    </button>
                  </div>
                ))}
                <p>例如 fmt fmt::fmt。留空时由工程自行管理链接。</p>
              </section>
            )}
          </>
        )}
        {tab === 2 && (
          <section>
            <h2>Linux 工具链</h2>
            {field("vcpkg", "vcpkg 根目录")}
            {toggle(
              "systemBinaries",
              "vcpkg 使用系统工具",
              "下载 CMake 等工具失败时可开启。请先安装 zip、unzip、curl 和 Git。",
            )}
            {Object.keys(tools).map((k) => (
              <div className="item" key={k}>
                <b>{k}</b>
                {badge(p.versions[k])}
                {!p.versions[k] && (
                  <button onClick={() => send("tool", { name: k })}>
                    安装
                  </button>
                )}
              </div>
            ))}
          </section>
        )}
        {tab === 4 && (
          <section>
            <div className="row">
              <h2>执行记录</h2>
              <div className="spacer" />
              <button onClick={() => send("verify")}>验证已应用配置</button>
              <button onClick={() => log([])}>清空</button>
            </div>
            <pre>
              {logs.slice().reverse().join("\n\n") ||
                "暂无记录。验证将编译工程并检查编译数据库、语言服务和调试符号。"}
            </pre>
          </section>
        )}
        {files && (
          <section className="preview">
            <div className="row">
              <h2>配置变更 · {files.length}</h2>
              <span className="spacer" />
              <button onClick={() => show(null)}>关闭</button>
            </div>
            <p>
              仅预览文件内容。实际应用时会运行构建配置命令，并按检测结果更新调试路径。
            </p>
            {files.map((x) => (
              <div className="item" key={x.file}>
                <span className="good">{x.created ? "新增" : "修改"}</span>
                <b>{x.file}</b>
                <button onClick={() => send("diff", { file: x.file })}>
                  查看差异
                </button>
              </div>
            ))}
          </section>
        )}
      </fieldset>
      {tab !== 3 && (
        <footer>
          {error ? (
            <pre className="error">{error}</pre>
          ) : (
            notice && <div className="notice">{notice.slice(-240)}</div>
          )}
          <div className="row wrap">
            <span className="muted">
              {busy ? "执行中…" : dirty ? "● 有未应用的更改" : "项目级配置"}
            </span>
            <div className="spacer" />
            <button disabled={busy} onClick={() => send("preview")}>
              {icon("diff")} 预览变更
            </button>
            <button disabled={busy} onClick={() => send("apply")}>
              应用配置
            </button>
            <button
              disabled={busy}
              className="primary"
              onClick={() => send("validate")}
            >
              {icon("play")} 应用并验证
            </button>
          </div>
        </footer>
      )}
    </main>
  )
}
createRoot(document.getElementById("root")!).render(<App />)
