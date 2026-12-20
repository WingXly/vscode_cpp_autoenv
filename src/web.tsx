import { portRequirements } from "./platform"
import { aptPorts, portForModule, systemMatch } from "./providers"
import { proxies } from "./mirror"
import { linkSnippet } from "./deps"
import React, { useEffect, useState } from "react"
import type { Inventory, Status } from "./installer"
import { createRoot } from "react-dom/client"
import {
  pack,
  tools,
  Options,
  Package,
  LinkChoice,
  Project,
  defaults,
  mappings,
  compilerBins,
  suggestedBuildDirectory,
  cVersions,
  cppVersions,
} from "./model"
import type { CmakeModel, CmakeScopedValue, CmakeTarget } from "./cmake"
import {
  linkedTargets,
  mapping,
  setModuleTargets,
  setPackageTargets,
  removeVcpkgDependency,
} from "./deps"
import "@vscode/codicons/dist/codicon.css"
import "./web.css"
declare function acquireVsCodeApi(): { postMessage(m: any): void }
const host = acquireVsCodeApi()
const tabs = [
  ["project", "settings-gear", "工程配置"],
  ["cmake", "type-hierarchy", "CMake 工程结构"],
  ["packages", "package", "包管理器"],
  ["tools", "tools", "工具链"],
] as const
type Tab = (typeof tabs)[number][0] | "extensions"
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
              title={
                item.dynamic ? "变量或生成表达式，转换时不会写入" : item.scope
              }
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
                  onClick={() => onChange(items.filter((_, i) => i !== index))}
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
        ].reduce((n, list) => n + list.filter((x) => x.dynamic).length, 0),
      0,
    ) +
    doc.pkgConfig.reduce(
      (sum, entry) => sum + entry.modules.filter((x) => x.dynamic).length,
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
            "未识别 " +
              bad.length +
              " 条命令或写法，转换时不会写入新文件：" +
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
        <p>
          未识别到 add_executable / add_library 目标；可生成格式化文件后补充。
        </p>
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
                {x.args.length > 0 && <small>{x.args.join(" ")}</small>}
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
type Manager = "pkg-config" | "vcpkg"
function LinkEditor({
  name,
  provider,
  manual,
  model,
  initial,
  onSave,
  onCancel,
}: {
  name: string
  provider: Manager
  manual: boolean
  model: CmakeModel
  initial: string
  onSave: (text: string, choices: LinkChoice[]) => void
  onCancel: () => void
}) {
  const [first, ...rest] = initial.trim().split(/\s+/)
  const [pkg, setPkg] = useState(first || name)
  const [libs, setLibs] = useState(rest.join(" "))
  const invalid =
    provider === "vcpkg" &&
    (!/^[\w.+-]+$/.test(pkg.trim()) ||
      !libs
        .trim()
        .split(/\s+/)
        .every((x) => /^[\w.:+-]+$/.test(x)))
  const [choices, choose] = useState<LinkChoice[]>(() => {
    const selected = linkedTargets(model, rest).filter(
      (v, i, a) => a.findIndex((x) => x.target === v.target) === i,
    )
    return !selected.length && model.targets.length === 1
      ? [{ target: model.targets[0].name, scope: "PRIVATE" }]
      : selected
  })
  let snippet = ""
  if (manual && choices.length && !invalid) {
    try {
      snippet = linkSnippet(
        model,
        provider === "pkg-config" ? name : "",
        pkg.trim() + " " + libs.trim(),
        choices,
      )
    } catch (e) {
      snippet = "# " + (e as Error).message
    }
  }
  return (
    <div className="link-editor">
      <h3>管理链接 · {name}</h3>
      {provider === "vcpkg" && (
        <details open={!initial}>
          <summary>高级 · CMake 映射</summary>
          <div className="grid">
            <label className="field">
              <span>CMake 包名</span>
              <input
                value={pkg}
                onChange={(e) => setPkg(e.target.value)}
                placeholder="fmt"
              />
            </label>
            <label className="field">
              <span>导入目标（空格分隔）</span>
              <input
                value={libs}
                onChange={(e) => setLibs(e.target.value)}
                placeholder="fmt::fmt"
              />
            </label>
          </div>
        </details>
      )}
      <p>
        {manual
          ? "未托管工程 · 此片段只供手动合并。需要 vcpkg 库时，请先选「仅安装」并应用配置。"
          : "勾选要链接的工程目标，取消勾选即可解除链接。保存后点击「应用配置」写入工程。"}
      </p>
      {model.targets.map((t) => {
        const selected = choices.find((x) => x.target === t.name)
        return (
          <div className="row link-choice" key={t.name}>
            <label>
              <input
                type="checkbox"
                checked={!!selected}
                onChange={(e) =>
                  choose(
                    e.target.checked
                      ? [...choices, { target: t.name, scope: "PRIVATE" }]
                      : choices.filter((x) => x.target !== t.name),
                  )
                }
              />
              {t.name}
            </label>
            <span className="spacer" />
            <select
              aria-label={t.name + " 链接作用域"}
              disabled={!selected}
              value={selected?.scope ?? "PRIVATE"}
              onChange={(e) =>
                choose(
                  choices.map((x) =>
                    x.target === t.name
                      ? { ...x, scope: e.target.value as LinkChoice["scope"] }
                      : x,
                  ),
                )
              }
            >
              {["PRIVATE", "PUBLIC", "INTERFACE"].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </div>
        )
      })}
      {manual && choices.length > 0 && !invalid && (
        <pre className="snippet">{snippet || "所选目标已有这些链接"}</pre>
      )}
      <div className="row wrap end">
        {invalid && choices.length > 0 && (
          <small className="warn">请填写有效的包名和导入目标</small>
        )}
        <button onClick={onCancel}>{manual ? "关闭" : "取消"}</button>
        {!manual && (
          <button
            className="primary"
            disabled={
              choices.length ? invalid : !linkedTargets(model, rest).length
            }
            onClick={() =>
              onSave(
                provider === "vcpkg" ? pkg.trim() + " " + libs.trim() : initial,
                choices,
              )
            }
          >
            {choices.length ? "保存链接" : "解除全部链接"}
          </button>
        )}
      </div>
    </div>
  )
}

function App() {
  const [items, inventory] = useState<Inventory>({})
  const [p, set] = useState<Project>(),
    [o, opts] = useState(defaults),
    [tab, go] = useState<Tab>("project"),
    [busy, wait] = useState(true),
    [error, fail] = useState(""),
    [files, show] = useState<any[] | null>(null)
  const [editing, edit] = useState("")
  const [doc, setDoc] = useState<CmakeModel | null>(null)
  const [mirrorOpen, showMirror] = useState(false)
  const [custom, setCustom] = useState(false) // HTTPS 资产缓存
  const [backend, source] = useState("自动"),
    [query, querySet] = useState(""),
    [installed, filter] = useState(false),
    [results, found] = useState<Package[]>([])
  useEffect(() => {
    if (tab === "cmake" && o.mode !== "CMake") go("project")
  }, [tab, o.mode])
  const send = (type: string, data: any = {}) => {
    if (busy) return
    wait(true)
    fail("")
    host.postMessage({
      type,
      options: o,
      ...(doc ? { cmake: doc } : {}),
      ...data,
    })
  }
  const dirty =
    JSON.stringify(o) !== JSON.stringify(p?.options) ||
    (!!doc && !!p?.cmake && JSON.stringify(doc) !== JSON.stringify(p.cmake))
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
    if (
      !p?.existing &&
      part.name !== undefined &&
      doc?.targets.length === 1 &&
      doc.targets[0].name === o.name
    ) {
      next.linkChoices = Object.fromEntries(
        Object.entries(o.linkChoices ?? {}).map(([k, v]) => [
          k,
          v.map((c) =>
            c.target === o.name ? { ...c, target: part.name! } : c,
          ),
        ]),
      )
    }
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
  }
  const editDoc = (next: CmakeModel) => {
    setDoc(next)
    show(null)
    fail("")
  }
  useEffect(() => {
    let current: Project | undefined
    function receive({ data: { type, data } }: MessageEvent) {
      if (type === "project") {
        if (current?.root !== data.root) {
          found([])
          showMirror(false)
        }
        current = data
        setCustom(
          !!data.options.assetMirror &&
            !proxies.includes(data.options.assetMirror),
        )
      }
      if (type === "inventory") inventory(data)
      if (type === "extensions") go("extensions")
      if (type === "dashboard")
        go((tab) => (tab === "extensions" ? "project" : tab))
      if (type === "vcpkgCheck" && data.workspace === current?.root)
        set((prev) =>
          prev
            ? {
                ...prev,
                vcpkgCheck: data.check,
                versions: { ...prev.versions, vcpkg: data.check.version ?? "" },
              }
            : prev,
        )
      if (type === "project") {
        edit("")
        set(data)
        opts(data.options)
        setDoc(data.cmake ?? null)
        show(null)
      }
      if (type === "model" && data.root === current?.root) setDoc(data.model)
      if (type === "probe" && data.root === current?.root)
        set((prev) =>
          prev
            ? {
                ...prev,
                versions: { ...prev.versions, ...data.versions },
                standards: { ...prev.standards, ...data.standards },
              }
            : prev,
        )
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
      if (type === "preview") show(data)
      if (type === "results") found(data)
    }
    window.addEventListener("message", receive)
    host.postMessage({ type: "ready" })
    return () => window.removeEventListener("message", receive)
  }, [])
  const search = (be = backend, q = query, only = installed) => {
    edit("")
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
      <div className="row wrap actions">
        {tab === "extensions" ? (
          <button onClick={() => host.postMessage({ type: "dashboard" })}>
            {icon("arrow-left")} 返回开发面板
          </button>
        ) : (
          <>
            <button onClick={() => send("scan")} disabled={busy}>
              {icon("refresh")} 重新检测
            </button>
            {p && (
              <>
                <button disabled={busy} onClick={() => send("preview")}>
                  {icon("diff")} 变更预览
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
              </>
            )}
          </>
        )}
      </div>
    </header>
  )
  if (tab === "extensions")
    return (
      <main>
        {top}
        <Extensions items={items} />
      </main>
    )
  if (!p)
    return (
      <main>
        {top}
        <p>{error || "正在检测工程与工具链…"}</p>
      </main>
    )
  const cm = o.mode === "CMake",
    existing = cm && p.existing,
    locked = existing && !o.standardOverride && !(p.managed && o.preset)
  const bins = compilerBins(o)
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
  const environment = p.dependencies
  const triplet =
    o.targetEnv === "native" ? environment?.native : o.vcpkgTriplet.trim()
  const localPackages =
    environment?.installed.filter((pkg) => pkg.triplet === triplet) ?? []
  const versionsHere = new Map(
    localPackages.map((pkg) => [pkg.name, pkg.version]),
  )
  const installedHere =
    environment?.installedByTarget?.[triplet ?? ""] ?? localPackages
  const portStates = new Map(
    o.ports.map((name) => {
      const { required, unknown } = portRequirements(
        p,
        name,
        triplet ?? "",
        environment?.host ?? environment?.native ?? "",
      )
      const absent = (t: string) =>
        !installedHere.some((pkg) => pkg.name === name && pkg.triplet === t)
      return [
        name,
        {
          missing: required.some(absent),
          unresolved: unknown.some(absent),
          skip: !required.length && !unknown.length,
          hostOnly: ![...required, ...unknown].includes(triplet ?? ""),
        },
      ]
    }),
  )
  const missingPorts = o.ports.filter((name) => portStates.get(name)?.missing)
  const unresolvedPorts = o.ports.filter(
    (name) => portStates.get(name)?.unresolved,
  )
  const expiredTargets =
    cm && !p.existing && doc
      ? [
          ...new Set(
            [
              o.linkTarget,
              ...Object.values(o.linkChoices ?? {})
                .flat()
                .map((c) => c.target),
            ].filter(
              (name) => name && !doc.targets.some((t) => t.name === name),
            ),
          ),
        ]
      : []
  const check = p.vcpkgCheck?.root === o.vcpkg ? p.vcpkgCheck : undefined
  const lockedLinks = !!(p.existing && !p.managed)
  function portChange(name: string, remove: boolean) {
    if (!doc || (remove && lockedLinks && p?.options.ports.includes(name)))
      return
    const links = { ...o.links },
      linkChoices = { ...o.linkChoices }
    if (remove && !p?.options.ports.includes(name) && lockedLinks) {
      delete links[name]
    } else if (remove) {
      const text = links[name] || mappings[name] || ""
      try {
        const libs = mapping(text)?.libs ?? []
        if (linkedTargets(doc, libs).length)
          throw Error("请先解除 " + name + " 的工程链接")
        // Also reject removal if another library from the same namespace remains.
        const next = removeVcpkgDependency(
          doc,
          text,
          !!links[name] || !!p?.managed,
        )
        if (next.packages.some((x) => x.name === mapping(text)?.pkg))
          throw Error("工程仍声明了该依赖，请先检查 find_package")
        editDoc(next)
      } catch (e) {
        fail((e as Error).message)
        return
      }
      delete links[name]
    } else links[name] = ""
    delete linkChoices[name]
    update({
      useVcpkg: true,
      ports: remove
        ? o.ports.filter((n) => n !== name)
        : [...new Set([...o.ports, name])],
      links,
      linkChoices,
    })
    edit("")
    fail("")
  }
  function packageRow(
    name: string,
    provider: Manager,
    description = "",
    catalogVersion = "",
    searchResult = false,
    owner = "",
  ) {
    if (!doc) return null
    const system = provider === "pkg-config"
    const key = system ? "pkg:" + name : name
    const port = system ? portForModule(name) : name
    const other = system
      ? undefined
      : systemMatch(port, p?.availableModules ?? [])
    const inManifest = o.ports.includes(port)
    const known = Object.hasOwn(mappings, port) ? mappings[port] : ""
    const existingImport =
      system &&
      !inManifest &&
      linkedTargets(doc, known.split(/\s+/).slice(1)).length > 0
    const conflict = system
      ? inManifest || existingImport
      : !!systemMatch(port, o.system) ||
        doc.pkgConfig.some((e) =>
          e.modules.some((m) => !m.dynamic && portForModule(m.value) === port),
        )
    const hostOnly = system && o.targetEnv !== "native"
    const editorKey = (searchResult ? "search:" + owner + ":" : "env:") + key
    const declared = o.ports.includes(name)
    const entry = doc.pkgConfig.find((e) =>
      e.modules.some((m) => m.value === name),
    )
    const initial = system
      ? entry
        ? "PkgConfig PkgConfig::" + entry.prefix
        : ""
      : o.links[name] || (Object.hasOwn(mappings, name) ? mappings[name] : "")
    const libs = initial.trim().split(/\s+/).slice(1)
    const targets = linkedTargets(doc, libs)
    const linked = targets.length > 0
    const state = system ? undefined : portStates.get(name)
    const available = system
      ? searchResult ||
        !!p?.availableModules?.includes(name) ||
        (backend === "pkg-config" && results.some((x) => x.name === name))
      : state
        ? !state.missing && !state.skip && !state.unresolved
        : versionsHere.has(name)
    const status = system
      ? available
        ? "系统已安装"
        : "系统未检测到"
      : state?.skip
        ? "不适用当前平台"
        : state?.unresolved
          ? "平台条件待确认"
          : state?.missing
            ? "待安装"
            : state?.hostOnly
              ? "主机工具已安装"
              : versionsHere.has(name)
                ? "已安装 " + versionsHere.get(name)
                : declared
                  ? "待安装"
                  : "未安装"
    const save = (value: string, choices: LinkChoice[]) => {
      try {
        if (choices.length && (conflict || hostOnly))
          throw Error("请先解决来源或架构冲突")
        const next = system
          ? setModuleTargets(doc, name, choices)
          : setPackageTargets(doc, linked ? initial : "", value, choices)
        const linkChoices = { ...o.linkChoices, [key]: choices }
        if (system)
          update({
            system: choices.length
              ? [...new Set([...o.system, name])]
              : o.system.filter((x) => x !== name),
            linkChoices,
          })
        else if (choices.length || declared)
          update({
            useVcpkg: true,
            ports: [...new Set([...o.ports, name])],
            links: { ...o.links, [name]: choices.length ? value : initial },
            linkChoices,
          })
        editDoc(next)
        edit("")
      } catch (e) {
        fail((e as Error).message)
      }
    }
    return (
      <div key={key}>
        <div className="item wrap">
          <div className="grow">
            <b>{name}</b>{" "}
            <small>
              {catalogVersion} ·{" "}
              {system
                ? owner
                  ? "APT · " + owner + " / pkg-config"
                  : "pkg-config"
                : "vcpkg"}
            </small>
            {hostOnly ? (
              <small className="desc warn">
                主机模块不能直接用于交叉编译，请配置目标 sysroot。
              </small>
            ) : existingImport ? (
              <small className="desc warn">
                工程已使用 {known.split(" ")[0]} 的 CMake
                导入目标，请在工程结构中检查已有链接。
              </small>
            ) : conflict ? (
              <small className="desc warn">
                {system
                  ? "项目清单已有 vcpkg 包 " +
                    port +
                    "，请先移出清单再切换来源。"
                  : "项目已链接系统模块，请先解除系统链接。"}
              </small>
            ) : other && !declared && !available && o.targetEnv === "native" ? (
              <small className="desc warn">
                系统已有 {other}，继续安装会创建独立副本。{" "}
                <button
                  className="link"
                  onClick={() => search("pkg-config", other, false)}
                >
                  使用系统库
                </button>
              </small>
            ) : null}
            {description && <small className="desc">{description}</small>}
            <small className="desc">
              {linked
                ? [
                    ...new Set(targets.map((x) => x.target + " · " + x.scope)),
                  ].join("，")
                : "未链接"}
            </small>
          </div>
          <span className={available ? "good" : "muted"}>{status}</span>
          {!system && !declared && !conflict && (
            <button onClick={() => portChange(name, false)}>
              {versionsHere.has(name) ? "加入清单" : "仅安装"}
            </button>
          )}
          <button
            disabled={
              hostOnly || conflict || state?.hostOnly || !doc.targets.length
            }
            onClick={() => edit(editing === editorKey ? "" : editorKey)}
          >
            {lockedLinks
              ? "查看链接片段"
              : linked
                ? "管理链接"
                : system || versionsHere.has(name) || declared
                  ? "添加到项目"
                  : "安装并链接"}
          </button>
          {linked && !lockedLinks && (
            <button disabled={lockedLinks} onClick={() => save(initial, [])}>
              解除链接
            </button>
          )}
          {!system &&
            declared &&
            lockedLinks &&
            !p?.options.ports.includes(name) && (
              <button onClick={() => portChange(name, true)}>取消添加</button>
            )}
          {!system && declared && !lockedLinks && (
            <button
              disabled={lockedLinks || linked}
              title={
                linked ? "请先解除链接" : "从项目清单移除，间接依赖可能保留"
              }
              onClick={() => portChange(name, true)}
            >
              {versionsHere.has(name) ? "卸载" : "移出清单"}
            </button>
          )}
        </div>
        {editing === editorKey && (
          <LinkEditor
            name={name}
            provider={provider}
            manual={lockedLinks}
            model={doc}
            initial={initial}
            onSave={save}
            onCancel={() => edit("")}
          />
        )}
      </div>
    )
  }
  function aptRow(x: Package) {
    const modules = x.modules ?? []
    const locked =
      modules.some(
        (m) => o.system.includes(m) || p?.options.system.includes(m),
      ) ||
      aptPorts(x).some(
        (port) =>
          !o.ports.includes(port) &&
          doc &&
          linkedTargets(doc, (mappings[port] ?? "").split(" ").slice(1)).length,
      )
    const duplicate = aptPorts(x).find(
      (port) => o.ports.includes(port) || versionsHere.has(port),
    )
    return (
      <div key={x.name}>
        <div className="item wrap">
          <div className="grow">
            <b>{x.name}</b> <small>{x.version}</small>
            <small className="desc">{x.description}</small>
            {locked && (
              <small className="desc warn">
                项目正在使用此包，请先解除链接并应用。
              </small>
            )}
            {!x.installed && duplicate && (
              <small className="desc warn">
                项目已有 vcpkg 依赖 {duplicate}，建议复用。
              </small>
            )}
            {cm && x.installed && !modules.length && (
              <small className="desc">
                没有可识别的 .pc 模块，请检查开发包或使用库提供的 CMake 配置。
              </small>
            )}
          </div>
          <button
            disabled={locked || (!x.installed && !!duplicate)}
            onClick={() =>
              send("apt", {
                name: x.name,
                action: x.installed ? "remove" : "install",
              })
            }
          >
            {x.installed ? "移除" : "安装"}
          </button>
        </div>
        {cm &&
          modules.map((m) => packageRow(m, "pkg-config", "", "", true, x.name))}
      </div>
    )
  }
  const summary = [
    ...(bins[1] ? [bins[1]] : []),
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
        {tabs
          .filter(([id]) => id !== "cmake" || cm)
          .map(([id, ico, label]) => (
            <button
              className={id === tab ? "selected" : ""}
              key={label}
              onClick={() => {
                go(id)
                if (id === "packages" && !results.length) search()
              }}
            >
              {icon(ico)} {label}
            </button>
          ))}
      </nav>
      {busy && <div className="progress" />}
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <fieldset disabled={busy}>
        <div className="row project">
          {icon("folder-opened")}
          {rootSelect}
          <span className="path" title={p.root}>
            {p.root}
          </span>
          <span className="spacer" />
          <span className="muted">
            {busy ? "执行中…" : dirty ? "● 有未应用的更改" : ""}
          </span>
          <small>
            {p.source.length} 个源文件 · {p.entries.length} 个入口
          </small>
        </div>
        {!!expiredTargets.length && (
          <p className="warn">
            已忽略失效的链接目标 {expiredTargets.join("、")}
            ，请在包管理器中重新选择目标。
          </p>
        )}
        {tab === "cmake" &&
          cm &&
          (doc ? (
            <CmakeStructure
              project={p}
              doc={doc}
              editable={!!p.managed}
              onEdit={editDoc}
              onFormat={() => send("format")}
            />
          ) : (
            <p>正在生成 CMake 工程结构…</p>
          ))}
        {tab === "project" && (
          <>
            <div className="summary">
              {[...new Set(summary)].map((key) => (
                <button key={key} title={key} onClick={() => go("tools")}>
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
                  {o.mode !== "Make" &&
                    field("build", "构建类型", [
                      "Debug",
                      "Release",
                      "RelWithDebInfo",
                      "MinSizeRel",
                    ])}
                  {cm && field("directory", "构建目录")}
                </div>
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
                <h2>{icon("rocket")} 编译配置</h2>
                {o.mode === "Make" ? (
                  <p>编译器和编译选项由 Makefile 控制。</p>
                ) : (
                  <>
                    {cm && (
                      <div className="grid one">
                        {field(
                          "targetEnv",
                          "目标环境",
                          [
                            ["native", "本机编译"],
                            ["cross", "Linux / ELF 交叉编译"],
                            ["toolchain", "自定义 CMake Toolchain 文件"],
                          ],
                          "",
                          locked,
                        )}
                      </div>
                    )}
                    {cm && o.targetEnv === "cross" && (
                      <div className="grid">
                        {field(
                          "targetTriple",
                          "目标三元组",
                          undefined,
                          "aarch64-linux-gnu",
                          locked,
                        )}
                        {field(
                          "sysroot",
                          "Sysroot（可选）",
                          undefined,
                          "/opt/sysroot",
                          locked,
                        )}
                      </div>
                    )}
                    {cm && o.targetEnv === "toolchain" && (
                      <div className="grid one">
                        {field(
                          "toolchainFile",
                          "CMake Toolchain 文件",
                          undefined,
                          "cmake/toolchain.cmake",
                          locked,
                        )}
                      </div>
                    )}
                    {cm && o.targetEnv !== "native" && (
                      <p className="desc">
                        建议使用独立构建目录：
                        {suggestedBuildDirectory(o)}{" "}
                        {o.directory !== suggestedBuildDirectory(o) && (
                          <button
                            type="button"
                            className="link"
                            onClick={() =>
                              update({
                                directory: suggestedBuildDirectory(o),
                              })
                            }
                          >
                            使用建议目录
                          </button>
                        )}
                      </p>
                    )}
                    {!(cm && o.targetEnv === "toolchain") && (
                      <div className="grid one">
                        {field(
                          "compiler",
                          "编译器",
                          ["GCC", "Clang", ["Custom", "自定义"]],
                          "",
                          locked,
                        )}
                        {o.compiler === "Custom" && (
                          <>
                            {field("cc", "C 编译器", undefined, "gcc", locked)}
                            {field(
                              "cxx",
                              "C++ 编译器",
                              undefined,
                              "g++",
                              locked,
                            )}
                          </>
                        )}
                      </div>
                    )}
                    {cm &&
                      o.targetEnv === "cross" &&
                      o.compiler !== "Custom" && (
                        <p className="desc">
                          {o.targetTriple
                            ? "将使用 " + compilerBins(o).join(" / ")
                            : "请填写目标三元组，例如 aarch64-linux-gnu"}
                        </p>
                      )}
                    {!(cm && o.targetEnv === "toolchain") && (
                      <button type="button" onClick={() => send("probe")}>
                        {icon("search")} 检测工具链
                      </button>
                    )}
                    <div className="grid">
                      {field("c", "C 标准", versions(cVersions, 0), "", locked)}
                      {field(
                        "cpp",
                        "C++ 标准",
                        versions(cppVersions, 1),
                        "",
                        locked,
                      )}
                    </div>
                    {cm &&
                      o.targetEnv !== "native" &&
                      field(
                        "vcpkgTriplet",
                        "vcpkg 目标 triplet",
                        undefined,
                        "arm64-linux（使用 vcpkg 时必填）",
                        locked,
                      )}
                    {cm && o.targetEnv === "cross" && (
                      <p>
                        交叉编译产物不能在主机直接运行；验证会跳过本机 GDB
                        符号检查。
                      </p>
                    )}
                    {cm && o.targetEnv === "toolchain" && (
                      <p>
                        工具链文件负责选择编译器和 sysroot；本页只写入
                        CMakeToolchain 路径和语言标准。
                      </p>
                    )}
                    {existing &&
                      (p.managed && o.preset ? (
                        <p>受管 Preset 由插件维护，编译参数可直接修改。</p>
                      ) : (
                        <>
                          <p>
                            已有工程默认沿用项目设置；开启“指定编译器与语言标准”后，以下
                            配置才会写入受管 Preset。
                          </p>
                          {toggle(
                            "standardOverride",
                            "指定编译器与语言标准",
                            "已有工程默认沿用项目设置，目标级设置优先。",
                          )}
                        </>
                      ))}
                    <div className="compile-options">
                      <h3>编译选项</h3>
                      {!existing && (
                        <>
                          <div className="grid">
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
                            {field(
                              "defines",
                              "宏定义",
                              undefined,
                              "DEBUG,VERSION=2",
                            )}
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
                          </div>
                          <p>
                            列表项请用英文逗号分隔。更换工具链时请使用新的构建目录。
                          </p>
                        </>
                      )}
                      {existing && (
                        <p>编译选项仅用于新建工程；已有工程沿用项目设置。</p>
                      )}
                    </div>
                  </>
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
                {cm &&
                  p.hasPresets &&
                  !o.preset &&
                  (o.useVcpkg || o.ports.length > 0) && (
                    <p className="warn">
                      使用 .venv_cxx 请开启「生成受管 CMake
                      Presets」，核对工具链及构建目录。原有自定义预设将保留。
                    </p>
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
            <details>
              <summary>高级调试选项</summary>
              <div className="grid">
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
            <div className="row wrap end">
              <button onClick={() => send("verify")}>验证已应用配置</button>
              <button onClick={() => send("batch")}>
                {icon("files")} 批量配置子项目
              </button>
              <button disabled={!p.snap} onClick={() => send("undo")}>
                {icon("discard")} 回滚上次配置
              </button>
            </div>
          </>
        )}
        {tab === "packages" && (
          <>
            {cm && environment && (
              <section className="environment">
                <div className="row wrap">
                  <h2>{icon("archive")} 项目依赖环境</h2>
                  <code>.venv_cxx</code>
                  <span className="spacer" />
                  <button
                    aria-expanded={mirrorOpen}
                    onClick={() => showMirror(!mirrorOpen)}
                  >
                    {icon("globe")} 选择镜像源
                  </button>
                  {environment.exists && !environment.warning && (
                    <button onClick={() => send("openEnvironment")}>
                      {icon("folder-opened")} 打开目录
                    </button>
                  )}
                  <button
                    className="primary"
                    disabled={!!environment.warning || !triplet}
                    onClick={() =>
                      send("apply", { options: { ...o, useVcpkg: true } })
                    }
                  >
                    {icon("sync")}{" "}
                    {environment.platforms.includes(triplet ?? "")
                      ? "同步依赖"
                      : p.manifestSource
                        ? "恢复环境"
                        : "创建环境"}
                    并应用
                  </button>
                </div>
                <p>
                  C 和 C++ 共用 ·{" "}
                  {triplet || "请在工程配置填写 vcpkg 目标 triplet"} · 已安装{" "}
                  {localPackages.length} 个包（含间接依赖） · 清单{" "}
                  {o.ports.length} 项 · 缺少 {missingPorts.length} 项
                  {!!unresolvedPorts.length &&
                    " · 平台条件待确认 " + unresolvedPorts.join("、")}
                </p>
                <p>
                  vcpkg 下载 · {o.assetMirror || "默认源"}
                  {o.systemBinaries ? " · 使用系统工具" : ""}
                </p>
                {p.hasPresets && !o.preset && (
                  <p className="warn">
                    使用 .venv_cxx 需要切换到受管预设，原有自定义预设将保留。
                    <button onClick={() => go("project")}>前往工程配置</button>
                  </p>
                )}
                {mirrorOpen && (
                  <div className="link-editor">
                    <label className="field">
                      <span>下载源 · 当前工程</span>
                      <select
                        value={custom ? "custom" : o.assetMirror || ""}
                        onChange={(e) => {
                          const v = e.target.value
                          setCustom(v === "custom")
                          update({ assetMirror: v === "custom" ? "" : v })
                        }}
                      >
                        <option value="">默认源 · 沿用环境</option>
                        {proxies.map((url) => (
                          <option key={url} value={url}>
                            GitHub 加速 · {new URL(url).hostname}
                          </option>
                        ))}
                        <option value="custom">自定义 SHA512 资产缓存</option>
                      </select>
                    </label>
                    {custom &&
                      field(
                        "assetMirror",
                        "HTTPS 缓存根地址",
                        undefined,
                        "https://mirror.example.org/vcpkg/",
                      )}
                    <p>
                      应用后写入项目的 CMake 配置。GitHub
                      加速会把匹配的源码、补丁和发布文件地址发送给所选第三方，请仅用于公开依赖。下载由
                      vcpkg 校验，镜像未命中时回退原地址。
                    </p>
                    {toggle(
                      "systemBinaries",
                      "vcpkg 使用系统工具",
                      "跳过自动下载 CMake 等工具。需有适用版本的 CMake、Ninja、Git、curl、zip、unzip，部分库还需要 patchelf。",
                    )}
                  </div>
                )}
                {environment.platforms.length > 0 && (
                  <p>本地环境 · {environment.platforms.join(" · ")}</p>
                )}
                {check?.state !== "ready" && (
                  <p className="warn">
                    vcpkg · {check?.message ?? "路径已更改，待检测"}
                    <button className="link" onClick={() => go("tools")}>
                      查看工具链
                    </button>
                  </p>
                )}
                {environment.warning && (
                  <p className="warn">{environment.warning}</p>
                )}
                <p>
                  应用时根据 vcpkg.json
                  安装当前平台的依赖，同时保存面板更改。提交清单即可在其他机器恢复环境。
                </p>
                {o.ports.map((name) => packageRow(name, "vcpkg"))}
                {localPackages.some((pkg) => !o.ports.includes(pkg.name)) && (
                  <details>
                    <summary>其他已安装的包</summary>
                    <p>添加到项目时会同时加入直接依赖清单。</p>
                    {localPackages
                      .filter((pkg) => !o.ports.includes(pkg.name))
                      .map((pkg) => packageRow(pkg.name, "vcpkg"))}
                  </details>
                )}
                {!!o.system.length && (
                  <>
                    <h3>系统链接 · pkg-config</h3>
                    {o.system.map((name) => packageRow(name, "pkg-config"))}
                  </>
                )}
              </section>
            )}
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
                  {["自动", "vcpkg", "APT", "pkg-config"].map((b) => (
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
                {backend !== "自动" && backend !== "pkg-config" && (
                  <button
                    className={installed ? "primary" : ""}
                    onClick={() => search(backend, query, !installed)}
                  >
                    {backend === "vcpkg" ? "项目依赖" : "已安装"}
                  </button>
                )}
              </div>
              {backend === "自动" && (
                <p>
                  优先沿用当前架构的项目依赖，其次复用系统模块，再查找
                  vcpkg。需要安装系统开发包时请选择 APT。
                </p>
              )}
              {backend === "vcpkg" && (
                <p>
                  「仅安装」只加入清单。链接可单独设置目标和作用域，解除链接后保留依赖。更改在应用时生效。
                </p>
              )}
              {backend === "APT" && (
                <p>
                  安装开发包后再次点击「搜索」，即可通过包内的 pkg-config
                  模块链接。系统操作需确认，配置回滚不会卸载软件。
                </p>
              )}
              {backend === "pkg-config" && (
                <p>选择已安装的系统模块，添加至 CMake 链接目标。</p>
              )}
              {cm && lockedLinks && (
                <p className="warn">
                  未托管工程可选「仅安装」并应用配置。插件会追加 vcpkg
                  清单并同步环境，保留原 CMakeLists.txt。链接片段请手动合并。
                </p>
              )}
              {!busy && !results.length && (
                <p>没有匹配项，请检查关键词或工具链。</p>
              )}
              <div className="results">
                {results.map((x) =>
                  backend === "APT" ? (
                    aptRow(x)
                  ) : !cm ? (
                    <div className="item" key={x.name}>
                      <b>{x.name}</b>{" "}
                      <small>
                        {x.version} {x.description}
                      </small>
                    </div>
                  ) : (
                    packageRow(
                      x.name,
                      x.provider ??
                        (backend === "vcpkg" ? "vcpkg" : "pkg-config"),
                      x.description,
                      x.version,
                      true,
                      x.owner,
                    )
                  ),
                )}
              </div>
            </section>
            {!cm && <p>切换到 CMake 模式即可自动链接依赖。</p>}
          </>
        )}
        {tab === "tools" && (
          <section>
            <h2>Linux 工具链</h2>
            {field("vcpkg", "vcpkg 根目录")}
            <div className="item wrap">
              <span className={check?.state === "ready" ? "good" : "warn"}>
                {check?.message ?? "路径已更改，待检测"}
              </span>
              <div className="row wrap">
                <button onClick={() => send("checkVcpkg")}>
                  {check?.state === "timeout" ? "重试检测" : "检测 vcpkg"}
                </button>
                {check &&
                  ["missing", "bootstrap", "permission"].includes(
                    check.state,
                  ) && (
                    <button
                      className="primary"
                      onClick={() => send("tool", { name: "vcpkg" })}
                    >
                      {check.state === "bootstrap"
                        ? "继续安装"
                        : check.state === "permission"
                          ? "修复执行权限"
                          : "安装 vcpkg"}
                    </button>
                  )}
              </div>
            </div>
            {toggle(
              "systemBinaries",
              "vcpkg 使用系统工具",
              "下载 CMake 等工具失败时可开启。请先安装 zip、unzip、curl 和 Git。",
            )}
            {Object.keys(tools)
              .filter((k) => k !== "vcpkg")
              .map((k) => (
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
    </main>
  )
}
createRoot(document.getElementById("root")!).render(<App />)
