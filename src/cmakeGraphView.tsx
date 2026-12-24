import React from "react"
import { Modal } from "./controls"
import { FileTree, TargetCard, useWorkspaceTree } from "./projectTree"
import { previewTargets } from "./tree"
import type { Project } from "./model"
import type { Route } from "./navigation"
import type { LocalEdit } from "./cmakeLocalEdit"
import type { NodeRole } from "./cmakeGraph"

const roleText: Record<NodeRole, string> = {
  entry: "入口",
  on: "启用",
  off: "未启用",
  unknown: "待确定",
}

export function CmakeGraphView({
  project,
  post,
  build,
  route,
  busy,
  onSelect,
  onAuthorize,
  onOpen,
  onLocalEdit,
  onTest,
  onSource,
}: {
  project: Project
  post: (message: object) => void
  build: string
  route: Route
  busy: boolean
  onSelect: (role: "build" | "test", file: string | null) => void
  onAuthorize: (file: string, authorized: boolean) => void
  onOpen: (file: string) => void
  onTest: () => void
  onSource: (file: string) => void
  onLocalEdit: (file: string, edit: LocalEdit) => void
}) {
  const graph = project.cmakeGraph
  const files = graph?.files ?? []
  const file = route.file
  const store = useWorkspaceTree(project.root, post)
  const [global, showGlobal] = React.useState(false)
  React.useEffect(() => showGlobal(false), [file])
  const previews = React.useMemo(
    () =>
      files.map((f) =>
        previewTargets(
          f,
          files.length === 1 && f.path === "CMakeLists.txt"
            ? project.cmake?.targets
            : undefined,
        ),
      ),
    [files, project.cmake],
  )
  if (!graph) return null
  const single = files.length === 1
  const selectedFile = single ? files[0] : files.find((f) => f.path === file)
  const globalTree = (
    <>
      <button onClick={() => showGlobal(true)}>
        <span className="codicon codicon-type-hierarchy" /> 全局树状图
      </button>
      {global && (
        <Modal title="全局树状图" onDismiss={() => showGlobal(false)}>
          <FileTree store={store} build={build} targets={previews.flat()} />
        </Modal>
      )}
    </>
  )
  const nodes = new Map(graph.nodes.map((n) => [n.path, n]))
  const roleLabel = (path: string) => {
    const n = nodes.get(path)
    if (!n) return []
    return [
      n.configured ? "CMake 已确认" : "",
      n.build ? `生成:${roleText[n.build]}` : "",
      n.test ? `测试:${roleText[n.test]}` : "",
    ].filter(Boolean)
  }
  const entryButtons = (path: string) => {
    const isBuild = graph.selected.build === path
    const isTest = graph.selected.test === path
    return (
      <>
        <button
          disabled={busy}
          onClick={() => onSelect("build", isBuild ? null : path)}
        >
          {isBuild ? "取消用作生成" : "用作生成"}
        </button>
        <button
          disabled={busy}
          onClick={() => onSelect("test", isTest ? null : path)}
        >
          {isTest ? "取消用作测试" : "用作测试"}
        </button>
      </>
    )
  }
  if (selectedFile) {
    const targets = previews[files.indexOf(selectedFile)]
    const authorized = graph.ownedFiles.includes(selectedFile.path)
    const editable = authorized && !selectedFile.diagnostics.length
    const editableTargets = selectedFile.targets
      .filter(
        (t) =>
          !t.condition &&
          !["ALIAS", "IMPORTED"].includes(t.type) &&
          !t.name.includes("$") &&
          selectedFile.targets.filter((other) => other.name === t.name)
            .length === 1,
      )
      .map((t) => t.name)
    const remove = (
      target: string,
      value: string,
      op: "removeLink" | "removeSource" | "removeInclude",
    ) =>
      editable &&
      editableTargets.includes(target) &&
      !value.includes("$") && (
        <button
          className="link"
          disabled={busy}
          onClick={() => onLocalEdit(selectedFile.path, { target, value, op })}
        >
          移除 {value}
        </button>
      )
    return (
      <section className="cmake-graph cmake-project">
        <div className="config-heading">
          <h2>
            {!single && (
              <button className="link" onClick={() => onOpen("")}>
                ← CMakeLists 关系图 /
              </button>
            )}{" "}
            {selectedFile.path}
          </h2>
          {globalTree}
        </div>
        {single && graph.diagnostics.length > 0 && (
          <p className="warn">{graph.diagnostics.join("；")}</p>
        )}
        <div className="row wrap">
          {single && entryButtons(selectedFile.path)}
          {single && graph.selected.test && (
            <button disabled={busy} onClick={onTest}>
              运行测试
            </button>
          )}
          {selectedFile.hasProject ? (
            <span className="badge good">独立项目候选</span>
          ) : (
            <span className="badge warn">子目录片段：可能依赖父目录上下文</span>
          )}
          {roleLabel(selectedFile.path).map((label) => (
            <span className="badge" key={label}>
              {label}
            </span>
          ))}
          <button disabled={busy} onClick={() => onSource(selectedFile.path)}>
            打开源码
          </button>
          <button
            disabled={busy}
            onClick={() => onAuthorize(selectedFile.path, !authorized)}
          >
            {authorized ? "撤销编辑权限" : "允许编辑此文件"}
          </button>
          <span className="spacer" />
        </div>
        <p>
          {editable
            ? "修改前会打开差异预览。条件和动态声明请直接编辑源码。"
            : "只读浏览"}
          {["on", "entry", "unknown"].includes(
            nodes.get(selectedFile.path)?.build ?? "",
          ) &&
            ["on", "entry", "unknown"].includes(
              nodes.get(selectedFile.path)?.test ?? "",
            ) &&
            " · 生成与测试共享此文件"}
        </p>
        {selectedFile.diagnostics.length > 0 && (
          <p className="warn">{selectedFile.diagnostics.join("；")}</p>
        )}
        <h3>目标</h3>
        {!selectedFile.targets.length && (
          <p>此文件没有本地声明的可执行文件或库目标。</p>
        )}
        {selectedFile.targets.map((t, i) => (
          <TargetCard
            key={selectedFile.path + ":" + t.line + ":" + i}
            store={store}
            build={build}
            target={targets[i]}
            kind={t.type}
            paths={
              <>
                {(["sources", "includes"] as const).map(
                  (key) =>
                    t[key].length > 0 && (
                      <details open key={key} className="graph-values">
                        <summary>
                          {key === "sources" ? "源文件" : "头文件目录"} ·{" "}
                          {t[key].length}
                        </summary>
                        {t[key].map((value, j) => (
                          <div key={j} className="row wrap">
                            <code>{value}</code>
                            {!t.condition &&
                              remove(
                                t.name,
                                value,
                                key === "sources"
                                  ? "removeSource"
                                  : "removeInclude",
                              )}
                          </div>
                        ))}
                      </details>
                    ),
                )}
              </>
            }
          >
            {t.condition && <span className="path">{t.condition}</span>}
          </TargetCard>
        ))}
        {selectedFile.packages.map((pkg, i) => (
          <code key={i} className="block">
            find_package({pkg.name}) {pkg.condition}
          </code>
        ))}
        <h3>链接声明</h3>
        {!selectedFile.links.length && (
          <p>此文件没有本地 target_link_libraries 声明。</p>
        )}
        {selectedFile.links.map((link, i) => (
          <div className="item wrap" key={link.target + i}>
            <b>{link.target}</b>
            <span>{link.libs.join(" ")}</span>
            {link.condition && <span className="path">{link.condition}</span>}
            {!link.condition &&
              link.libs.map((lib, j) => (
                <React.Fragment key={j}>
                  {remove(link.target, lib, "removeLink")}
                </React.Fragment>
              ))}
          </div>
        ))}
        {editable && editableTargets.length > 0 && (
          <LocalEditForm
            key={selectedFile.path}
            busy={busy}
            file={selectedFile.path}
            targets={editableTargets}
            onEdit={onLocalEdit}
          />
        )}
        {selectedFile.conditions.length > 0 && (
          <>
            <h3>条件分支</h3>
            {selectedFile.conditions.map((c, i) => (
              <code className="block" key={i}>
                {c}
              </code>
            ))}
          </>
        )}
      </section>
    )
  }
  return (
    <section className="cmake-graph">
      <div className="config-heading">
        <h2>CMakeLists 关系图</h2>
        {globalTree}
        <span className="muted">{files.length} 个文件</span>
      </div>
      {graph.diagnostics.length > 0 && (
        <p className="warn">{graph.diagnostics.join("；")}</p>
      )}
      <DirectoryGraph graph={graph} open={onOpen} />
      <div className="item wrap">
        <b>生成入口</b>
        <span>{graph.selected.build ?? "未选择"}</span>
        <b>测试入口</b>
        <span>{graph.selected.test ?? "未选择"}</span>
        {graph.selected.test && (
          <button disabled={busy} onClick={onTest}>
            运行测试
          </button>
        )}
      </div>
      <h3>全部 CMakeLists</h3>
      {files.map((info) => {
        const roles = roleLabel(info.path)
        return (
          <div className="item wrap" key={info.path}>
            <button className="link" onClick={() => onOpen(info.path)}>
              <b>{info.path}</b>
            </button>
            {info.hasProject && (
              <span className="badge good">独立项目候选</span>
            )}
            {info.targets.length === 0 && (
              <span className="muted">无本地目标声明</span>
            )}
            {roles.map((r) => (
              <span className="badge" key={r}>
                {r}
              </span>
            ))}
            <span className="spacer" />
            {entryButtons(info.path)}
          </div>
        )
      })}
    </section>
  )
}

