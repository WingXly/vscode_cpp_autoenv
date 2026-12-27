import { allowsDependencies } from "./model"
import { Modal, Picker } from "./controls"
import { scopeFor } from "./scope"
import {
  FileTree,
  NewTarget,
  TargetCard,
  useWorkspaceTree,
} from "./projectTree"
import { Breadcrumbs } from "./breadcrumbs"
import { resolveRoute, type Route, type Navigation } from "./navigation"
import { libraryLists, type Library, type PackageCatalog } from "./catalog"
import {
  editLinks,
  bindDependency,
  linkMessages,
  mappingFor,
  withoutPort,
  canRemovePort,
} from "./linking"
import { portRequirements } from "./platform"
import { modeStrategy } from "./build/modes"
import { workspaceName } from "./tree"
import { vcpkgTargetTriplet, usesMsvcAbi } from "./target/facts"
import { aptPorts, portForModule, systemMatch } from "./providers"
import { assetCaches, proxies } from "./mirror"
import { DependencyBody, LinkEditor, ModuleChoice } from "./dependencyDialog"
import { CmakeGraphView } from "./cmakeGraphView"
import React, { useEffect, useState } from "react"
import type { Inventory, Status } from "./installer"
import { createRoot } from "react-dom/client"
import {
  pack,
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
import { toolById, toolPageDefinitions } from "./tools"
import {
  isLinkEditSuccess,
  isTreeRequest,
  type HostEvent,
  type SendArg,
  type TreeRequest,
  type WebviewToHost,
} from "./messages"
import type { CmakeModel, CmakeScopedValue, CmakeTarget } from "./cmake"
import {
  linkedTargets,
  mapping,
  declaresPackage,
  removeVcpkgDependency,
} from "./deps"
import "@vscode/codicons/dist/codicon.css"
import "./web.css"
import "./projectTree.css"
import "./motion.css"
import { animate, configureMotion, flash, reveal, watchMotion } from "./motion"
declare function acquireVsCodeApi(): { postMessage(message: WebviewToHost): void }
const host = acquireVsCodeApi()
const treePost = (message: TreeRequest) => host.postMessage(message)
// Stable wrapper for CmakeGraphView so useWorkspaceTree's store is not
// recreated on every parent render.
const graphPost = (message: object) => {
  if (isTreeRequest(message)) treePost(message)
}
const icon = (name: string) => (
  <i aria-hidden className={"codicon codicon-" + name} />
)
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
  addLabel = "添加",
  editable,
  placeholder,
  onChange,
}: {
  items: CmakeScopedValue[]
  allowDuplicates?: boolean
  protectedCount?: number
  response?: LinkResponse
  onRaw?: (links: CmakeScopedValue[]) => void
  addLabel?: string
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
            {addLabel}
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
  showAll,
  project,
  doc,
  editable,
  onEdit,
  options,
  onLinks,
  instantLink,
  response,
}: {
  route: Route
  showAll: () => void
  options: Options
  instantLink: boolean
  onLinks: (target: string, links: CmakeScopedValue[], raw?: boolean) => void
  response?: LinkResponse
  project: Project
  doc: CmakeModel
  editable: boolean
  onEdit: (doc: CmakeModel) => void
}) {
  const linkEditable = editable
  const store = useWorkspaceTree(project.root, treePost)
  const [overlay, showOverlay] = useState<"global" | "create">()
  const newTarget = React.useRef<string>("")
  useEffect(() => {
    if (!newTarget.current) return
    const node = Array.from(
      document.querySelectorAll<HTMLElement>(".cmake-project .target"),
    ).find((el) => el.dataset.target === newTarget.current)
    if (node) {
      node.scrollIntoView({ block: "start" })
      newTarget.current = ""
    }
  }, [doc.targets, route])
  useEffect(() => showOverlay(undefined), [route.target, route.section])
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
          {editable ? "可编辑" : "只读"}
        </span>
        <span className="spacer" />
        <button onClick={() => showOverlay("global")}>
          {icon("type-hierarchy")}全局树状图
        </button>
      </div>
      {(bad.length > 0 || dynamicCount > 0) && (
        <p className="warn cmake-warning">
          {icon("warning")}{" "}
          {bad.length > 0 &&
            "未识别 " +
              bad.length +
              " 条命令或写法：" +
              [...new Set(bad.map((x) => x.command))].slice(0, 8).join("、") +
              (new Set(bad.map((x) => x.command)).size > 8 ? "…" : "")}
          {bad.length > 0 && dynamicCount > 0 && "；"}
          {dynamicCount > 0 &&
            "包含 " + dynamicCount + " 个变量/生成表达式条目" +
              "。"}
        </p>
      )}
      {overlay === "global" && (
        <Modal title="全局树状图" onDismiss={() => showOverlay(undefined)}>
          <FileTree
            store={store}
            build={options.directory}
            targets={doc.targets}
          />
        </Modal>
      )}
      {overlay === "create" && editable && (
        <NewTarget
          project={project}
          targets={doc.targets}
          close={() => showOverlay(undefined)}
          onCreate={(target) => {
            newTarget.current = target.name
            showOverlay(undefined)
            if (route.target) showAll()
            onEdit({ ...doc, targets: [...doc.targets, target] })
          }}
        />
      )}
      {!doc.targets.length && !editable && (
        <p>
          未识别到 add_executable / add_library 目标。
        </p>
      )}
      {doc.targets.map((target, index) =>
        !route.target || route.target === target.name ? (
          <TargetCard
            key={target.name + ":" + index}
            target={target}
            store={store}
            build={options.directory}
            section={route.section}
            kind={targetTypes[target.type] ?? target.type}
            edit={editable ? (patch) => editTarget(index, patch) : undefined}
            paths={
              <>
                <div
                  className="prop-row"
                  hidden={!!route.section && route.section !== "sources"}
                >
                  <h3 className="prop-name">{icon("file-code")}源文件</h3>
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
                  <h3 className="prop-name">
                    {icon("folder-opened")}头文件目录
                  </h3>
                  <ScopedList
                    items={target.includes}
                    editable={editable}
                    placeholder="include，可逗号分隔"
                    onChange={(includes) => editTarget(index, { includes })}
                  />
                </div>
              </>
            }
          >
            <div
              className="prop-row"
              hidden={!!route.section && route.section !== "links"}
            >
              <h3 className="prop-name">{icon("link")}链接依赖</h3>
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
                  addLabel={instantLink ? "安装并链接" : "加入草稿"}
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
              (target.compileOptions.length > 0 ||
                target.defines.length > 0 ||
                target.linkOptions.length > 0) && (
                <div className="target-meta">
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
          </TargetCard>
        ) : null,
      )}
      {!route.section && (
        <button
          className="add-executable"
          disabled={!editable}
          title={editable ? "新增目标" : "请先应用并验证工程"}
          onClick={() => showOverlay("create")}
        >
          {icon("add")}新增目标
        </button>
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
function PackageRow({
  name,
  meta,
  summary,
  open,
  onToggle,
  children,
  description,
  action,
}: {
  name: string
  meta?: string
  summary: React.ReactNode
  open: boolean
  onToggle: () => void
  children: React.ReactNode
  description?: string
  action: string
}) {
  return (
    <div className="dependency">
      <button
        className="dependency-row"
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="dependency-label">
          <b className="dependency-name">{name}</b>
          {meta && <small>{meta}</small>}
          {description && (
            <small className="package-description">{description}</small>
          )}
        </span>
        <span className="dependency-state">{summary}</span>
        <span className="row-action">{action}</span>
      </button>
      {open && (
        <Modal title={name} onDismiss={onToggle}>
          <DependencyBody
            meta={meta}
            summary={summary}
            description={description}
          >
            {children}
          </DependencyBody>
        </Modal>
      )}
    </div>
  )
}

function LibraryList({
  libraries,
  editing,
  edit,
  details,
  missing,
  readOnly,
}: {
  libraries: Library[]
  readOnly: boolean
  editing: string
  edit: (key: string) => void
  details: (name: string, provider: Manager) => React.ReactNode
  missing: Set<string>
}) {
  const list = React.useRef<HTMLElement>(null)
  const previous = React.useRef<Map<string, HTMLElement> | null>(null)
  React.useLayoutEffect(() => {
    const section = list.current!
    const rows = section.querySelectorAll<HTMLElement>(":scope > .dependency")
    const next = new Map(libraries.map((lib, i) => [lib.name, rows[i]]))
    const last = previous.current
    previous.current = next
    if (!last || document.documentElement.dataset.motion === "off") return
    for (const [name, row] of next) {
      if (last.has(name)) continue
      flash(row, "rgba(56, 192, 120, .25)")
    }
    // Keep only a visual copy of a removed row. Its dialog and handlers
    // must disappear immediately, even when the list is updated again.
    for (const [name, row] of last) {
      if (next.has(name)) continue
      const copy = row.querySelector(".dependency-row")?.cloneNode(true) as HTMLElement | undefined
      if (!copy) continue
      copy.inert = true
      copy.setAttribute("aria-hidden", "true")
      const index = [...last.keys()].indexOf(name)
      const ghost = document.createElement("div")
      ghost.style.overflow = "hidden"
      ghost.append(copy)
      section.insertBefore(ghost, rows[index] ?? section.querySelector(":scope > .package-empty"))
      const exit = animate(ghost, [
        { height: ghost.offsetHeight + "px", opacity: 1 }, { height: "0px", opacity: 0 },
      ], 160, [{ opacity: 1 }, { opacity: 0 }])
      const remove = () => ghost.remove()
      if (exit) exit.finished.then(remove, remove)
      else remove()
    }
  }, [libraries])
  return (
    <section aria-label="项目依赖" className="libraries" ref={list}>
      <div className="card-title">
        <h2>{icon("checklist")}项目依赖</h2>
        <span className="count">{libraries.length}</span>
      </div>
      {libraries.map((pkg) => {
        const key = "project:" + pkg.name
        const kinds = [...new Set(pkg.sources.map((s) => s.kind))]
        const managers = kinds.filter(
          (k): k is Manager => k === "vcpkg" || k === "pkg-config",
        )
        return (
          <PackageRow
            key={key}
            name={pkg.name}
            meta={kinds.join(" / ")}
            action={!readOnly && managers.length ? "管理" : "详情"}
            description={
              pkg.targets.length ? pkg.targets.join("、") : "已声明，未链接目标"
            }
            open={editing === key}
            onToggle={() => edit(editing === key ? "" : key)}
            summary={
              missing.has(pkg.name) ? (
                <span className="needs-attention">
                  {readOnly ? "未检测到" : "待安装"}
                </span>
              ) : null
            }
          >
            <details className="dep-details">
              <summary>
                依赖来源 <small>{pkg.sources.length}</small>
              </summary>
              {pkg.sources.map(({ kind, detail }) => (
                <div key={kind + detail} className="source-name">
                  <b>{kind}</b>
                  <small>{detail}</small>
                </div>
              ))}
            </details>
            <ModuleChoice
              items={managers}
              label="管理来源"
              render={(kind) => details(pkg.name, kind as Manager)}
            />
            {!managers.length && (
              <p>
                此依赖由 CMakeLists.txt 声明。请在 CMake 工程结构中查看链接。
              </p>
            )}
          </PackageRow>
        )
      })}
      {!libraries.length && (
        <div className="package-empty">
          {readOnly
            ? "未识别到项目依赖"
            : "在上方搜索库名，选择要链接的工程目标。"}
        </div>
      )}
    </section>
  )
}

function App() {
  React.useLayoutEffect(watchMotion, [])
  const [feedback, setFeedback] = useState("")
  const beforeDiscard = React.useRef(new Map<Element, string>())
  function controls() {
    return new Map(Array.from(document.querySelectorAll(
      ".settings input, .settings [aria-checked], .settings .picker",
    ), el => [el, el instanceof HTMLInputElement ? el.value :
      el.getAttribute("aria-checked") ?? el.textContent ?? ""] as const))
  }
  React.useLayoutEffect(() => {
    if (feedback !== "applied" && feedback !== "discarded") return
    if (feedback === "discarded") {
      for (const [el, value] of controls()) {
        if (beforeDiscard.current.has(el) && beforeDiscard.current.get(el) !== value) {
          flash(el)
        }
      }
      beforeDiscard.current.clear()
    }
    const timer = window.setTimeout(() => setFeedback(""), 1500)
    return () => clearTimeout(timer)
  }, [feedback])
  const [items, inventory] = useState<Inventory>({})
  const [scanned, set] = useState<Project>(),
    [o, opts] = useState(defaults),
    [page, setPage] = useState<Route>({ tab: "project" }),
    [busy, wait] = useState(true),
    [error, startupError] = useState(""),
    [files, show] = useState<{ file: string; created: boolean }[] | null>(null)
  const [omitted, omit] = useState<string[]>([])
  const [previewCount, countPreview] = useState(0)
  const p = React.useMemo(
    () =>
      scanned?.managed && !modeStrategy(o.mode).cmake
        ? { ...scanned, managed: false }
        : scanned,
    [scanned, o.mode],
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
        ? libraryLists(p, o, modeStrategy(o.mode).cmake ? doc : null, catalog)
        : undefined,
    [p, o, doc, catalog],
  )
  const declaredLibraries = React.useMemo(() => {
    if (!libraries || !modeStrategy(o.mode).cmake) return []
    // Keep manifest-only ports manageable even when no target links them.
    const rows = new Map(libraries.project.map((row) => [row.name, row]))
    for (const name of o.ports) {
      const row = rows.get(name) ?? { name, targets: [], sources: [] }
      if (!row.sources.some((s) => s.kind === "vcpkg"))
        rows.set(name, {
          ...row,
          sources: [...row.sources, { kind: "vcpkg", detail: "仅在清单中" }],
        })
    }
    return [...rows.values()]
  }, [libraries, o.ports, o.mode])
  const dependencyCount = declaredLibraries.length
  const nav = React.useMemo<Navigation>(
    () => {
      const graph = p?.cmakeGraph
      const multi = !!graph && graph.files.length > 0 && (!p?.formatted || graph.files.length > 1)
      const entryMap = new Map<
        string,
        { path: string; role: "build" | "test" | "both" }
      >()
      if (multi && graph!.selected.build)
        entryMap.set(graph!.selected.build, {
          path: graph!.selected.build,
          role: "build",
        })
      if (multi && graph!.selected.test) {
        const previous = entryMap.get(graph!.selected.test)
        entryMap.set(graph!.selected.test, {
          path: graph!.selected.test,
          role: previous ? "both" : "test",
        })
      }
      const entries = multi ? [...entryMap.values()] : undefined
      return {
        root: p?.root ?? "",
        mode: o.mode,
        targets:
          !modeStrategy(o.mode).cmake
            ? []
            : (doc?.targets ?? []).map((t) => ({
                name: t.name,
                sources: t.sources.length,
                includes: t.includes.length,
                links: t.links.length,
              })),
        entries,
        files: multi ? graph!.files.map((f) => f.path) : undefined,
        dependencies: dependencyCount,
        editable: !!p?.managed,
        linkEditable: !!p?.managed,
      }
    },
    [p, o.mode, doc, dependencyCount],
  )
  const route = React.useMemo(() => resolveRoute(page, nav), [page, nav])
  const { tab } = route
  React.useLayoutEffect(() => {
    const body = document.querySelector("main > fieldset:not([hidden])")
    if (!body) return
    const animation = reveal(body)
    return () => animation?.cancel()
  }, [tab, route.file, route.target, route.section, !!files])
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
    } else if (page.tab === "packages") {
      document.querySelector<HTMLInputElement>(".package-search input")?.focus()
    }
  }, [page])
  const send = (...args: SendArg) => {
    const [type, data] = args
    if (busy) return
    if (type === "discard") beforeDiscard.current = controls()
    setFeedback(type === "validate" || type === "discard" ? type : "")
    wait(true)
    startupError("")
    // `type` and `data` narrow together from the tuple union; for `scan` the
    // payload may be omitted (the old default `{}`), hence the optional chain.
    // TypeScript cannot relate this spread-built envelope back to the
    // discriminated union, so this is the single boundary assertion: call-site
    // payloads are typed by `SendData`, and `tests/messages.test.ts` pins the
    // wire union to them. It relies on the existing UI invariant that
    // `editLinks` / "安装并链接" only occur while a CMake draft (`doc`) is loaded.
    host.postMessage({
      type,
      options: o,
      keepDraft: type === "scan" && !!p && (!data?.root || data.root === p.root) &&
        (!!files || !!omitted.length || JSON.stringify(o) !== JSON.stringify(p.options) ||
         JSON.stringify(doc) !== JSON.stringify(p.cmake ?? null)),
      omitted,
      ...(doc ? { cmake: doc } : {}),
      ...data,
    } as WebviewToHost)
  }
  const scope = p ? scopeFor(p, o, doc) : "none"
  const pendingConfigure = modeStrategy(o.mode).cmake && !!p?.needsConfigure
  const dirty = scope !== "none" || pendingConfigure
  useEffect(() => {
    if (!p || p.existing || !modeStrategy(o.mode).cmake) return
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
    countPreview(0)
    const next = { ...o, ...part }
    if (p?.windows && next.compiler === "MSVC") {
      if (next.mode !== "CMake" || next.targetEnv !== "native") next.compiler = "GCC"
      else next.generator = "Ninja"
    }
    if (usesMsvcAbi(next)) {
      next.sanitize = ""
      if (next.warnings.startsWith("-")) next.warnings = next.warnings.includes("-Werror") ? "/W4,/WX" : "/W4"
    }
    if (usesMsvcAbi(o) && !usesMsvcAbi(next) && next.warnings.startsWith("/"))
      next.warnings = next.warnings.includes("/WX") ? "-Wall,-Wextra,-Werror" : "-Wall"
    if (p && part.mode && part.mode !== o.mode) {
      host.postMessage({ type: "selectMode", root: p.root, mode: part.mode })
      setEnvironmentOpen(false)
    }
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
    countPreview(0)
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
      !modeStrategy(o.mode).cmake ||
      o.targetEnv !== "native" ||
      !allowsDependencies(p)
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
    // `type` and `data` stay correlated when destructured from the HostEvent
    // union, so each branch below sees the payload belonging to its event.
    function receive({ data: { type, data } }: MessageEvent<HostEvent>) {
      if (type === "motion") configureMotion(data)
      if (type === "feedback" && data !== "copied") setFeedback(data)
      if (type === "busy" && !data) {
        setFeedback(prev => prev === "validate" || prev === "discard" ? "" : prev)
      }
      if ((type === "rescanned" || type === "entryChanged") && current && current.root === data.root) {
        if (type === "entryChanged") {
          const previous = current
          opts(draft => JSON.stringify(draft) === JSON.stringify(previous.options) ? data.options : draft)
          setDoc(draft => JSON.stringify(draft) === JSON.stringify(previous.cmake ?? null) ? data.cmake ?? null : draft)
          show(null)
          countPreview(0)
          omit([])
        }
        current = data
        set(data)
        setCatalog(undefined)
        refresh(n => n + 1)
        return
      }
      if(type==="localResult" && data.root===current?.root) {
        current=data
        set(data)
        setDoc(data.cmake??null)
        show(null)
        countPreview(0)
        omit([])
      }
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
        setEnvironmentOpen(false)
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
        omit([])
        set(data)
        countPreview(0)
        opts(data.options)
        setDoc(data.cmake ?? null)
        show(null)
      }
      if (type === "project" || type === "failed") {
        refresh((n) => n + 1)
        respond(undefined)
      }
      if (type === "linkInstalled" && data.root === current?.root)
        respond({ target: data.target })
      if (type === "linkEdit" && data.root === current?.root) {
        respond({ target: data.target, error: data.error })
        if (isLinkEditSuccess(data)) {
          countPreview(0)
          opts(data.options)
          setDoc(data.model)
          show(null)
          edit("")
        }
      }
      if (type === "model" && data.root === current?.root) setDoc(data.model)
      if (type === "graphState" && data.root === current?.root)
        set((prev) =>
          prev && prev.cmakeGraph
            ? { ...prev, cmakeGraph: data.graph }
            : prev,
        )
      if (type === "graphState" && data.root === current?.root)
        current = { ...current!, cmakeGraph: data.graph }
      if (type === "probe" && data.root === current?.root)
        set((prev) =>
          prev
            ? {
                ...prev,
                dependencies: prev.dependencies && data.compilerTriplets
                  ? { ...prev.dependencies, compilerTriplets: {
                      ...prev.dependencies.compilerTriplets, ...data.compilerTriplets,
                    } }
                  : prev.dependencies,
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
        countPreview(data.length)
        omit(prev => prev.filter(file => data.some((c: {file: string}) => c.file === file)))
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
    return (
      <label className="field">
        <span>{title}</span>
        {items ? (
          <Picker
            label={title}
            value={value}
            disabled={disable}
            items={items}
            onChange={(v) => update({ [k]: v })}
          />
        ) : (
          <input
            disabled={disable}
            value={value}
            onChange={(e) => update({ [k]: e.target.value })}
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
  const manual = modeStrategy(o.mode).plan === "manual"
  const cm = modeStrategy(o.mode).cmake,
    existing = cm && p.existing,
    locked =
      existing &&
      !o.standardOverride &&
      !(p.formatted || p.managed)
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
  const triplet = vcpkgTargetTriplet(o, environment)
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
  const lockedLinks = !cm || !allowsDependencies(p)
  const instantLink = !omitted.length && JSON.stringify(o) === JSON.stringify(p.options) &&
    JSON.stringify(doc) === JSON.stringify(p.cmake)
  const writableTargets = p.dependencyFiles?.filter(f=>p.cmakeGraph?.ownedFiles.includes(f.file))
    .flatMap(f=>f.targets)
  const removable = (name: string) => canRemovePort(p!, name)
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
    const globalVersion =
      !system &&
      catalog?.global.find(
        (pkg) => pkg.name === name && pkg.triplet === triplet,
      )?.version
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
                  : globalVersion
                    ? "全局已安装"
                    : "未安装"
    const resolveLink = (value: string, choices: LinkChoice[]) => {
      if (choices.length && (conflict || hostOnly))
        throw Error("请先解决来源或架构冲突")
      return bindDependency(
        p!,
        { model: doc, options: o },
        system,
        name,
        value,
        choices,
      )
    }
    const save = (value: string, choices: LinkChoice[]) => {
      try {
        const next = resolveLink(value, choices)
        if (
          instantLink &&
          choices.length &&
          scopeFor(p!, next.options, next.model) === "dependencies"
        ) {
          send("validate", { options: next.options, cmake: next.model })
          edit("")
          return
        }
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
          state?.missing || state?.unresolved || !available
            ? "needs-attention"
            : "installed"
        }
      >
        {status}
      </span>
    )
    const open = editing === editorKey
    const dismiss = () => edit("")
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
    const actionLabel = !instantLink
      ? "加入草稿"
      : linked
        ? "保存链接"
        : system || available || declared
          ? "添加到项目"
          : "安装并链接"
    const more: { label: string; run: () => void }[] = []
    if (!lockedLinks) {
      if (canInstall)
        more.push({
          label: pendingRemoval
            ? "撤销移除"
            : versionsHere.has(name)
              ? "加入清单"
              : "仅安装",
          run: () => portChange(name, false),
        })
      if (linked && !original)
        more.push({ label: "解除链接", run: () => save(initial, []) })
      if (canRemove && !linked)
        more.push({
          label: !p?.options.ports.includes(name) ? "取消添加" : "移出清单",
          run: () => portChange(name, true),
        })
    }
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
            readOnly={lockedLinks}
            name={name}
            provider={provider}
            key={editorKey}
            more={more}
            copy={(text) => host.postMessage({ type: "copySnippet", text })}
            resolve={(text, choices) => resolveLink(text, choices).model}
            model={
              !lockedLinks && writableTargets
                ? {
                    ...doc,
                    targets: doc.targets.filter(
                      (t) =>
                        writableTargets.includes(t.name) ||
                        targets.some((c) => c.target === t.name),
                    ),
                  }
                : doc
            }
            initial={initial}
            onSave={save}
            actionLabel={actionLabel}
            onCancel={dismiss}
          />
        )}
        {!doc.targets.length && <p>未检测到 CMake 目标。</p>}
        {!canLink && more.length > 0 && (
          <div className="dependency-actions">
            {more.map((item) => (
              <button key={item.label} onClick={item.run}>
                {item.label}
              </button>
            ))}
          </div>
        )}
      </>
    )
    if (!searchResult) return body
    return (
      <PackageRow
        action={linked ? "编辑链接" : canLink && !lockedLinks ? "添加" : "详情"}
        key={editorKey}
        name={name}
        open={open}
        onToggle={() => (open ? dismiss() : edit(editorKey))}
        meta={[provider, version, !system && triplet]
          .filter(Boolean)
          .join(" · ")}
        summary={pendingRemoval ? "待移除" : summary}
        description={description}
      >
        {body}
      </PackageRow>
    )
  }
  function aptRow(x: Package) {
    // Reconcile the current search after a terminal install finishes.
    const installed =
      !x.installed && catalog?.apt.find((pkg) => pkg.name === x.name)
    if (installed) x = { ...x, installed: true, version: installed.version }
    // The project scan can still have module ownership if the search timed out.
    if (x.installed && !x.modules?.length && catalog) {
      const modules = catalog.modules
        .filter((m) => m.owner === x.name)
        .map((m) => m.name)
      x = { ...x, modules }
    }
    function install(link: boolean) {
      edit("")
      send("apt", { action: "install", name: x.name, link })
    }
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
        {locked && !x.installed && (
          <p className="warn">请先解除链接并应用配置。</p>
        )}
        {!x.installed && duplicate && (
          <p className="warn">项目已有 vcpkg 依赖 {duplicate}。</p>
        )}
        {cm && x.installed && !modules.length && (
          <p>未找到 pkg-config 模块。</p>
        )}
        {cm && x.installed && (
          <ModuleChoice
            items={modules}
            label="pkg-config 模块"
            render={(m) =>
              packageRow(m, "pkg-config", { location: "detail", owner: x.name })
            }
          />
        )}
        <div className="dependency-actions">
          {cm &&
            !lockedLinks &&
            !x.installed &&
            !locked &&
            !duplicate &&
            o.targetEnv === "native" &&
            !!doc?.targets.length && (
              <button className="primary" onClick={() => install(true)}>
                安装并链接
              </button>
            )}
          {!x.installed && (
            <button
              disabled={!!locked || !!duplicate}
              onClick={() => install(false)}
            >
              安装系统包
            </button>
          )}
        </div>
      </>
    )
    return (
      <PackageRow
        action={x.installed ? "详情" : "安装"}
        key={rowKey}
        name={x.name}
        meta={["APT", x.version].filter(Boolean).join("  ")}
        description={x.description}
        summary={
          x.installed ? (
            <span className="installed">已安装</span>
          ) : (
            <span className="needs-attention">未安装</span>
          )
        }
        open={editing === rowKey}
        onToggle={() => edit(editing === rowKey ? "" : rowKey)}
      >
        {body}
      </PackageRow>
    )
  }
  const vsdbg = !!p.windows && usesMsvcAbi(o, p.dependencies)
  const summary = [
    bins[1],
    ...(o.clangd ? ["clangd"] : []),
    cm ? "cmake" : modeStrategy(o.mode).plan === "make" ? "make" : bins[0],
    ...(cm ? [o.generator === "Ninja" ? "ninja" : "make"] : []),
    ...(!vsdbg && (!cm || o.targetEnv === "native") ? ["gdb"] : []),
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
      <Picker
        label="工作区"
        value={p.root}
        items={p.folders}
        onChange={(root) => send("scan", { root })}
      />
    ) : (
      <strong title={p.root}>{workspaceName(p.root)}</strong>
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
            <strong>{workspaceName(p.root)}</strong>
            <span className="path" title={p.root}>
              {p.root}
            </span>
          </div>
          <section>
            <h2>配置变更 · {files.length - omitted.length}</h2>
            {!files.length && <p>没有需要写入的文件变更。</p>}
            {files.map(({ file, created }) => (
              <div className="item wrap" key={file}>
                <b>{file}</b>
                <span className={created && !omitted.includes(file) ? "good" : "muted"}>
                  {omitted.includes(file) ? "已放弃" : created ? "新增" : "修改"}
                </span>
                <button onClick={() => send("diff", { file })}>查看差异</button>
                <button
                  type="button"
                  onClick={(e) => {
                    flash(e.currentTarget.parentElement!)
                    omit(prev => prev.includes(file)
                      ? prev.filter(name => name !== file)
                      : [...prev, file])
                  }}
                >
                  {omitted.includes(file) ? "恢复更改" : "放弃更改"}
                </button>
              </div>
            ))}
          </section>
        </fieldset>
      )}
      <fieldset disabled={busy} hidden={!!files}>
        {!!expiredTargets.length && (
          <p className="warn">
            已忽略失效的链接目标 {expiredTargets.join("、")}
            ，请在项目依赖中重新选择目标。
          </p>
        )}
        {tab === "cmake" &&
          cm &&
          (p.cmakeGraph && (p.cmakeGraph.files.length > 1 || (!p.formatted && p.cmakeGraph.files.length > 0) || !!route.file) ? (
            <CmakeGraphView
              key={p.root}
              post={graphPost}
              draft={doc}
              instantLink={instantLink}
              response={response}
              build={o.directory}
              project={p}
              route={route}
              busy={busy}
              onSelect={(role, file) =>
                send("selectEntry", { root: p.root, role, file })
              }
              onAuthorize={(file, authorized) =>
                host.postMessage({
                  type: "authorizeFile",
                  root: p.root,
                  file,
                  authorized,
                })
              }
              onOpen={(file) =>
                visit(file ? { tab: "cmake", file } : { tab: "cmake" })
              }
              onTest={()=>send("runTests")}
              onSource={file=>send("openScript",{file})}
              onLocalEdit={(file, edit) => {
                const target = doc?.targets.find(t=>t.name===edit.target)
                const original = p.linkBase?.targets.find(t=>t.name===edit.target)
                if (edit.op==="addLink" || (edit.op==="removeLink" && target &&
                    !original?.links.some(l=>l.value===edit.value))) {
                  if (!target || !p.dependencyFiles?.some(f=>f.file===file && f.targets.includes(edit.target)))
                    return fail("此目标无法安全添加依赖，请检查生成入口和文件权限")
                  if (edit.op==="addLink" && target.links.some(l=>l.value===edit.value))
                    return fail("此目标已链接 "+edit.value)
                  const links: CmakeScopedValue[] = edit.op==="addLink"
                    ? [...target.links,{value:edit.value,scope:"PRIVATE"}]
                    : target.links.filter(l=>l.value!==edit.value)
                  send("editLinks",{file,target:edit.target,links,install:instantLink && edit.op==="addLink"})
                } else if (doc && JSON.stringify(doc)!==JSON.stringify(p.cmake))
                  fail("请先应用或放弃依赖修改")
                else send("localEdit", { root:p.root,file,edit })
              }}
            />
          ) : doc ? (
            <CmakeStructure
              key={p.root}
              showAll={() => visit({ tab: "cmake" })}
              route={route}
              project={p}
              doc={doc}
              editable={!!p.managed}
              instantLink={instantLink}
              onEdit={editDoc}
              options={o}
              response={response}
              onLinks={(target, links, raw) =>
                send("editLinks", { target, links, raw, install: instantLink && !raw && links.length > (doc.targets.find(t=>t.name===target)?.links.length ?? 0) })
              }
            />
          ) : (
            <p>正在生成 CMake 工程结构…</p>
          ))}
        {tab === "project" && (
          <>
            <div className="context-line row">
              <span className="path" title={p.root}>
                {p.env}
              </span>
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
                  <span className="path">
                    {missingTools.length
                      ? "未检测到 " + missingTools.join("、")
                      : "工具链就绪"}
                  </span>
                </button>
              )}
            </div>
            <div className="settings">
              <section className="build-config" aria-label="构建配置">
                <div className="config-heading">
                  <h2>{icon("symbol-structure")} 构建配置</h2>
                </div>
                <div className="build-fields">
                  <div className="build-focus">
                    {field("mode", "构建方式", [
                      "CMake",
                      "Make",
                      ["Direct", "编译所有main()函数"],
                      ["Active", "编译正在编辑的单个文件"],
                      ["Manual", "不管理项目构建"],
                    ])}
                    {!manual && modeStrategy(o.mode).plan !== "make" && (
                      <>
                        <span aria-hidden="true">/</span>
                        {field("build", "构建类型", [
                          "Debug",
                          "Release",
                          "RelWithDebInfo",
                          "MinSizeRel",
                        ])}
                      </>
                    )}
                  </div>
                  <div className="build-options">
                    {cm &&
                      field("generator", "生成器", p.windows
                        ? (o.compiler === "MSVC" ? ["Ninja"] : ["Ninja", "MinGW Makefiles"])
                        : ["Ninja", "Unix Makefiles"]
                      )}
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
                  </div>
                  {field(
                    "name",
                    "工程名称",
                    undefined,
                    "app",
                    existing || manual,
                  )}
                  <div className="build-directory">
                    {cm || modeStrategy(o.mode).plan === "direct" ? (
                      field("directory", "构建目录")
                    ) : (
                      <label className="field">
                        <span>构建目录</span>
                        <input
                          disabled
                          value={
                            manual
                              ? "项目的配置不受本插件管控"
                              : modeStrategy(o.mode).plan === "make"
                                ? "由 Makefile 决定"
                                : "当前文件所在目录"
                          }
                        />
                      </label>
                    )}
                  </div>
                </div>
                {cm && p.cmakeGraph?.diagnostics.length && !p.cmakeGraph.files.length ? <p className="warn">{p.cmakeGraph.diagnostics.join("；")}</p>:null}

                {modeStrategy(o.mode).plan === "make" && (
                  <p>编译参数由 Makefile 控制，使用 Bear 执行完整构建。</p>
                )}
                {p.entries.length > 1 && cm && !existing && (
                  <p>将为每个 main() 生成独立目标。</p>
                )}
              </section>
              {!manual && modeStrategy(o.mode).plan !== "make" && (
                <section className="compile-config" aria-label="编译设置">
                  <div className="config-heading">
                    <h2>{icon("tools")} 编译设置</h2>
                    {existing && !(p.formatted || p.managed) && (
                      <div title="关闭时沿用工程设置，目标级设置优先">
                        {toggle("standardOverride", "指定编译器与标准")}
                      </div>
                    )}
                  </div>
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
                        ["GCC", "Clang", ...(p.windows && cm && o.targetEnv === "native" ? ["MSVC"] : []), ["Custom", "自定义"]],
                        "",
                        locked,
                      )}
                      {o.compiler === "Custom" && (
                        <>
                          {field("cc", "C 编译器", undefined, "gcc", locked)}
                          {field("cxx", "C++ 编译器", undefined, "g++", locked)}
                        </>
                      )}
                      <button type="button" onClick={() => send("probe")}>
                        {icon("search")} 检测编译器
                      </button>
                    </div>
                  )}
                  {o.compiler === "MSVC" && <p>请从 Visual Studio 开发者命令提示符启动 VS Code，使用 Ninja 构建。</p>}
                  {cm && o.targetEnv === "cross" && o.compiler !== "Custom" && (
                    <p className="desc">
                      {o.targetTriple
                        ? "将使用 " + compilerBins(o).join(" / ")
                        : "请填写目标三元组，例如 aarch64-linux-gnu"}
                    </p>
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
                      交叉编译产物不能在主机直接运行；默认跳过本机 GDB
                      符号检查，可在这里改由你决定是否尝试。
                    </p>
                  )}
                  {cm && o.targetEnv === "cross" && (
                    <div className="item wrap">
                      <label>
                        <input
                          type="checkbox"
                          checked={o.crossGdbSkip !== false}
                          onChange={(e) => update({ crossGdbSkip: e.target.checked })}
                        />{" "}
                        交叉编译时跳过本机 GDB 符号检查
                      </label>
                    </div>
                  )}
                  {cm && o.targetEnv === "toolchain" && (
                    <p>
                      工具链文件负责选择编译器和 sysroot；本页只写入
                      CMakeToolchain 路径和语言标准。
                    </p>
                  )}
                  {existing ? (
                    <p>
                      {(p.formatted || p.managed)
                        ? "编译参数将写入受管 Preset。"
                        : locked
                          ? "当前沿用工程设置。开启上方开关可指定编译器与语言标准。"
                          : "目标级编译设置优先。"}
                    </p>
                  ) : (
                    <details className="compile-options">
                      <summary>{icon("chevron-right")} 更多编译选项</summary>
                      <div className="grid">
                        {field("warnings", "编译警告", usesMsvcAbi(o) ? ["/W3", "/W4", "/W4,/WX", ["", "默认"]] : [
                          "-Wall",
                          "-Wall,-Wextra",
                          "-Wall,-Wextra,-Werror",
                          ["", "默认"],
                        ])}
                        {!usesMsvcAbi(o) && field("sanitize", "运行时检查", [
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
                        多个值用英文逗号分隔。更换工具链时请使用新的构建目录。
                      </p>
                    </details>
                  )}
                </section>
              )}
              <section className="language-config" aria-label="语言服务">
                <div className="config-heading">
                  <h2>{icon("symbol-method")} 语言服务</h2>
                  <button
                    className="link"
                    title="语言服务切换后如未生效，可重新加载窗口"
                    onClick={() => send("reload")}
                  >
                    {icon("refresh")} 重新加载窗口
                  </button>
                </div>
                {toggle(
                  "clangd",
                  "使用 clangd",
                  o.clangd ? "已禁用 IntelliSense" : "当前使用 IntelliSense",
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

                {toggle(
                  "extras",
                  "自动补全工程辅助文件",
                  ".clang-format .clang-tidy .clangd .gitignore",
                )}
              </section>
              {!manual && (
                <details className="debug-config">
                  <summary>
                    {icon("debug-alt")} 调试参数
                    <span>{o.args || "未设置"}</span>
                    {icon("chevron-right")}
                  </summary>
                  <div className="grid">
                    {modeStrategy(o.mode).plan !== "active" &&
                      !modeStrategy(o.mode).cmake &&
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
                  <p>多个参数用英文逗号分隔。</p>
                </details>
              )}
            </div>
          </>
        )}
        {tab === "packages" && (
          <div className="packages">
            <div className="package-bar">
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
                <Picker
                  label="依赖来源"
                  value={backend}
                  items={p.windows ? ["自动", "vcpkg", "pkg-config"] : ["自动", "vcpkg", "APT", "pkg-config"]}
                  onChange={(next) => {
                    source(next)
                    filter(false)
                    if (query.trim() || searchOpen) search(next, query, false)
                  }}
                />
                <input
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="搜索依赖"
                  placeholder="搜索并添加依赖，如 fmt、opencv"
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
              {cm && !lockedLinks && environment && (
                <button
                  className="env-toggle"
                  aria-label="环境设置"
                  title="环境设置 · 镜像源、同步与目录"
                  aria-expanded={environmentOpen}
                  onClick={() => {
                    setEnvironmentOpen(!environmentOpen)
                    edit("")
                  }}
                >
                  {icon("settings-gear")}
                  <span>环境设置</span>
                </button>
              )}
            </div>
            {searchOpen && (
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
                    backend === "APT" && !(cm && lockedLinks) ? (
                      aptRow(x)
                    ) : !cm || !doc || (lockedLinks && backend === "APT") ? (
                      <div className="item" key={x.name}>
                        <b>{x.name}</b>
                        <span>
                          {x.provider === "vcpkg" || backend === "vcpkg"
                            ? versionsHere.has(x.name)
                              ? "已安装"
                              : "当前环境未安装"
                            : "系统已安装"}
                        </span>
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
            {cm && !lockedLinks && environment && environmentOpen && (
              <Modal
                title="依赖环境设置"
                onDismiss={() => setEnvironmentOpen(false)}
              >
                <div className="env-options">
                  {environment.warning && (
                    <p className="warn">{environment.warning}</p>
                  )}
                  <p>关闭后保留更改，应用时写入工程。</p>
                  <details open>
                    <summary>项目环境</summary>
                    <div className="row wrap">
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
                  </details>
                  <details>
                    <summary>vcpkg 配置</summary>
                    {field("vcpkg", "vcpkg 根目录")}
                    {toggle("systemBinaries", "vcpkg 使用系统工具")}
                  </details>
                  <details>
                    <summary>下载与网络</summary>
                    <div className="grid">
                      <label className="field">
                        <span>选择镜像源</span>
                        <Picker
                          label="选择镜像源"
                          value={custom ? "custom" : o.assetMirror || ""}
                          items={[
                            ["", "默认源"],
                            ...assetCaches.map(([name, url]) => [url, name]),
                            ...proxies.map((url) => [
                              url,
                              "GitHub 加速 · " + new URL(url).hostname,
                            ]),
                            ["custom", "自定义 SHA512 资产缓存"],
                          ]}
                          onChange={(v) => {
                            setCustom(v === "custom")
                            update({ assetMirror: v === "custom" ? "" : v })
                          }}
                        />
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
                  </details>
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
              </Modal>
            )}
            {cm && lockedLinks ? (
              <p className="manual-note">{"请在 CMake 工程结构中选择生成入口，并允许编辑目标所在的文件。"}</p>
            ) : cm && environment ? (
              <>
                {environment.warning && (
                  <p className="warn">{environment.warning}</p>
                )}
                {!triplet && (
                  <p className="warn">
                    请指定目标 triplet。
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
              </>
            ) : null}
            {cm ? (
              <LibraryList
                readOnly={lockedLinks}
                libraries={declaredLibraries}
                editing={editing}
                edit={edit}
                missing={new Set(missingPorts)}
                details={(name, provider) =>
                  packageRow(name, provider, { location: "detail" })
                }
              />
            ) : (
              <p>当前构建方式支持搜索依赖。切换至 CMake 后可管理目标链接。</p>
            )}
          </div>
        )}
        {tab === "tools" && (
          <section>
            <h2>{p.windows ? "Windows" : "Linux"} 工具链</h2>
            {p.windows && <p>MinGW 请将 bin 目录加入 PATH。MSVC 请从开发者命令提示符启动 VS Code，并使用 Ninja。</p>}
            {needed
              .filter((k) => !toolById(k))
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
                  (!p.windows || check.state !== "permission") && ["missing", "bootstrap", "permission"].includes(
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
              p.windows ? "优先使用 PATH 中的构建工具。" : "下载 CMake 等工具失败时可开启。请先安装 zip、unzip、curl 和 Git。",
            )}
            {toolPageDefinitions.filter(tool => !p.windows || tool.id !== "bear").map((tool) => (
                <div className="item" key={tool.id}>
                  <b>{tool.id}</b>
                  {badge(p.versions[tool.id])}
                  {!p.versions[tool.id] && (!p.windows || p.windows.installable.includes(tool.id)) && (
                    <button onClick={() => send("tool", { name: tool.id })}>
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
          {busy ? "执行中…" : omitted.length ? `已放弃 ${omitted.length} 个文件的更改` :
            scope === "dependencies" ? "仅检查新增依赖" :
            pendingConfigure ? "工程待重新配置" :
            scope === "configure" ? "将重新配置 CMake" :
            dirty ? "● 有未应用的更改" : "无待应用的更改"}
          {cm && !lockedLinks &&
            !!missingPorts.length &&
            `　${missingPorts.length} 个依赖待安装`}
        </span>
        <span className="spacer" />
        <button
          disabled={busy || (!dirty && o.mode === p.options.mode && !omitted.length && !p.canDiscard)}
          title="放弃未应用的修改"
          onClick={() => send("discard")}
        >
          {icon(feedback === "discarded" ? "check" : busy && feedback === "discard" ? "loading" : "discard")} 放弃更改
        </button>
        {files ? (
          <button disabled={busy} onClick={() => show(null)}>
            {icon("arrow-left")} 返回
          </button>
        ) : (
          <button disabled={busy || !dirty} onClick={() => send("preview")}>
            {icon("diff")} 变更预览
          </button>
        )}
        <button
          disabled={busy || !dirty || (previewCount > 0 && omitted.length === previewCount)}
          className="primary"
          onClick={() => send("validate")}
        >
          {icon(feedback === "applied" ? "check" : busy && feedback === "validate" ? "loading" : "play")} {scope === "full" || pendingConfigure ? "应用并验证" : "应用更改"}
        </button>
      </footer>
    </main>
  )
}
createRoot(document.getElementById("root")!).render(<App />)
