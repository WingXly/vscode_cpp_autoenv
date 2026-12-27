import React, { useState, useLayoutEffect, useRef, useMemo } from "react"
import { Modal, Picker } from "./controls"
import { animate, fullMotion } from "./motion"
import type {
  CmakeGraph,
  CmakeGraphNode,
  EntryRole,
  NodeRole,
} from "./cmakeGraph"
import { arrange, related, nodeWidth, nodeHeight } from "./graphLayout"
import "./graphOverview.css"

type Props = {
  graph: CmakeGraph
  root: string
  busy: boolean
  onSelect: (role: EntryRole, file: string | null) => void
  onOpen: (file: string) => void
  onTest: () => void
  tree: React.ReactNode
}
const status: Record<NodeRole, string> = {
  entry: "入口",
  on: "已启用",
  off: "未启用",
  unknown: "待确定",
}
const icon = (name: string) => (
  <i aria-hidden="true" className={"codicon codicon-" + name} />
)
const roles = ["build", "test"] as const
const labels = { build: "生成入口", test: "测试入口" }
function describe(n: CmakeGraphNode) {
  return [
    n.path,
    n.build && "生成 · " + status[n.build],
    n.test && "测试 · " + status[n.test],
    n.configured && "CMake 已确认",
  ]
    .filter(Boolean)
    .join("\n")
}