function LocalEditForm({
  busy,
  file,
  targets,
  onEdit,
}: {
  busy: boolean
  file: string
  targets: string[]
  onEdit: (file: string, edit: LocalEdit) => void
}) {
  const [target, setTarget] = React.useState(targets[0] ?? "")
  const [include, setInclude] = React.useState("")
  const [source, setSource] = React.useState("")
  const [link, setLink] = React.useState("")
  return (
    <div className="local-edit">
      <h3>局部修改</h3>
      <div className="item wrap">
        <label>
          目标{" "}
          <select value={target} onChange={(e) => setTarget(e.target.value)}>
            {targets.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="item wrap">
        <input
          placeholder="相对源文件，如 src/a.cpp"
          value={source}
          disabled={busy}
          onChange={(e) => setSource(e.target.value)}
        />
        <button
          disabled={busy || !source.trim() || !target}
          onClick={() => {
            onEdit(file, { op: "addSource", target, value: source.trim() })
            setSource("")
          }}
        >
          添加源文件
        </button>
      </div>
      <div className="item wrap">
        <input
          placeholder="头文件目录，如 include"
          value={include}
          onChange={(e) => setInclude(e.target.value)}
        />
        <button
          disabled={busy || !include.trim()}
          onClick={() =>
            onEdit(file, { op: "addInclude", target, value: include.trim() })
          }
        >
          添加头文件目录
        </button>
      </div>
      <div className="item wrap">
        <input
          placeholder="导入目标，如 fmt::fmt"
          value={link}
          disabled={busy}
          onChange={(e) => setLink(e.target.value)}
        />
        <button
          disabled={busy || !link.trim() || !target}
          onClick={() => {
            onEdit(file, { op: "addLink", target, value: link.trim() })
            setLink("")
          }}
        >
          添加链接
        </button>
      </div>
    </div>
  )
}

function DirectoryGraph({
  graph,
  open,
}: {
  graph: NonNullable<Project["cmakeGraph"]>
  open: (path: string) => void
}) {
  const [zoom, setZoom] = React.useState(1)
  const [filter, setFilter] = React.useState("")
  const paths = graph.nodes.filter((n) =>
    n.path.toLowerCase().includes(filter.toLowerCase()),
  )
  const depth = new Map<string, number>()
  const queue = [
    ...new Set(
      [graph.selected.build, graph.selected.test].filter(
        (x): x is string => !!x,
      ),
    ),
  ]
  const children = new Set(graph.edges.map((e) => e.to))
  for (const node of graph.nodes)
    if (!children.has(node.path) && !queue.includes(node.path))
      queue.push(node.path)
  for (const file of queue) depth.set(file, 0)
  for (const file of queue)
    for (const edge of graph.edges)
      if (edge.from === file && !depth.has(edge.to)) {
        depth.set(edge.to, depth.get(file)! + 1)
        queue.push(edge.to)
      }
  const rows: number[] = []
  const positions = new Map(
    paths.map((node) => {
      const col = depth.get(node.path) ?? 0
      const row = rows[col] ?? 0
      rows[col] = row + 1
      return [node.path, { x: 16 + col * 266, y: 16 + row * 100 }]
    }),
  )
  const width = Math.max(1, rows.length) * 266,
    height = Math.max(1, ...Array.from(rows, (x) => x ?? 0)) * 100 + 20
  return (
    <>
      <div className="row wrap">
        <input
          placeholder="筛选文件路径"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button onClick={() => setZoom(Math.max(0.5, zoom - 0.1))}>−</button>
        <button onClick={() => setZoom(1)}>{Math.round(100 * zoom)}%</button>
        <button onClick={() => setZoom(Math.min(2, zoom + 0.1))}>+</button>
      </div>
      <div className="directory-graph">
        <div style={{ width: width * zoom, height: height * zoom }}>
          <div
            style={{
              position: "relative",
              width,
              height,
              transform: "scale(" + zoom + ")",
              transformOrigin: "0 0",
            }}
          >
            <svg width={width} height={height} aria-label="目录引用">
              <defs>
                <marker
                  id="graphArrow"
                  markerWidth="6"
                  markerHeight="6"
                  refX="5"
                  refY="3"
                  orient="auto"
                >
                  <path d="M0,0 L6,3 L0,6Z" fill="currentColor" />
                </marker>
              </defs>
              {graph.edges.map((e, i) => {
                const a = positions.get(e.from),
                  b = positions.get(e.to)
                if (!a || !b) return null
                const x = a.x + 200,
                  y = a.y + (e.role === "test" ? 45 : 30),
                  end = b.y + (e.role === "test" ? 45 : 30)
                return (
                  <path
                    key={i}
                    d={[
                      "M",
                      x,
                      y,
                      "C",
                      x + 38,
                      y,
                      b.x - 38,
                      end,
                      b.x - 3,
                      end,
                    ].join(" ")}
                    stroke={
                      e.role === "test"
                        ? "var(--vscode-charts-green)"
                        : "var(--vscode-charts-blue)"
                    }
                    strokeWidth={2}
                    fill="none"
                    markerEnd="url(#graphArrow)"
                    strokeDasharray={
                      e.status === "off"
                        ? "3 6"
                        : e.status === "unknown"
                          ? "8 4"
                          : undefined
                    }
                    opacity={e.status === "off" ? 0.45 : 1}
                  >
                    <title>
                      {e.from}:{e.line} → {e.to} · {roleText[e.status]}{" "}
                      {e.condition}
                    </title>
                  </path>
                )
              })}
            </svg>
            {paths.map((n) => {
              const { x, y } = positions.get(n.path)!
              return (
                <button
                  key={n.path}
                  className="graph-node"
                  title={n.path}
                  onClick={() => open(n.path)}
                  style={{
                    left: x,
                    top: y,
                    borderColor:
                      n.build && n.test
                        ? "var(--vscode-charts-purple)"
                        : n.build
                          ? "var(--vscode-charts-blue)"
                          : n.test
                            ? "var(--vscode-charts-green)"
                            : undefined,
                  }}
                >
                  <b>
                    {n.path.replace(/\/?CMakeLists\.txt$/, "") ||
                      "CMakeLists.txt"}
                  </b>
                  <small>
                    {n.build && "生成 · " + roleText[n.build]}{" "}
                    {n.test && "测试 · " + roleText[n.test]}
                    {!n.test && !n.build && "未选择"}
                  </small>
                </button>
              )
            })}
          </div>
        </div>
      </div>
    </>
  )
}
