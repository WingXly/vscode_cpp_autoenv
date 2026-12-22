import { Breadcrumbs } from "./breadcrumbs"
import {
  resolveRoute,
  type Route,
  type Navigation,
  type PackageList,
} from "./navigation"
import { libraryLists, type Library, type PackageCatalog } from "./catalog"
import {
  editLinks,
  bindDependency,
  linkMessages,
  mappingFor,
  withoutPort,
} from "./linking"
import { portRequirements } from "./platform"
import { aptPorts, portForModule, systemMatch } from "./providers"
import { assetCaches, proxies } from "./mirror"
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
  declaresPackage,
  removeVcpkgDependency,
} from "./deps"
import "@vscode/codicons/dist/codicon.css"
import "./web.css"
declare function acquireVsCodeApi(): { postMessage(m: any): void }
const host = acquireVsCodeApi()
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
        如果使用 SSH Remote，有些已安装的插件会显示为未安装，这不影响正常使用。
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
  protectedCount = 0,
  response,
  onRaw,
  editable,
  placeholder,
  onChange,
}: {
  items: CmakeScopedValue[]
  allowDuplicates?: boolean
  protectedCount?: number
  response?: LinkResponse
  onRaw?: (links: CmakeScopedValue[]) => void
  editable: boolean
  placeholder: string
  onChange: (items: CmakeScopedValue[]) => void
}) {
  const [text, setText] = useState("")
  const [attempt, remember] = useState("")
  useEffect(() => {
    if (response && !response.error) {
      setText("")
      remember("")
    }
  }, [response])
  const add = (raw = false) => {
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
    if (added.length) (raw && onRaw ? onRaw : onChange)([...items, ...added])
    if (onRaw) remember(text)
    else setText("")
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
              <span className="entry-value">{item.value}</span>
              {editable && index >= protectedCount && (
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
          <button type="button" onClick={() => add()}>
            添加
          </button>
        </div>
      )}
      {response?.error && text === attempt && (
        <div role="alert" className="link-notice warn">
          {response.error}
          {onRaw && text.trim() && (
            <button
              className="link"
              title="不解析包名，直接写入 target_link_libraries"
              onClick={() => add(true)}
            >
              按原名链接
            </button>
          )}
        </div>
      )}
    </div>
  )
}
type LinkResponse = { target: string; error?: string }
function CmakeStructure({
  route,
  project,
  doc,
  editable,
  onEdit,
  onFormat,
  options,
  onLinks,
  response,
}: {
  route: Route
  options: Options
  onLinks: (target: string, links: CmakeScopedValue[], raw?: boolean) => void
  response?: LinkResponse
  project: Project
  doc: CmakeModel
  editable: boolean
  onEdit: (doc: CmakeModel) => void
  onFormat: () => void
}) {
  const linkEditable = editable || !project.existing || !!project.linkBase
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
          {editable
            ? "受管 · 可直接修改"
            : project.linkBase
              ? "未托管 · 可管理依赖"
              : !project.existing
                ? "未托管 · 预览"
                : "未托管 · 只读"}
        </span>
        <span className="spacer" />
        {project.existing && !project.formatted && !editable && (
          <button type="button" onClick={onFormat}>
            {icon("file-code")} 生成格式化 CMakeLists
          </button>
        )}
      </div>
      {!editable && (
        <p>
          {project.existing &&
            !project.formatted &&
            "生成格式化 CMakeLists.txt，"}
          {!options.preset && "开启「将 CMake 纳入插件管控」，"}
          点击「应用并验证」，成功后即可托管。
        </p>
      )}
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
      {doc.targets.map((target, index) =>
        !route.target || route.target === target.name ? (
          <div className="target" key={target.name + ":" + index}>
            <div className="row wrap target-title">
              <b>{target.name}</b>
              <span className="tag">
                {targetTypes[target.type] ?? target.type}
              </span>
            </div>
            <div
              className="prop-row"
              hidden={!!route.section && route.section !== "sources"}
            >
              <span className="prop-name">源文件</span>
              <ScopedList
                items={target.sources}
                editable={editable}
                placeholder="src/example.cpp，可逗号分隔"
                onChange={(sources) => editTarget(index, { sources })}
              />
            </div>
            <div
              className="prop-row"
              hidden={!!route.section && route.section !== "includes"}
            >
              <span className="prop-name">头文件目录</span>
              <ScopedList
                items={target.includes}
                editable={editable}
                placeholder="include，可逗号分隔"
                onChange={(includes) => editTarget(index, { includes })}
              />
            </div>
            <div
              className="prop-row"
              hidden={!!route.section && route.section !== "links"}
            >
              <span className="prop-name">链接依赖</span>
              <div className="target-links">
                <ScopedList
                  items={target.links}
                  allowDuplicates
                  protectedCount={
                    project.linkBase?.targets.find(
                      (t) => t.name === target.name,
                    )?.links.length
                  }
                  response={
                    response?.target === target.name ? response : undefined
                  }
                  editable={linkEditable}
                  placeholder="库名或目标，如 fmt、fmt::fmt"
                  onChange={(links) => onLinks(target.name, links)}
                  onRaw={(links) => onLinks(target.name, links, true)}
                />
                {linkMessages(project, options, doc, target.links).map((s) => (
                  <div className="link-notice warn" key={s}>
                    {icon("warning")}
                    {s}
                  </div>
                ))}
              </div>
            </div>
            {!route.section &&
              (target.compileFeatures.length > 0 ||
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
        ) : null,
      )}
      {!route.target && doc.packages.length > 0 && (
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
      {!route.target && doc.pkgConfig.length > 0 && (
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
  actionLabel,
  model,
  initial,
  onSave,
  onCancel,
}: {
  name: string
  provider: Manager
  manual: boolean
  actionLabel: string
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
  const existingLinks = linkedTargets(model, rest)
  const [choices, choose] = useState<LinkChoice[]>(() =>
    !existingLinks.length && model.targets.length === 1
      ? [{ target: model.targets[0].name, scope: "PRIVATE" }]
      : existingLinks,
  )
  const unlink = !choices.length && existingLinks.length > 0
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
      <h3>{manual ? "链接片段" : "链接到目标"}</h3>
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
      {manual && <p>将片段手动合并到 CMakeLists.txt。</p>}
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
                      ? [
                          ...choices,
                          existingLinks.find((c) => c.target === t.name) ?? {
                            target: t.name,
                            scope: "PRIVATE",
                          },
                        ]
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
            disabled={!unlink && (!choices.length || invalid)}
            onClick={() =>
              onSave(
                provider === "vcpkg" ? pkg.trim() + " " + libs.trim() : initial,
                choices,
              )
            }
          >
            {unlink ? "解除全部链接" : actionLabel}
          </button>
        )}
      </div>
    </div>
  )
}

function PackageDisclosure({
  name,
  meta,
  summary,
  open,
  onToggle,
  children,
  description,
}: {
  name: string
  meta?: string
  summary: React.ReactNode
  open: boolean
  onToggle: () => void
  children: React.ReactNode
  description?: string
}) {
  const id = React.useId()
  useEffect(() => {
    if (open)
      document
        .getElementById(id)
        ?.parentElement?.scrollIntoView({ block: "nearest" })
  }, [id, open])
  return (
    <div className="dependency">
      <button
        className="dependency-row"
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
      >
        <span className="dependency-label">
          <span className="dependency-name">{name}</span>
          {meta && <small>{meta}</small>}
        </span>
        <span className="dependency-state">{summary}</span>
        {icon(open ? "chevron-down" : "chevron-right")}
      </button>
      <div id={id} hidden={!open} className="dependency-body">
        {open && (
          <>
            {description && <p>{description}</p>}
            {children}
          </>
        )}
      </div>
    </div>
  )
}

function LibraryList({
  list,
  lists,
  project,
  options,
  catalog,
  editing,
  edit,
  details,
  missing,
  removePort,
}: {
  project: Project
  options: Options
  list: PackageList
  lists: ReturnType<typeof libraryLists>
  catalog?: PackageCatalog
  editing: string
  edit: (key: string) => void
  details: (name: string, provider: Manager | "APT") => React.ReactNode
  missing: Set<string>
  removePort: (name: string) => (() => void) | undefined
}) {
  const [query, filter] = useState("")
  const [page, turn] = useState(0)
  const term = query.trim().toLowerCase()
  const rows = term
    ? lists.installed.filter(
        (row) =>
          row.name.toLowerCase().includes(term) ||
          row.sources.some((s) => s.detail.toLowerCase().includes(term)),
      )
    : lists.installed
  const size = 10
  const pages = Math.ceil(rows.length / size)
  const index = Math.min(page, Math.max(0, pages - 1))
  function row(pkg: Library, used: boolean) {
    const key = (used ? "project:" : "installed:") + pkg.name
    const open = editing === key
    const pending = used && missing.has(pkg.name)
    return (
      <PackageDisclosure
        key={key}
        name={pkg.name}
        open={open}
        summary={
          pending ? <span className="needs-attention">待安装</span> : null
        }
        onToggle={() => edit(open ? "" : key)}
      >
        {open && (
          <>
            {pkg.targets.length > 0 ? (
              <p className="target-link">
                {icon("link")}
                {pkg.targets.join("、")}
              </p>
            ) : (
              used && <p>已声明，未链接目标</p>
            )}
            {[...new Set(pkg.sources.map((s) => s.kind))].map((kind) => (
              <div className="package-source" key={kind}>
                <div className="source-name">
                  <b>{kind}</b>
                  <small>
                    {pkg.sources
                      .filter((s) => s.kind === kind)
                      .map((s) => s.detail)
                      .filter(Boolean)
                      .join(" / ")}
                  </small>
                </div>
                {(kind === "APT" ||
                  ((kind === "vcpkg" || kind === "pkg-config") &&
                    options.mode === "CMake")) &&
                  details(pkg.name, kind)}
              </div>
            ))}
          </>
        )}
      </PackageDisclosure>
    )
  }
  return (
    <div className="libraries">
      {list === "dependencies" && lists.manifestOnly.length > 0 && (
        <div className="package-panel manifest-only">
          {lists.manifestOnly.map((name) => {
            const remove = removePort(name)
            return (
              <div className="row wrap" key={name}>
                <b>{name}</b>
                <small>
                  仅在 vcpkg 清单中{missing.has(name) && " · 待安装"}
                </small>
                <span className="spacer" />
                {remove ? (
                  <button onClick={remove}>
                    {project.options.ports.includes(name)
                      ? "移出清单"
                      : "取消添加"}
                  </button>
                ) : (
                  <small>由原工程管理</small>
                )}
              </div>
            )
          })}
        </div>
      )}
      {list === "dependencies" && (
        <section aria-label="项目依赖">
          <div className="card-title">
            <h2>{icon("checklist")}项目依赖</h2>
            <span className="count">{lists.project.length}</span>
          </div>
          {lists.project.length ? (
            lists.project.map((pkg) => row(pkg, true))
          ) : (
            <div className="package-empty">
              尚未链接依赖。搜索库名并选择要链接的工程目标。
            </div>
          )}
        </section>
      )}
      {list === "installed" && (
        <section aria-label="已安装的包">
          <div className="card-title">
            <h2>{icon("package")}已安装的包</h2>
            <span className="count">
              {catalog ? lists.installed.length : "…"}
            </span>
            <label className="installed-filter">
              {icon("filter")}
              <input
                type="search"
                aria-label="筛选已安装的包"
                placeholder="筛选包名"
                value={query}
                onChange={(e) => {
                  filter(e.target.value)
                  turn(0)
                  if (editing.startsWith("installed:")) edit("")
                }}
              />
            </label>
          </div>
          {!!catalog?.unavailable.length && (
            <p className="catalog-note">
              {catalog.unavailable.join("、")} 未能读取
            </p>
          )}
          {rows
            .slice(index * size, (index + 1) * size)
            .map((pkg) => row(pkg, false))}
          {!rows.length && (
            <div className="package-empty">
              {!catalog
                ? "正在读取已安装的包…"
                : term
                  ? "没有匹配的包"
                  : "暂未检测到已安装的包"}
            </div>
          )}
          {pages > 1 && (
            <div className="package-pages">
              <button
                aria-label="上一页"
                disabled={!index}
                onClick={() => turn(index - 1)}
              >
                {icon("chevron-left")}
              </button>
              <small>
                {index + 1} / {pages}
              </small>
              <button
                aria-label="下一页"
                disabled={index + 1 >= pages}
                onClick={() => turn(index + 1)}
              >
                {icon("chevron-right")}
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  )
}

function App() {
  const [items, inventory] = useState<Inventory>({})
  const [scanned, set] = useState<Project>(),
    [o, opts] = useState(defaults),
    [page, setPage] = useState<Route>({ tab: "project" }),
    [busy, wait] = useState(true),
    [error, startupError] = useState(""),
    [files, show] = useState<{ file: string; created: boolean }[] | null>(null)
  const p = React.useMemo(
    () =>
      scanned?.managed && (!o.preset || o.mode !== "CMake")
        ? { ...scanned, managed: false }
        : scanned,
    [scanned, o.preset, o.mode],
  )
  const fail = (message: string) =>
    host.postMessage({ type: "notice", message })
  const [aptLinks, queueApt] = useState<
    { root: string; target: string; module: string; pkg: Package }[]
  >([])
  const [response, respond] = useState<LinkResponse>()
  const [catalog, setCatalog] = useState<PackageCatalog>()
  const [doc, setDoc] = useState<CmakeModel | null>(null)
  const libraries = React.useMemo(
    () =>
      p
        ? libraryLists(p, o, o.mode === "CMake" ? doc : null, catalog)
        : undefined,
    [p, o, doc, catalog],
  )
  const dependencyCount = libraries?.project.length
  const installedCount = catalog ? libraries?.installed.length : undefined
  const nav = React.useMemo<Navigation>(
    () => ({
      root: p?.root ?? "",
      mode: o.mode,
      targets:
        o.mode !== "CMake"
          ? []
          : (doc?.targets ?? []).map((t) => ({
              name: t.name,
              sources: t.sources.length,
              includes: t.includes.length,
              links: t.links.length,
            })),
      dependencies: dependencyCount,
      installed: installedCount,
      editable: !!p?.managed,
      linkEditable: !!p && (p.managed || !p.existing || !!p.linkBase),
    }),
    [p, o.mode, doc, dependencyCount, installedCount],
  )
  const route = React.useMemo(() => resolveRoute(page, nav), [page, nav])
  const { tab } = route
  const [revision, refresh] = useState(0)
  const request = React.useRef(0)
  useEffect(() => {
    if (tab !== "packages" || !p) return
    const id = ++request.current
    host.postMessage({
      type: "packageCatalog",
      root: p.root,
      vcpkg: o.vcpkg,
      request: id,
    })
  }, [tab, p?.root, o.vcpkg, revision])
  const [editing, edit] = useState("")
  const [searchOpen, showSearch] = useState(false)
  const [environmentOpen, setEnvironmentOpen] = useState(false)
  const [custom, setCustom] = useState(false) // HTTPS 资产缓存
  const [backend, source] = useState("自动"),
    [query, querySet] = useState(""),
    [installed, filter] = useState(false),
    [results, found] = useState<Package[]>([])
  const focusAdd = React.useRef(false)
  function visit(next: Route, add = false) {
    focusAdd.current = add
    show(null)
    setEnvironmentOpen(false)
    edit("")
    setPage(next)
  }
  useEffect(() => {
    if (!p) return
    if (page !== route) {
      setPage(route)
      return
    }
    host.postMessage({ type: "navigation", nav, route })
  }, [nav, page, route])
  React.useLayoutEffect(() => {
    if (files) return
    window.scrollTo(0, 0)
    if (focusAdd.current) {
      focusAdd.current = false
      document
        .querySelector<HTMLInputElement>(
          ".cmake-project .prop-row:not([hidden]) .add-row input",
        )
        ?.focus()
    } else if (page.list === "search") {
      document.querySelector<HTMLInputElement>(".package-search input")?.focus()
    }
  }, [page])
  const send = (type: string, data: any = {}) => {
    if (busy) return
    wait(true)
    startupError("")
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
  const returnScroll = React.useRef(0)
  React.useLayoutEffect(() => {
    if (files) window.scrollTo(0, 0)
    else if (returnScroll.current) {
      window.scrollTo(0, returnScroll.current)
      returnScroll.current = 0
    }
  }, [files])
  const update = (part: Partial<Options>) => {
    const next = { ...o, ...part }
    if (
      !p?.existing &&
      part.name !== undefined &&
      part.name !== o.name &&
      doc?.targets.length === 1 &&
      doc.targets[0].name === o.name
    ) {
      if (Object.hasOwn(o.extraLinks ?? {}, o.name)) {
        next.extraLinks = { ...o.extraLinks }
        delete next.extraLinks[o.name]
        next.extraLinks = {
          ...next.extraLinks,
          [part.name]: o.extraLinks[o.name],
        }
      }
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
  }
  useEffect(() => {
    if (busy || !aptLinks.length) return
    const [{ root, target, module, pkg }, ...rest] = aptLinks
    queueApt(rest)
    if (!p || root !== p.root) return
    const updated = {
      ...p,
      availableModules: [
        ...new Set([...(p.availableModules ?? []), ...(pkg.modules ?? [])]),
      ],
    }
    set(updated)
    if (backend === "APT")
      found((rows) => rows.map((x) => (x.name === pkg.name ? pkg : x)))
    const t = doc?.targets.find((t) => t.name === target)
    if (
      !doc ||
      !t ||
      o.mode !== "CMake" ||
      o.targetEnv !== "native" ||
      (p.existing && !p.managed && !p.linkBase)
    ) {
      fail(pkg.name + " 已安装，工程已变化，请重新选择链接目标")
      return
    }
    try {
      const next = editLinks(updated, o, doc, target, [
        ...t.links,
        { value: "PkgConfig::" + module, scope: "PRIVATE" },
      ])
      update(next.options)
      editDoc(next.model)
      edit("")
    } catch (e) {
      fail((e as Error).message)
    }
  }, [busy, aptLinks])
  useEffect(() => {
    let current: Project | undefined
    function receive({ data: { type, data } }: MessageEvent) {
      if (type === "project") {
        if (current?.root !== data.root) {
          if (current) visit({ tab: "project" })
          found([])
          setEnvironmentOpen(false)
          showSearch(false)
          querySet("")
          filter(false)
          source("自动")
        }
        setCatalog(undefined)
        current = data
        setCustom(
          !!data.options.assetMirror &&
            !proxies.includes(data.options.assetMirror) &&
            !assetCaches.some(([, url]) => url === data.options.assetMirror),
        )
      }
      if (type === "aptLinked" && data.root === current?.root)
        queueApt((q) => [...q, data])
      if (type === "refreshCatalog" && data === current?.root)
        refresh((n) => n + 1)
      if (
        type === "packageCatalog" &&
        data.root === current?.root &&
        request.current === data.request
      ) {
        setCatalog(data.catalog)
        if (!data.catalog.unavailable.includes("pkg-config"))
          set(
            (prev) =>
              prev && {
                ...prev,
                availableModules: data.catalog.modules.map(
                  (m: { name: string }) => m.name,
                ),
              },
          )
      }
      if (type === "inventory") inventory(data)
      if (type === "navigate") visit(data.route, data.add)
      if (type === "extensions" || type === "tools") visit({ tab: type })
      if (type === "dashboard") {
        show(null)
        setPage((prev) =>
          prev.tab === "extensions" || prev.tab === "tools"
            ? { tab: "project" }
            : prev,
        )
      }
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
      if (type === "project" || type === "failed") {
        refresh((n) => n + 1)
        respond(undefined)
      }
      if (type === "linkEdit" && data.root === current?.root) {
        respond({ target: data.target, error: data.error })
        if (!data.error) {
          opts(data.options)
          setDoc(data.model)
          show(null)
          edit("")
        }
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
      if (type === "error") {
        if (current) fail(data)
        else startupError(data)
      }
      if (type === "preview") {
        returnScroll.current = window.scrollY
        show(data)
      }
      if (type === "results") found(data)
    }
    window.addEventListener("message", receive)
    host.postMessage({ type: "ready" })
    return () => window.removeEventListener("message", receive)
  }, [])
  const search = (be = backend, q = query, only = installed) => {
    edit("")
    if (route.list !== "search") setPage({ tab: "packages", list: "search" })
    showSearch(true)
    setEnvironmentOpen(false)
    source(be)
    filter(only)
    querySet(q)
    found([])
    send("search", { backend: be, query: q, installed: only })
  }
  function closeSearch() {
    edit("")
    showSearch(false)
    found([])
    querySet("")
    filter(false)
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
        data-option={k}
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
  if (tab === "extensions")
    return (
      <main>
        <button
          className="link back"
          onClick={() => host.postMessage({ type: "dashboard" })}
        >
          {icon("arrow-left")} 返回开发面板
        </button>
        <Extensions items={items} />
      </main>
    )
  if (!p)
    return (
      <main>
        <p>{error || "正在检测工程与工具链…"}</p>
        {error && (
          <button disabled={busy} onClick={() => send("scan")}>
            重新检测
          </button>
        )}
      </main>
    )
  const manual = o.mode === "Manual"
  const cm = o.mode === "CMake",
    existing = cm && p.existing,
    locked =
      existing &&
      !o.standardOverride &&
      !((p.formatted || p.managed) && o.preset)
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
  const lockedLinks = !!(p.existing && !p.managed && !p.linkBase)
  const removable = (name: string) =>
    !p?.existing ||
    p.managed ||
    !p.options.ports.includes(name) ||
    p.addedPorts?.includes(name)
  function portChange(name: string, remove: boolean) {
    if (!doc || (remove && !removable(name))) return
    if (remove && !(lockedLinks && !p?.options.ports.includes(name))) {
      const text = mappingFor(p!, o, name)
      try {
        const libs = mapping(text)?.libs ?? []
        if (linkedTargets(doc, libs).length)
          throw Error("请先解除 " + name + " 的工程链接")
        // Also reject removal if another library from the same namespace remains.
        const next = removeVcpkgDependency(
          doc,
          text,
          !!o.links[name] || !!p?.managed,
          p?.linkBase?.packages ?? (lockedLinks ? doc.packages : []),
        )
        if (declaresPackage(next, mapping(text)))
          throw Error("工程仍声明了该依赖，请先检查 find_package")
        editDoc(next)
      } catch (e) {
        fail((e as Error).message)
        return
      }
    }
    const linkChoices = { ...o.linkChoices }
    delete linkChoices[name]
    update(
      remove
        ? withoutPort(p!, o, name)
        : {
            useVcpkg: true,
            ports: [...new Set([...o.ports, name])],
            links: { ...o.links, [name]: "" },
            linkChoices,
          },
    )
    edit("")
  }
  function packageRow(
    name: string,
    provider: Manager,
    {
      location = "search",
      description = "",
      version = "",
      cmakeHint = "",
      owner = "",
    }: {
      location?: "detail" | "search"
      description?: string
      version?: string
      cmakeHint?: string
      owner?: string
    } = {},
  ) {
    if (!doc) return null
    const searchResult = location === "search"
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
    const editorKey = location + ":" + owner + ":" + key
    const declared = o.ports.includes(name)
    const entry = doc.pkgConfig.find((e) =>
      e.modules.some((m) => m.value === name),
    )
    const initial = system
      ? entry
        ? "PkgConfig PkgConfig::" + entry.prefix
        : ""
      : mappingFor(p!, o, name) || cmakeHint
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
                ? "已安装"
                : declared
                  ? "待安装"
                  : "未安装"
    const save = (value: string, choices: LinkChoice[]) => {
      try {
        if (choices.length && (conflict || hostOnly))
          throw Error("请先解决来源或架构冲突")
        const next = bindDependency(
          p!,
          { model: doc, options: o },
          system,
          name,
          value,
          choices,
        )
        update(next.options)
        editDoc(next.model)
        respond(undefined)
        edit("")
      } catch (e) {
        fail((e as Error).message)
      }
    }
    const summary = (
      <span
        className={
          state?.missing || state?.unresolved || (system && !available)
            ? "needs-attention"
            : ""
        }
      >
        {status}
      </span>
    )
    const open = editing === editorKey
    const original = p?.linkBase && linkedTargets(p.linkBase, libs).length > 0
    const canLink =
      !original &&
      !hostOnly &&
      !conflict &&
      !state?.hostOnly &&
      doc.targets.length > 0
    const canRemove = !system && declared && removable(name)
    const canInstall = !system && !declared && !conflict
    const pendingRemoval =
      !system && !declared && p?.options.ports.includes(name)
    const actionLabel = linked
      ? "保存链接"
      : system || available || declared
        ? "添加到项目"
        : "安装并链接"
    const body = (
      <>
        {!searchResult && (!available || pendingRemoval) && (
          <p>
            {pendingRemoval
              ? "待移除"
              : !system && !declared
                ? "当前项目环境未安装"
                : summary}
          </p>
        )}
        {hostOnly ? (
          <p className="warn">交叉编译需要目标系统的模块。</p>
        ) : existingImport ? (
          <p className="warn">
            工程已使用 {known.split(" ")[0]} 的 CMake 导入目标。
          </p>
        ) : conflict ? (
          <p className="warn">
            {system
              ? "清单已有 " + port + "，请先移出清单。"
              : "请先解除系统模块的链接。"}
          </p>
        ) : other && !declared && !available && o.targetEnv === "native" ? (
          <p className="warn">
            已检测到 {other}。
            <button
              className="link"
              onClick={() => search("pkg-config", other, false)}
            >
              使用系统库
            </button>
          </p>
        ) : null}
        {original && <p>原有链接由手写 CMakeLists.txt 管理。</p>}
        {canLink && (
          <LinkEditor
            name={name}
            provider={provider}
            manual={lockedLinks}
            model={doc}
            initial={initial}
            onSave={save}
            actionLabel={actionLabel}
            onCancel={() => edit("")}
          />
        )}
        {!doc.targets.length && <p>未检测到 CMake 目标。</p>}
        {(canInstall || canRemove || (linked && !lockedLinks)) && (
          <div className="dependency-actions">
            {canInstall && (
              <button onClick={() => portChange(name, false)}>
                {pendingRemoval
                  ? "撤销移除"
                  : versionsHere.has(name)
                    ? "加入清单"
                    : "仅安装"}
              </button>
            )}
            {linked && !lockedLinks && !original && (
              <button onClick={() => save(initial, [])}>解除链接</button>
            )}
            {canRemove &&
              (!linked ||
                (lockedLinks && !p?.options.ports.includes(name))) && (
                <button
                  className="remove-package"
                  onClick={() => portChange(name, true)}
                >
                  {!p?.options.ports.includes(name)
                    ? "取消添加"
                    : versionsHere.has(name)
                      ? "卸载"
                      : "移出清单"}
                </button>
              )}
          </div>
        )}
      </>
    )
    if (!searchResult) return body
    return (
      <PackageDisclosure
        key={editorKey}
        name={name}
        open={open}
        onToggle={() => edit(open ? "" : editorKey)}
        meta={version}
        summary={pendingRemoval ? "待移除" : summary}
        description={description}
      >
        {body}
      </PackageDisclosure>
    )
  }
  function aptRow(x: Package, inline = false) {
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
    const rowKey = "apt:" + x.name
    const body = (
      <>
        {locked && <p className="warn">请先解除链接并应用配置。</p>}
        {!x.installed && duplicate && (
          <p className="warn">项目已有 vcpkg 依赖 {duplicate}。</p>
        )}
        {cm && x.installed && !modules.length && (
          <p>未找到 pkg-config 模块。</p>
        )}
        {cm &&
          modules.map((m) =>
            packageRow(m, "pkg-config", { location: "search", owner: x.name }),
          )}
        <div className="dependency-actions">
          {cm &&
            !lockedLinks &&
            !x.installed &&
            !locked &&
            !duplicate &&
            o.targetEnv === "native" &&
            !!doc?.targets.length && (
              <button
                className="primary"
                onClick={() =>
                  send("apt", { action: "install", name: x.name, link: true })
                }
              >
                安装并链接
              </button>
            )}
          <button
            className={x.installed ? "remove-package" : ""}
            disabled={!!locked || (!x.installed && !!duplicate)}
            onClick={() =>
              send("apt", {
                name: x.name,
                action: x.installed ? "remove" : "install",
              })
            }
          >
            {x.installed ? "移除系统包" : "安装系统包"}
          </button>
        </div>
      </>
    )
    if (inline) return body
    return (
      <PackageDisclosure
        key={rowKey}
        name={x.name}
        meta={x.version}
        description={x.description}
        summary={x.installed ? "已安装" : "未安装"}
        open={
          editing === rowKey || editing.startsWith("search:" + x.name + ":")
        }
        onToggle={() =>
          edit(
            editing === rowKey || editing.startsWith("search:" + x.name + ":")
              ? ""
              : rowKey,
          )
        }
      >
        {body}
      </PackageDisclosure>
    )
  }
  const summary = [
    ...(bins[1] ? [bins[1]] : []),
    o.clangd ? "clangd" : "gdb",
    cm ? "cmake" : o.mode === "Make" ? "make" : bins[0],
    cm && o.generator === "Ninja" ? "ninja" : "gdb",
  ]
  const needed = [...new Set(summary.filter(Boolean))]
  const missingTools = needed.filter((key) => !p.versions[key])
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
      <strong title={p.root}>{nameOf(p.root)}</strong>
    )
  return (
    <main aria-busy={busy}>
      <nav aria-label="工程导航">
        {icon("folder-opened")}
        {rootSelect}
        {files ? (
          <h2 className="preview-title">变更预览</h2>
        ) : (
          <Breadcrumbs nav={nav} route={route} visit={visit} />
        )}
        <span className="spacer" />
        {tab === "packages" && cm && triplet && (
          <small className="target-platform">
            {icon("circuit-board")} {triplet}
          </small>
        )}
        {!files && (
          <button
            aria-label="重新检测"
            title="重新检测"
            disabled={busy}
            onClick={() => send("scan")}
          >
            {icon("refresh")}
          </button>
        )}
      </nav>
      {busy && <div className="progress" />}
      {files && (
        <fieldset disabled={busy} className="preview">
          <div className="row project">
            {icon("folder-opened")}
            <strong>{nameOf(p.root)}</strong>
            <span className="path" title={p.root}>
              {p.root}
            </span>
          </div>
          <section>
            <h2>配置变更 · {files.length}</h2>
            {!files.length && <p>没有需要写入的文件变更。</p>}
            {files.map(({ file, created }) => (
              <div className="item" key={file}>
                <b>{file}</b>
                <span className={created ? "good" : "muted"}>
                  {created ? "新增" : "修改"}
                </span>
                <button onClick={() => send("diff", { file })}>查看差异</button>
              </div>
            ))}
          </section>
        </fieldset>
      )}
      <fieldset disabled={busy} hidden={!!files}>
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
              route={route}
              project={p}
              doc={doc}
              editable={!!p.managed}
              onEdit={editDoc}
              options={o}
              response={response}
              onLinks={(target, links, raw) =>
                send("editLinks", { target, links, raw })
              }
              onFormat={() => send("format")}
            />
          ) : (
            <p>正在生成 CMake 工程结构…</p>
          ))}
        {tab === "project" && (
          <>
            <div className="context-line row wrap">
              <span title={p.root}>{p.env}</span>
              <small>
                {p.source.length} 个源文件 / {p.entries.length} 个入口
              </small>
              <span className="spacer" />
              {!manual && (
                <button
                  className={missingTools.length ? "link warn" : "link good"}
                  title={needed
                    .map((key) => key + " " + (p.versions[key] || "未检测到"))
                    .join(" / ")}
                  onClick={() => visit({ tab: "tools" })}
                >
                  {icon(missingTools.length ? "warning" : "pass")}
                  {missingTools.length
                    ? "未检测到 " + missingTools.join("、")
                    : "工具链就绪"}
                </button>
              )}
            </div>
            {!manual && o.mode !== "Make" && (
              <div className="build-focus">
                {field("build", "构建类型", [
                  "Debug",
                  "Release",
                  "RelWithDebInfo",
                  "MinSizeRel",
                ])}
                {cm && field("directory", "构建目录")}
              </div>
            )}
            <div className="settings">
              <details
                className="build-config"
                open={manual || o.mode === "Make" || !p.existing}
              >
                <summary>
                  构建方式
                  <span>
                    {cm
                      ? "CMake / " + o.generator
                      : ((
                          {
                            Manual: "自行管理",
                            Direct: "直接编译",
                            Active: "当前文件",
                          } as Record<string, string>
                        )[o.mode] ?? o.mode)}
                  </span>
                  {icon("chevron-right")}
                </summary>
                <div className="grid">
                  {field("mode", "构建方式", [
                    "CMake",
                    "Make",
                    ["Direct", "直接编译"],
                    ["Active", "当前文件"],
                    ["Manual", "自行管理"],
                  ])}
                  {!manual &&
                    field("name", "工程名称", undefined, "app", existing)}
                  {!manual &&
                    !p.source.length &&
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
                </div>
                {cm &&
                  p.hasPresets &&
                  !o.preset &&
                  (o.useVcpkg || o.ports.length > 0) && (
                    <p className="warn">
                      使用 .venv_cxx 请开启「生成受管 CMake Presets」
                    </p>
                  )}
                {manual && <p>项目的配置不受本插件管控。</p>}
                {o.mode === "Make" && (
                  <p>编译参数由 Makefile 控制，使用 Bear 执行完整构建。</p>
                )}
                {p.entries.length > 1 && cm && !existing && (
                  <p>将为每个 main() 生成独立目标。</p>
                )}
                {cm &&
                  toggle(
                    "preset",
                    "将 CMake 纳入插件管控",
                    "启用后将自动按统一的格式生成 CMakeLists.txt ，能够自动管理依赖",
                  )}
              </details>
              {!manual && (
                <details
                  className="compile-config"
                  open={cm && o.targetEnv !== "native"}
                >
                  <summary>
                    编译设置
                    <span>
                      {o.mode === "Make"
                        ? "由 Makefile 控制"
                        : locked
                          ? "沿用工程设置"
                          : [
                              cm &&
                                (o.targetEnv === "cross"
                                  ? "交叉编译"
                                  : o.targetEnv === "toolchain"
                                    ? "自定义工具链"
                                    : "本机编译"),
                              (!cm || o.targetEnv !== "toolchain") &&
                                (o.compiler === "Custom"
                                  ? "自定义编译器"
                                  : o.compiler),
                              "C" + o.c + " / C++" + o.cpp,
                            ]
                              .filter(Boolean)
                              .join("　")}
                    </span>
                    {icon("chevron-right")}
                  </summary>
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
                        <div className="compiler-picker">
                          {field(
                            "compiler",
                            "编译器",
                            ["GCC", "Clang", ["Custom", "自定义"]],
                            "",
                            locked,
                          )}
                          {o.compiler === "Custom" && (
                            <>
                              {field(
                                "cc",
                                "C 编译器",
                                undefined,
                                "gcc",
                                locked,
                              )}
                              {field(
                                "cxx",
                                "C++ 编译器",
                                undefined,
                                "g++",
                                locked,
                              )}
                            </>
                          )}
                          <button type="button" onClick={() => send("probe")}>
                            {icon("search")} 检测编译器
                          </button>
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
                      <div className="grid">
                        {field(
                          "c",
                          "C 标准",
                          versions(cVersions, 0),
                          "",
                          locked,
                        )}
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
                        ((p.formatted || p.managed) && o.preset ? (
                          <p>编译参数将写入受管 Preset。</p>
                        ) : (
                          <>
                            {toggle(
                              "standardOverride",
                              "指定编译器与语言标准",
                              "默认沿用现有设置，目标级设置优先。",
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
                              用英文逗号分隔多个项目
                              更换工具链时请使用新的构建目录。
                            </p>
                          </>
                        )}
                        {existing && (
                          <p>编译选项仅用于新建工程；已有工程沿用项目设置。</p>
                        )}
                      </div>
                    </>
                  )}
                </details>
              )}
              <details>
                <summary>
                  语言服务
                  <span>
                    {[
                      o.clangd ? "clangd" : "IntelliSense",
                      o.clangd && o.tidy && "Clang-Tidy",
                      o.format && "Clang-Format",
                    ]
                      .filter(Boolean)
                      .join("　")}
                  </span>
                  {icon("chevron-right")}
                </summary>
                {toggle(
                  "clangd",
                  "LSP",
                  o.clangd
                    ? "启用 clangd · 禁用 IntelliSense"
                    : "启用 IntelliSense · 禁用 clangd",
                )}
                {o.clangd && toggle("tidy", "后台静态检查", "启用 Clang-Tidy")}
                {toggle("format", "保存时格式化", "启用 Clang-Format")}
                {o.format &&
                  field("style", "新建格式规范", [
                    "LLVM",
                    "Google",
                    "Microsoft",
                    "WebKit",
                    "Mozilla",
                    "GNU",
                  ])}

                <p>
                  语言服务切换后如未生效，可
                  <button className="link" onClick={() => send("reload")}>
                    重新加载窗口
                  </button>
                  。
                </p>
              </details>
              <details>
                <summary>
                  工程辅助文件<span>{o.extras ? "自动补全" : "手动管理"}</span>
                  {icon("chevron-right")}
                </summary>
                {toggle(
                  "extras",
                  "自动补全工程辅助文件",
                  ".clang-format .clang-tidy .clangd .gitignore",
                )}
              </details>
              {!manual && (
                <details>
                  <summary>
                    调试参数<span>{o.args || "未设置"}</span>
                    {icon("chevron-right")}
                  </summary>
                  <div className="grid">
                    {o.mode !== "Active" &&
                      o.mode !== "CMake" &&
                      field(
                        "program",
                        "调试程序路径",
                        undefined,
                        "自动识别，或指定项目内路径",
                      )}
                    {field(
                      "args",
                      "运行参数",
                      undefined,
                      "--verbose,input.txt",
                    )}
                  </div>
                  <p>
                    列表项请用英文逗号分隔。更换工具链时建议指定新的构建目录。
                  </p>
                </details>
              )}
            </div>
          </>
        )}
        {tab === "packages" && (
          <div className="packages">
            <div className="package-bar">
              {route.list !== "search" ? (
                <>
                  <button
                    onClick={() => visit({ tab: "packages", list: "search" })}
                  >
                    {icon("search")} 搜索依赖
                  </button>
                  <span className="spacer" />
                </>
              ) : (
                <form
                  className="package-search"
                  role="search"
                  onSubmit={(e) => {
                    e.preventDefault()
                    search()
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") closeSearch()
                  }}
                >
                  <select
                    aria-label="依赖来源"
                    value={backend}
                    onChange={(e) => search(e.target.value, query, false)}
                  >
                    {["自动", "vcpkg", "APT", "pkg-config"].map((b) => (
                      <option key={b}>{b}</option>
                    ))}
                  </select>
                  <input
                    spellCheck={false}
                    autoComplete="off"
                    aria-label="搜索依赖"
                    placeholder="搜索依赖，如 fmt"
                    value={query}
                    onChange={(e) => {
                      querySet(e.target.value)
                      if (searchOpen) {
                        showSearch(false)
                        edit("")
                        found([])
                      }
                    }}
                  />
                  {(query || searchOpen) && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      title="清空搜索"
                      onClick={closeSearch}
                    >
                      {icon("close")}
                    </button>
                  )}
                  <button type="submit" aria-label="搜索" title="搜索">
                    {icon("search")}
                  </button>
                </form>
              )}
              {cm && environment && (
                <button
                  className="env-toggle"
                  aria-label="环境设置"
                  title="环境设置 · 镜像源、同步与目录"
                  aria-expanded={environmentOpen}
                  onClick={() => {
                    setEnvironmentOpen(!environmentOpen)
                    showSearch(false)
                    edit("")
                  }}
                >
                  {icon("settings-gear")}
                  <span>环境设置</span>
                </button>
              )}
            </div>
            {route.list === "search" && !searchOpen && !environmentOpen && (
              <p>输入库名并按 Enter 搜索，可选择 vcpkg、APT 或 pkg-config。</p>
            )}
            {route.list === "search" && searchOpen && (
              <div className="package-panel">
                <div className="row wrap results-title">
                  <small role="status">
                    {results.length
                      ? "搜索结果 · " + results.length
                      : busy
                        ? "搜索中…"
                        : "没有匹配的依赖"}
                  </small>
                  <span className="spacer" />
                  {(backend === "vcpkg" || backend === "APT") && (
                    <label className="package-filter">
                      <input
                        type="checkbox"
                        checked={installed}
                        onChange={(e) =>
                          search(backend, query, e.target.checked)
                        }
                      />
                      {backend === "vcpkg" ? "仅项目依赖" : "仅已安装"}
                    </label>
                  )}
                </div>
                <div className="package-results">
                  {results.map((x) =>
                    backend === "APT" ? (
                      aptRow(x)
                    ) : !cm ? (
                      <div className="item" key={x.name}>
                        <b>{x.name}</b>
                        <small>
                          {x.version} {x.description}
                        </small>
                      </div>
                    ) : (
                      packageRow(
                        x.name,
                        x.provider ??
                          (backend === "vcpkg" ? "vcpkg" : "pkg-config"),
                        { ...x, location: "search" },
                      )
                    ),
                  )}
                </div>
              </div>
            )}
            {cm && environment && environmentOpen && (
              <div className="package-panel env-options">
                <div className="row wrap">
                  <h2>项目环境</h2>
                  <code>.venv_cxx</code>
                  <span className="spacer" />
                  {environment.exists && !environment.warning && (
                    <button
                      className="link"
                      onClick={() => send("openEnvironment")}
                    >
                      {icon("folder-opened")} 打开目录
                    </button>
                  )}
                </div>
                {environment.platforms.length > 1 && (
                  <small>{environment.platforms.join(" · ")}</small>
                )}
                <div className="grid">
                  <label className="field">
                    <span>选择镜像源</span>
                    <select
                      value={custom ? "custom" : o.assetMirror || ""}
                      onChange={(e) => {
                        const v = e.target.value
                        setCustom(v === "custom")
                        update({ assetMirror: v === "custom" ? "" : v })
                      }}
                    >
                      <option value="">默认源</option>
                      {assetCaches.map(([name, url]) => (
                        <option key={url} value={url}>
                          {name}
                        </option>
                      ))}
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
                </div>
                {proxies.includes(o.assetMirror) && (
                  <p>下载地址会发送给第三方加速服务，仅用于公开依赖。</p>
                )}
                {toggle("systemBinaries", "vcpkg 使用系统工具")}
                <div className="row wrap end">
                  <button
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
              </div>
            )}
            {cm && environment ? (
              <>
                {environment.warning && (
                  <p className="warn">{environment.warning}</p>
                )}
                {(!triplet ||
                  !!(
                    p.hasPresets &&
                    !o.preset &&
                    (environmentOpen || o.useVcpkg || o.ports.length)
                  )) && (
                  <p className="warn">
                    {!triplet
                      ? "请指定目标 triplet。"
                      : "使用 .venv_cxx 需开启受管预设。"}
                    <button
                      className="link"
                      onClick={() => visit({ tab: "project" })}
                    >
                      工程配置
                    </button>
                  </p>
                )}
                {check?.state !== "ready" &&
                  (environmentOpen ||
                    o.useVcpkg ||
                    o.ports.length > 0 ||
                    backend === "vcpkg") && (
                    <p className="warn">
                      vcpkg · {check?.message ?? "路径已更改，待检测"}
                    </p>
                  )}
                {lockedLinks && (
                  <p className="manual-note">
                    未托管工程 · 可安装依赖，链接片段需手动合并。
                  </p>
                )}
              </>
            ) : null}
            {libraries && route.list && (
              <LibraryList
                key={p.root}
                list={route.list}
                lists={libraries}
                project={p}
                options={o}
                catalog={catalog}
                editing={editing}
                edit={edit}
                missing={new Set(missingPorts)}
                removePort={(name) =>
                  removable(name) ? () => portChange(name, true) : undefined
                }
                details={(name, provider) =>
                  provider === "APT"
                    ? aptRow(
                        { name, version: "", description: "", installed: true },
                        true,
                      )
                    : packageRow(name, provider, { location: "detail" })
                }
              />
            )}
          </div>
        )}
        {tab === "tools" && (
          <section>
            <h2>Linux 工具链</h2>
            {needed
              .filter((k) => !(k in tools) && k !== "vcpkg")
              .map((k) => (
                <div className="item" key={k}>
                  <b>{k}</b>
                  {badge(p.versions[k])}
                </div>
              ))}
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
      </fieldset>
      <footer className="row wrap actions">
        <span role="status" className={dirty ? "pending" : "muted"}>
          {busy ? "执行中…" : dirty ? "● 有未应用的更改" : "无待应用的更改"}
          {cm &&
            !!missingPorts.length &&
            `　${missingPorts.length} 个依赖待安装`}
        </span>
        <span className="spacer" />
        {files ? (
          <button disabled={busy} onClick={() => show(null)}>
            {icon("arrow-left")} 返回
          </button>
        ) : (
          <button disabled={busy} onClick={() => send("preview")}>
            {icon("diff")} 变更预览
          </button>
        )}
        <button
          disabled={busy}
          className="primary"
          onClick={() => send("validate")}
        >
          {icon("play")} 应用并验证
        </button>
      </footer>
    </main>
  )
}
createRoot(document.getElementById("root")!).render(<App />)