export function GraphOverview(props: Props) {
  const { graph, tree, onSelect, onTest, busy, onOpen } = props
  const entries = [...graph.files].sort(
    (a, b) =>
      Number(b.hasProject) - Number(a.hasProject) ||
      a.path.localeCompare(b.path),
  )
  const choices = [["", "未选择"], ...entries.map((f) => [f.path, f.path])]
  const nodes = new Map(graph.nodes.map((n) => [n.path, n]))
  return (
    <section className="cg-overview">
      <div className="cg-entries">
        {roles.map((role) => (
          <div key={role} className={"cg-entry cg-" + role}>
            <b>
              {icon(role === "build" ? "tools" : "beaker")}
              {labels[role]}
            </b>
            <Picker
              label={labels[role]}
              value={graph.selected[role] ?? ""}
              items={choices}
              disabled={busy}
              onChange={(path) => onSelect(role, path || null)}
            />
            {role === "test" && graph.selected.test && (
              <button disabled={busy} onClick={onTest}>
                {icon("play")}运行测试
              </button>
            )}
          </div>
        ))}
      </div>
      {graph.diagnostics.length > 0 && (
        <p className="warn">{graph.diagnostics.join("；")}</p>
      )}
      <div className="row cg-title">
        <h2>CMake 引用关系图</h2>
        <span className="spacer" />
        {tree}
      </div>
      <Diagram {...props} />
      <details className="cg-files">
        <summary>
          全部 CMakeLists.txt <small>{entries.length} 个文件</small>
        </summary>
        <table>
          <thead>
            <tr>
              <th>文件路径</th>
              <th>工程类型</th>
              <th>生成</th>
              <th>测试</th>
            </tr>
          </thead>
          <tbody>
            {graph.files.map((f) => {
              const n = nodes.get(f.path)
              return (
                <tr key={f.path}>
                  <td>
                    <button
                      className="link"
                      title={f.path}
                      onClick={() => onOpen(f.path)}
                    >
                      <bdi>{f.path}</bdi>
                    </button>
                  </td>
                  <td>
                    {f.hasProject
                      ? "独立候选"
                      : f.path === "CMakeLists.txt"
                        ? "根目录"
                        : "子目录"}
                    {n?.configured && (
                      <span title="CMake 已确认">{icon("verified")}</span>
                    )}
                  </td>
                  {roles.map((r) => {
                    const v = n?.[r]
                    return (
                      <td key={r} className={v === "entry" ? "cg-" + r : ""}>
                        {v ? status[v] : "—"}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </details>
    </section>
  )
}

type Camera = { x: number; y: number; z: number }
function zoomAt(c: Camera, x: number, y: number, z: number) {
  z = Math.min(3, Math.max(0.02, z))
  return { x: x - ((x - c.x) * z) / c.z, y: y - ((y - c.y) * z) / c.z, z }
}
function Diagram({ graph, root, onOpen, onSelect, busy }: Props) {
  const [full, expand] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  const [size, resize] = useState({ w: 0, h: 0 })
  const [all, setAll] = useState(false)
  const [query, search] = useState("")
  const [index, select] = useState(0)
  const [menu, context] = useState<{ path: string; x: number; y: number }>()
  const [camera, move] = useState<Camera>({ x: 0, y: 0, z: 1 })
  const [highlight, highlightNode] = useState("")
  const layer = useRef<HTMLDivElement>(null)
  const fitFrom = useRef("")
  const flight = useRef<Animation | undefined>(undefined)
  function interrupt() {
    flight.current?.cancel()
    fitFrom.current = ""
  }
  useLayoutEffect(() => {
    const el = layer.current
    const from = fitFrom.current
    interrupt()
    if (el && from) {
      flight.current = animate(el, [{ transform: from }, { transform: el.style.transform }], 230)
    }
    return () => flight.current?.cancel()
  }, [camera])
  useLayoutEffect(() => highlightNode(""), [graph, all, full])
  const drag = useRef<{ x: number; y: number; camera: Camera } | null>(null)
  const hasEntry = graph.nodes.some(related)
  const term = query.trim().toLowerCase()
  const hits = useMemo(
    () =>
      term
        ? graph.nodes.filter((n) => n.path.toLowerCase().includes(term))
        : [],
    [term, graph],
  )
  const hit = hits.length ? hits[index % hits.length] : undefined
  const showAll = all || !hasEntry || !!(hit && !related(hit))
  const vertical = size.w < 570
  const scene = useMemo(
    () => arrange(graph, showAll, vertical),
    [graph, showAll, vertical],
  )
  function center(z: number, x = scene.width / 2, y = scene.height / 2) {
    move({ x: size.w / 2 - x * z, y: size.h / 2 - y * z, z })
  }
  function fit() {
    center(
      Math.min(
        1.25,
        (size.w - 44) / Math.max(scene.width, 1),
        (size.h - 44) / Math.max(scene.height, 1),
      ),
    )
  }
  useLayoutEffect(() => {
    const el = viewport.current!
    const observer = new ResizeObserver(() =>
      resize({ w: el.clientWidth, h: el.clientHeight }),
    )
    observer.observe(el)
    function wheel(e: WheelEvent) {
      e.preventDefault()
      interrupt()
      const box = el.getBoundingClientRect()
      move((c) =>
        zoomAt(
          c,
          e.clientX - box.left,
          e.clientY - box.top,
          c.z * Math.exp(-Math.sign(e.deltaY) * 0.12),
        ),
      )
    }
    el.addEventListener("wheel", wheel, { passive: false })
    return () => {
      observer.disconnect()
      el.removeEventListener("wheel", wheel)
    }
  }, [full])
  useLayoutEffect(() => {
    context(undefined)
    if (size.w < 45 || size.h < 45) return
    const target = scene.boxes.find((b) => b.n === hit)
    if (target) center(1, target.x + nodeWidth / 2, target.y + nodeHeight / 2)
    else fit()
  }, [scene, size, hit])
  const scale = (factor: number) =>
    move((c) => zoomAt(c, size.w / 2, size.h / 2, c.z * factor))
  function changeView(value: boolean) {
    search("")
    select(0)
    setAll(value)
  }
  const id = React.useId()
  const activeEdges = scene.lines.some(
    (l) => l.e.status === "off" || l.e.status === "unknown",
  )
  const canvas = (
    <div className={"cg-diagram" + (full ? " cg-full" : "")}>
      <div className="cg-tools">
        <div className="cg-switch">
          <button
            disabled={!hasEntry}
            aria-pressed={!showAll}
            onClick={() => changeView(false)}
          >
            当前构建
          </button>
          <button aria-pressed={showAll} onClick={() => changeView(true)}>
            全部文件
          </button>
        </div>
        <div className="cg-search">
          {icon("search")}
          <input
            type="search"
            aria-label="搜索文件路径"
            placeholder="搜索文件路径"
            value={query}
            onChange={(e) => {
              search(e.target.value)
              select(0)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && hits.length) {
                e.preventDefault()
                select(
                  (index + hits.length + (e.shiftKey ? -1 : 1)) % hits.length,
                )
              }
            }}
          />
          {term && (
            <button
              title="下一个匹配项"
              disabled={!hits.length}
              onClick={() => select((index + 1) % hits.length)}
            >
              {hits.length
                ? (index % hits.length) + 1 + "/" + hits.length
                : "无匹配"}
            </button>
          )}
        </div>
        <div className="cg-zoom">
          <button aria-label="缩小" title="缩小" onClick={() => scale(1 / 1.2)}>
            {icon("remove")}
          </button>
          <button title="还原至 100%" onClick={() => center(1)}>
            {Math.round(camera.z * 100)}%
          </button>
          <button aria-label="放大" title="放大" onClick={() => scale(1.2)}>
            {icon("add")}
          </button>
          <button aria-label="适应画布" title="适应画布" onClick={() => {
            if (fullMotion() && layer.current) fitFrom.current = getComputedStyle(layer.current).transform
            fit()
          }}>
            {icon("screen-normal")}
          </button>
          {!full && (
            <button
              aria-label="全屏预览"
              title="全屏预览"
              onClick={() => expand(true)}
            >
              {icon("screen-full")}
            </button>
          )}
        </div>
      </div>
      <div
        ref={viewport}
        className="directory-graph"
        onPointerDown={(e) => {
          interrupt()
          if (e.button !== 0 || (e.target as HTMLElement).closest("button"))
            return
          context(undefined)
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { x: e.clientX, y: e.clientY, camera }
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (d && e.currentTarget.hasPointerCapture(e.pointerId))
            move({
              ...d.camera,
              x: d.camera.x + e.clientX - d.x,
              y: d.camera.y + e.clientY - d.y,
            })
        }}
        onLostPointerCapture={() => (drag.current = null)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && menu) {
            e.preventDefault()
            context(undefined)
          }
        }}
      >
        <div
          ref={layer}
          className="cg-scene"
          style={{
            width: scene.width,
            height: scene.height,
            transform:
              "translate(" +
              camera.x +
              "px," +
              camera.y +
              "px) scale(" +
              camera.z +
              ")",
          }}
        >
          <svg width={scene.width} height={scene.height} aria-label="目录引用">
            <defs>
              {roles.map((role) => (
                <marker
                  key={role}
                  id={id + role}
                  markerWidth="7"
                  markerHeight="7"
                  refX="6"
                  refY="3"
                  orient="auto"
                >
                  <path d="M0 0 L6 3 L0 6Z" fill={"var(--cg-" + role + ")"} />
                </marker>
              ))}
            </defs>
            {scene.lines.map(({ e, d }, i) => (
              <path
                key={JSON.stringify([e.from, e.to, e.role, e.line, i])}
                d={d}
                stroke={"var(--cg-" + e.role + ")"}
                strokeWidth={highlight === e.from || highlight === e.to ? 2.6 : 1.7}
                fill="none"
                markerEnd={"url(#" + id + e.role + ")"}
                strokeDasharray={
                  e.status === "off"
                    ? "3 5"
                    : e.status === "unknown"
                      ? "8 5"
                      : undefined
                }
                opacity={highlight && highlight !== e.from && highlight !== e.to ? 0.16 : e.status === "off" ? 0.48 : 1}
              >
                <title>
                  {e.from}:{e.line} → {e.to} · {status[e.status]} {e.condition}
                </title>
              </path>
            ))}
          </svg>
          {!!scene.isolated && (
            <div className="cg-divider" style={{ top: scene.divider }}>
              未关联文件 · {scene.isolated}
            </div>
          )}

          {scene.boxes.map(({ n, x, y }) => {
            const dirs = n.path.split("/").slice(0, -1)
            const name = dirs.pop() || root.split("/").pop()
            const active = n.build === "on" || n.test === "on"
            const unknown = n.build === "unknown" || n.test === "unknown"
            const entry = roles.filter((r) => n[r] === "entry")
            return (
              <button
                key={n.path}
                className={"graph-node" + (n === hit ? " cg-match" : "")}
                onMouseEnter={() => highlightNode(n.path)}
                onMouseLeave={() => highlightNode("")}
                onFocus={() => highlightNode(n.path)}
                onBlur={() => highlightNode("")}
                data-entry={entry.join(" ")}
                data-state={
                  entry.length || active
                    ? "on"
                    : unknown
                      ? "unknown"
                      : related(n)
                        ? "off"
                        : "idle"
                }
                style={{
                  left: x,
                  top: y,
                  width: nodeWidth,
                  height: nodeHeight,
                }}
                title={describe(n)}
                onClick={() => {
                  context(undefined)
                  onOpen(n.path)
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  const r = viewport.current!.getBoundingClientRect()
                  context({
                    path: n.path,
                    x: Math.max(0, Math.min(e.clientX - r.left, size.w - 170)),
                    y: Math.max(0, Math.min(e.clientY - r.top, size.h - 84)),
                  })
                }}
              >
                <span className="cg-node-title">
                  {entry.length
                    ? entry.map((r) => (
                        <span
                          key={r}
                          className={"cg-" + r}
                          aria-label={labels[r]}
                        >
                          {icon(r === "build" ? "tools" : "beaker")}
                        </span>
                      ))
                    : icon(unknown ? "warning" : "folder")}
                  <b>{name}</b>
                </span>
                <small>
                  {entry.length
                    ? entry.map((r) => labels[r]).join(" · ") + "  ·  "
                    : ""}
                  {n.path === "CMakeLists.txt"
                    ? "根目录"
                    : dirs.length > 2
                      ? dirs[0] + "/…/" + dirs.at(-1) + "/"
                      : dirs.length
                        ? dirs.join("/") + "/"
                        : n.configured
                          ? "CMake 已确认"
                          : "根目录下"}
                </small>
              </button>
            )
          })}
        </div>
        {menu && (
          <div
            className="cg-context"
            style={{ left: menu.x, top: menu.y }}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) context(undefined)
            }}
          >
            {roles.map((r) => (
              <button
                autoFocus={r === "build"}
                disabled={busy}
                key={r}
                onClick={() => {
                  onSelect(
                    r,
                    graph.selected[r] === menu.path ? null : menu.path,
                  )
                  context(undefined)
                }}
              >
                {graph.selected[r] === menu.path ? "取消" : "设为"}
                {labels[r]}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="cg-legend">
        <span className="cg-build">{icon("tools")} 生成</span>
        <span className="cg-test">{icon("beaker")} 测试</span>
        <span>━ 目录引用</span>
        {activeEdges && <span>┄ 未启用或待确定</span>}
        <span className="spacer" />
        <span>
          {scene.boxes.length} / {graph.files.length} 个文件
        </span>
      </div>
    </div>
  )
  return full ? (
    <Modal title="CMake 引用关系图" onDismiss={() => expand(false)}>
      {canvas}
    </Modal>
  ) : (
    canvas
  )
}
