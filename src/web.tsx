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
import type {
  CmakeModel,
  CmakeScopedValue,
  CmakeTarget,
} from "./cmake"
import {
  addPkgConfigDependency,
  addVcpkgDependency,
  removePkgConfigDependency,
  removeVcpkgDependency,
} from "./deps"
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
const targetTypes: Record<string, string> = {
  EXECUTABLE: "可执行文件",
  STATIC: "静态库",
  SHARED: "动态库",
  MODULE: "模块库",
  OBJECT: "对象库",
  DEFAULT: "库",
}
function ScopedList({
  items,
  allowDuplicates = false,
  editable,
  placeholder,
  onChange,
}: {
  items: CmakeScopedValue[]
  allowDuplicates?: boolean
  editable: boolean
  placeholder: string
  onChange: (items: CmakeScopedValue[]) => void
}) {
  const [text, setText] = useState("")
  const add = () => {
    const values = text
      .split(/[\n,]+/)
      .map((x) => x.trim())
      .filter(Boolean)
    if (!values.length) return
    const known = new Set(items.map((x) => x.value))
    const added = (
      allowDuplicates
        ? values
        : [...new Set(values)].filter((x) => !known.has(x))
    ).map((value) => ({ scope: "PRIVATE" as const, value }))
    if (added.length) onChange([...items, ...added])
    setText("")
  }
  return (
    <div className="prop">
      <div className="chips">
        {items.length ? (
          items.map((item, index) => (
            <span
              className={"chip" + (item.dynamic ? " dynamic" : "")}
              key={item.value + ":" + index}
              title={item.dynamic ? "变量或生成表达式，转换时不会写入" : item.scope}
            >
              {item.scope !== "PRIVATE" && (
                <small>{item.scope.toLowerCase()}</small>
              )}
              {item.value}
              {editable && (
                <button
                  type="button"
                  className="chip-x"
                  aria-label={"移除 " + item.value}
                  onClick={() =>
                    onChange(items.filter((_, i) => i !== index))
                  }
                >
                  ×
                </button>
              )}
            </span>
          ))
        ) : (
          <small>无</small>
        )}
      </div>
      {editable && (
        <div className="row add-row">
          <input
            value={text}
            placeholder={placeholder}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                add()
              }
            }}
          />
          <button type="button" onClick={add}>
            添加
          </button>
        </div>
      )}
    </div>
  )
}
function CmakeStructure({
  project,
  doc,
  editable,
  onEdit,
  onFormat,
}: {
  project: Project
  doc: CmakeModel
  editable: boolean
  onEdit: (doc: CmakeModel) => void
  onFormat: () => void
}) {
  const dynamicCount =
    doc.targets.reduce(
      (sum, target) =>
        sum +
        [
          target.sources,
          target.includes,
          target.compileFeatures,
          target.defines,
          target.compileOptions,
          target.linkOptions,
          target.links,
        ].reduce(
          (n, list) => n + list.filter((x) => x.dynamic).length,
          0,
        ),
      0,
    ) +
    doc.pkgConfig.reduce(
      (sum, entry) =>
        sum + entry.modules.filter((x) => x.dynamic).length,
      0,
    )
  const bad = doc.unsupported ?? []
  function editTarget(index: number, patch: Partial<CmakeTarget>) {
    onEdit({
      ...doc,
      targets: doc.targets.map((target, i) =>
        i === index ? { ...target, ...patch } : target,
      ),
    })
  }
  return (
    <section className="cmake-project">
      <div className="row wrap">
        <h2>{icon("type-hierarchy")} CMake 工程结构</h2>
        <span
          className={editable ? "good" : "warn"}
          data-managed={editable ? "true" : "false"}
        >
          {icon(editable ? "unlock" : "lock")}{" "}
          {!project.existing
            ? "首次应用后生成受管文件"
            : editable
              ? "受管 · 可直接修改"
              : "未托管 · 只读"}
        </span>
        <span className="spacer" />
        {project.existing && !editable && (
          <button type="button" onClick={onFormat}>
            {icon("file-code")} 生成格式化 CMakeLists
          </button>
        )}
      </div>
      <p>
        {!project.existing
          ? "以下是根据当前需求将生成的 CMakeLists 结构；首次应用后即可在面板中直接编辑源文件、头文件目录和依赖。"
          : editable
            ? "CMakeLists.txt 由本插件按规范格式管理。修改会重新生成同一格式的文件，构建、调试和测试仍由 CMake Tools 负责。"
            : "已识别现有 CMakeLists.txt 中显式声明的目标与依赖。当前只读；生成格式化 CMakeLists 后，才会由插件按规范格式重建并从面板修改。"}
      </p>
      {(bad.length > 0 || dynamicCount > 0) && (
        <p className="warn cmake-warning">
          {icon("warning")}{" "}
          {bad.length > 0 &&
            "未识别 " + bad.length + " 条命令或写法，转换时不会写入新文件：" +
              [...new Set(bad.map((x) => x.command))].slice(0, 8).join("、") +
              (new Set(bad.map((x) => x.command)).size > 8 ? "…" : "")}
          {bad.length > 0 && dynamicCount > 0 && "；"}
          {dynamicCount > 0 &&
            "包含 " +
              dynamicCount +
              " 个变量/生成表达式条目，转换时不会写入，需在受管文件中改为具体值。"}
        </p>
      )}
      {!doc.targets.length && (
        <p>未识别到 add_executable / add_library 目标；可生成格式化文件后补充。</p>
      )}
      {doc.targets.map((target, index) => (
        <div className="target" key={target.name + ":" + index}>
          <div className="row wrap target-title">
            <b>{target.name}</b>
            <span className="tag">
              {targetTypes[target.type] ?? target.type}
            </span>
          </div>
          <div className="prop-row">
            <span className="prop-name">源文件</span>
            <ScopedList
              items={target.sources}
              editable={editable}
              placeholder="src/example.cpp，可逗号分隔"
              onChange={(sources) => editTarget(index, { sources })}
            />
          </div>
          <div className="prop-row">
            <span className="prop-name">头文件目录</span>
            <ScopedList
              items={target.includes}
              editable={editable}
              placeholder="include，可逗号分隔"
              onChange={(includes) => editTarget(index, { includes })}
            />
          </div>
          <div className="prop-row">
            <span className="prop-name">链接目标</span>
            <ScopedList
              items={target.links}
              allowDuplicates
              editable={editable}
              placeholder="fmt::fmt，可逗号分隔"
              onChange={(links) => editTarget(index, { links })}
            />
          </div>
          {(target.compileFeatures.length > 0 ||
            target.compileOptions.length > 0 ||
            target.defines.length > 0 ||
            target.linkOptions.length > 0) && (
            <div className="target-meta">
              {target.compileFeatures.length > 0 && (
                <span>
                  标准特性：
                  {target.compileFeatures.map((x) => x.value).join(" ")}
                </span>
              )}
              {target.defines.length > 0 && (
                <span>
                  宏定义：{target.defines.map((x) => x.value).join(" ")}
                </span>
              )}
              {target.compileOptions.length > 0 && (
                <span>
                  编译选项：
                  {target.compileOptions.map((x) => x.value).join(" ")}
                </span>
              )}
              {target.linkOptions.length > 0 && (
                <span>
                  链接选项：
                  {target.linkOptions.map((x) => x.value).join(" ")}
                </span>
              )}
            </div>
          )}
        </div>
      ))}
      {doc.packages.length > 0 && (
        <div className="prop-row">
          <span className="prop-name">find_package</span>
          <div className="chips">
            {doc.packages.map((x) => (
              <span className="chip" key={x.name + ":" + x.args.join(" ")}>
                {x.name}
                {x.args.length > 0 && (
                  <small>{x.args.join(" ")}</small>
                )}
              </span>
            ))}
          </div>
        </div>
      )}
      {doc.pkgConfig.length > 0 && (
        <div className="prop-row">
          <span className="prop-name">pkg-config</span>
          <div className="chips">
            {doc.pkgConfig.flatMap((entry) =>
              entry.modules.map((module) => (
                <span className="chip" key={entry.prefix + ":" + module.value}>
                  {module.value}
                  <small>{entry.prefix}</small>
                </span>
              )),
            )}
          </div>
        </div>
      )}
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
  const [doc, setDoc] = useState<CmakeModel | null>(null)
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
    host.postMessage({
      type,
      options: o,
      ...(doc ? { cmake: doc } : {}),
      ...data,
    })
  }
  const dirty =
    JSON.stringify(o) !== JSON.stringify(p?.options) ||
    (!!doc &&
      !!p?.cmake &&
      JSON.stringify(doc) !== JSON.stringify(p.cmake))
  useEffect(() => {
    if (!p || p.existing || o.mode !== "CMake") return
    const timer = setTimeout(
      () => host.postMessage({ type: "model", root: p.root, options: o }),
      120,
    )
    return () => clearTimeout(timer)
  }, [o, p])
  useEffect(() => {
    if (files)
      document.querySelector(".preview")?.scrollIntoView({ block: "center" })
  }, [files])
  const update = (part: Partial<Options>) => {
    const next = { ...o, ...part }
    if (!p?.existing && o.linkTarget) {
      if (
        part.name !== undefined &&
        o.linkTarget === o.name &&
        doc?.targets.length === 1
      )
        next.linkTarget = part.name
      if (part.type !== undefined && (p?.entries.length ?? 0) > 1)
        next.linkTarget = ""
    }
    opts(next)
    show(null)
    note("")
  }
  const editDoc = (next: CmakeModel) => {
    setDoc(next)
    show(null)
    note("")
    fail("")
  }
  useEffect(() => {
    let current: Project | undefined
    function receive({ data: { type, data } }: MessageEvent) {
      if (type === "project") current = data
      if (type === "inventory") inventory(data)
      if (type === "extensions") go(3)
      if (type === "project") {
        set(data)
        opts(data.options)
        setDoc(data.cmake ?? null)
        show(null)
      }
      if (type === "model" && data.root === current?.root) setDoc(data.model)
      if (type === "failed") {
        // Keep unsaved edits on preflight failure. After a write or conflict
        // reload the manifest and the CMake model together.
        if (
          current?.root !== data.root ||
          current?.cmakeSource !== data.cmakeSource ||
          current?.manifestSource !== data.manifestSource ||
          current?.managed !== data.managed
        ) {
          opts(data.options)
          setDoc(data.cmake ?? null)
        }
        current = data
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
    if (cm) {
      if (p?.existing && !p.managed) {
        fail("当前 CMakeLists 未托管，请先生成格式化 CMakeLists 再修改依赖")
        return
      }
      if (!doc) {
        fail("尚未识别到 CMake 工程结构")
        return
      }
      try {
        if (backend === "pkg-config") {
          const next = remove
            ? removePkgConfigDependency(doc, x.name)
            : addPkgConfigDependency(doc, x.name, o.linkTarget)
          update({
            system: remove
              ? o.system.filter((n) => n !== x.name)
              : o.system.includes(x.name)
                ? o.system
                : [...o.system, x.name],
          })
          editDoc(next)
        } else {
          const mapping = remove
            ? (o.links[x.name] ?? mappings[x.name] ?? "")
            : (mappings[x.name] ?? o.links[x.name] ?? "")
          const links = { ...o.links }
          if (remove) delete links[x.name]
          else links[x.name] = mapping
          const next = remove
            ? removeVcpkgDependency(doc, mapping)
            : addVcpkgDependency(doc, mapping, o.linkTarget)
          update({
            useVcpkg: true,
            ports: remove
              ? o.ports.filter((n) => n !== x.name)
              : o.ports.includes(x.name)
                ? o.ports
                : [...o.ports, x.name],
            links,
          })
          editDoc(next)
        }
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e))
      }
      return
    }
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
                {cm &&
                  toggle(
                    "preset",
                    "生成受管 CMake Presets",
                    "新建或受管工程推荐开启；已有工程默认沿用其 CMake Tools 配置。",
                  )}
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
            {cm && doc && (
              <CmakeStructure
                project={p}
                doc={doc}
                editable={!!p.managed}
                onEdit={editDoc}
                onFormat={() => send("format")}
              />
            )}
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
                  o.mode !== "CMake" &&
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
                  添加后会写入项目清单和受管 CMakeLists；应用时由 CMake Tools
                  配置并自动安装。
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
              {cm && p.existing && !p.managed && backend !== "APT" && (
                <p className="warn">
                  {icon("warning")}{" "}
                  当前 CMakeLists 未托管，依赖修改已锁定；请先在“工程配置”中生成格式化
                  CMakeLists。
                </p>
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
                        disabled={
                          (!cm && backend !== "APT") ||
                          (cm &&
                            p.existing &&
                            !p.managed &&
                            backend !== "APT")
                        }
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
                  [
                    ["", "全部目标"],
                    ...(doc?.targets.map((t) => [t.name, t.name]) ?? []),
                  ],
                  "",
                  false,
                )}
                {!p.existing &&
                  o.ports.map((name) => (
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
                {!p.existing &&
                  o.system.map((x) => (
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
                {!p.existing ? (
                  <p>
                    例如 fmt fmt::fmt。留空时由工程自行管理链接；受管工程生成后可直接在
                    CMake 工程结构中增删链接目标。
                  </p>
                ) : (
                  <p>
                    依赖与链接目标请在“工程配置 → CMake 工程结构”或上方包管理器中修改。
                  </p>
                )}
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
