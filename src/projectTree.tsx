import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { flushSync } from "react-dom"
import type { CmakeTarget } from "./cmake"
import { cppVersions, type Project } from "./model"
import type { HostEvent, TreeRequest } from "./messages"
import { dismissModal, Modal, Picker } from "./controls"
import { animate, fullMotion } from "./motion"
import { captureBranches, closeBranch, moveBranches, openBranch } from "./treeMotion"
import {
  folderState,
  branch,
  executable,
  hiddenEntry,
  localPath,
  targetTree,
  togglePath,
  type TreeTarget,
  type Branch,
  type Folder,
} from "./tree"

type Post = (message: TreeRequest) => void
let sequence = 0

// One directory request per workspace path, shared by every visible card.
export function useWorkspaceTree(root: string, post: Post) {
  const [revision, refresh] = useState(0)
  const [, render] = useState(0)
  const store = useMemo(() => {
    const folders = new Map<string, Folder>()
    const pending = new Map<number, string>()
    const queue: string[] = []
    function pump() {
      while (pending.size < 5 && queue.length) {
        const path = queue.shift()!
        pending.set(++sequence, path)
        post({ type: "treeFiles", root, path, request: sequence })
      }
    }
    return {
      root,
      folders,
      revision,
      open(path: string) {
        post({ type: "treeOpen", root, path })
      },
      reload() {
        refresh((n) => n + 1)
      },
      load(paths: string[]) {
        for (const path of paths)
          if (!folders.has(path)) {
            folders.set(path, {})
            queue.push(path)
          }
        pump()
      },
      receive({ data: { type, data } }: MessageEvent<HostEvent>) {
        if (type !== "project" && type !== "treeFiles") return
        if (data?.root !== root) return
        if (type === "project") {
          refresh((n) => n + 1)
          return
        }
        const path = pending.get(data.request)
        if (!path) return
        pending.delete(data.request)
        folders.set(path, data)
        pump()
        render((n) => n + 1)
      },
    }
  }, [root, revision, post])
  useLayoutEffect(() => {
    window.addEventListener("message", store.receive)
    return () => window.removeEventListener("message", store.receive)
  }, [store])
  return store
}
type Store = ReturnType<typeof useWorkspaceTree>
function glyph(name: string) {
  return <i aria-hidden className={"codicon codicon-" + name} />
}
function Tool({
  name,
  label,
  action,
}: {
  name: string
  label: string
  action: () => void
}) {
  return (
    <button type="button" aria-label={label} title={label} onClick={action}>
      {glyph(name)}
    </button>
  )
}

export function NewTarget({
  project,
  targets,
  onCreate,
  close,
}: {
  project: Project
  targets: CmakeTarget[]
  onCreate: (t: CmakeTarget) => void
  close: () => void
}) {
  const entries = [...new Set([...project.entries, ...project.source])]
  const [name, setName] = useState("")
  const [entry, setEntry] = useState(
    entries.find(
      (x) => !targets.some((t) => t.sources.some((y) => y.value === x)),
    ) ??
      entries[0] ??
      "",
  )
  const [standard, setStandard] = useState("")
  const [error, fail] = useState("")
  const cpp = !entry.endsWith(".c")
  return (
    <Modal title="新增目标" onDismiss={close}>
      <form
        className="new-executable"
        onSubmit={(e) => {
          e.preventDefault()
          try {
            onCreate(
              executable(name.trim(), entry, cpp ? standard : "", targets),
            )
          } catch (err) {
            fail((err as Error).message)
          }
        }}
      >
        <label className="field">
          <span>目标名称</span>
          <input
            required
            autoFocus
            placeholder="例如 radar_test"
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              fail("")
            }}
          />
        </label>
        <label className="field">
          <span>入口文件</span>
          <Picker
            label="入口文件"
            value={entry}
            items={entries}
            onChange={setEntry}
          />
        </label>
        {!entry ? (
          <small className="warn">请先创建源文件，然后重新检测工程。</small>
        ) : (
          !project.entries.includes(entry) && (
            <small className="warn">
              未在此文件中检测到 main，创建后可在树上补充源文件。
            </small>
          )
        )}
        {cpp && (
          <label className="field">
            <span>C++ 标准</span>
            <Picker
              label="C++ 标准"
              value={standard}
              items={[
                ["", "继承工程配置"],
                ...cppVersions.map((x) => [x, "C++" + x]),
              ]}
              onChange={setStandard}
            />
          </label>
        )}
        {error && (
          <div role="alert" className="warn">
            {error}
          </div>
        )}
        <div className="row end">
          <button type="button" onClick={(e) => dismissModal(e.currentTarget, close)}>
            取消
          </button>
          <button className="primary" disabled={!entry}>
            创建目标
          </button>
        </div>
      </form>
    </Modal>
  )
}

type Selection = {
  path: string
  directory: boolean
  missing: boolean
  owners: string[]
}
export function FileTree({
  store,
  targets,
  build,
  edit,
}: {
  store: Store
  targets: TreeTarget[]
  build: string
  edit?: (patch: Partial<CmakeTarget>) => void
}) {
  const { tree, outside } = useMemo(
    () => targetTree(store.root, targets),
    [store.root, targets],
  )
  const [overrides, expand] = useState(new Map<string, boolean>())
  const [pages, page] = useState(new Map<string, number>())
  const [hidden, showHidden] = useState(false)
  const [related, filter] = useState(false)
  const [selected, select] = useState<Selection>()
  const [context, menu] = useState<{ x: number; y: number }>()
  const [zoom, scale] = useState(1)
  const [active, activate] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const motions = useRef<Animation[]>([])
  const pending = useRef<{ button: HTMLElement; opening: boolean; positions: Map<Element, number> } | null>(null)
  const fitMotion = useRef<Animation | undefined>(undefined)
  function interrupt() {
    fitMotion.current?.cancel()
    for (const motion of motions.current) motion.cancel()
    motions.current = []
    pending.current = null
  }
  const anchor = useRef<{ button: HTMLElement; x: number; y: number } | null>(
    null,
  )
  const popup = useRef<HTMLDivElement>(null)
  const drag = useRef<
    { x: number; y: number; left: number; top: number } | undefined
  >(undefined)
  const clamp = (n: number) =>
    Math.max(0.3, Math.min(2, Math.round(n * 100) / 100))
  const adjust = (step: number) => {
    interrupt()
    scale((z) => clamp(z + step))
  }
  useEffect(() => {
    const el = viewport.current!
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          activate(true)
          observer.disconnect()
        }
      },
      { rootMargin: "350px" },
    )
    observer.observe(el)
    function wheel(e: WheelEvent) {
      if (e.deltaY === 0) return
      e.preventDefault()
      adjust(e.deltaY > 0 ? -0.1 : 0.1)
    }
    el.addEventListener("wheel", wheel, { passive: false })
    return () => {
      observer.disconnect()
      el.removeEventListener("wheel", wheel)
    }
  }, [])
  useLayoutEffect(() => {
    if (!context) return
    const el = popup.current!
    el.style.left =
      Math.max(
        4,
        Math.min(
          context.x,
          document.documentElement.clientWidth - el.offsetWidth - 8,
        ),
      ) + "px"
    el.style.top =
      Math.max(
        4,
        Math.min(context.y, window.innerHeight - el.offsetHeight - 8),
      ) + "px"
    el.querySelector("button")?.focus({ preventScroll: true })
    function close() {
      menu(undefined)
    }
    function outside(e: PointerEvent) {
      if (!el.contains(e.target as Node)) close()
    }
    document.addEventListener("pointerdown", outside, true)
    window.addEventListener("scroll", close, true)
    window.addEventListener("resize", close)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      window.removeEventListener("scroll", close, true)
      window.removeEventListener("resize", close)
    }
  }, [context])
  const requests: string[] = []
  useEffect(() => {
    if (requests.length) store.load(requests)
  })
  const destination = localPath(store.root, build)
  const current = targets[0]
  const key = selected?.directory ? "includes" : "sources"
  const marked =
    selected &&
    current?.[key].some(
      (x) => !x.dynamic && localPath(store.root, x.value) === selected.path,
    )
  const canToggle =
    edit &&
    selected &&
    (marked ||
      (!selected.missing &&
        !/[;\r\n$]/.test(selected.path) &&
        (selected.directory ||
          /\.(?:c|cpp|cxx|cc|c\+\+|h|hh|hxx|hpp|cu|s|asm|ixx|cppm|mm|m|rc)$/i.test(
            selected.path,
          ))))
  const actions = selected && (
    <>
      {canToggle && (
        <button
          type="button"
          className={marked ? "" : "primary"}
          onClick={() => {
            edit!({
              [key]: togglePath(store.root, current[key], selected.path),
            })
            menu(undefined)
            select(undefined)
          }}
        >
          {glyph(marked ? "remove" : "add")}
          {selected.directory
            ? marked
              ? "移除 Include"
              : "设为 Include"
            : marked
              ? "移出源文件"
              : "添加到源文件"}
        </button>
      )}
      {!selected.directory && !selected.missing && (
        <button
          type="button"
          onClick={() => {
            store.open(selected.path)
            menu(undefined)
          }}
        >
          {glyph("go-to-file")}打开文件
        </button>
      )}
      {selected.directory && !selected.missing && (
        <button
          type="button"
          onClick={() => {
            const button = content.current?.querySelector<HTMLElement>(
              '[aria-pressed="true"]',
            )
            if (button) toggleFolder(selected.path, button)
            menu(undefined)
          }}
        >
          {glyph("folder-opened")}展开 / 折叠
        </button>
      )}
    </>
  )
  function toggleFolder(path: string, button: HTMLElement) {
    const box = viewport.current!.getBoundingClientRect()
    const r = button.getBoundingClientRect()
    interrupt()
    anchor.current = { button, x: r.left - box.left, y: r.top - box.top }
    const next = button.getAttribute("aria-expanded") !== "true"
    pending.current = { button, opening: next, positions: captureBranches(button) }
    if (!next) {
      const fade = closeBranch(button)
      if (fade) motions.current.push(fade)
    }
    expand((prev) => new Map(prev).set(path, next))
  }

  function resetPosition() {
    anchor.current = null
    const el = stage.current!
    el.style.margin = ""
    el.style.padding = ""
  }
  useLayoutEffect(resetPosition, [zoom, store, hidden, related])
  // Allow panning even when the tree fits. Only pad the edges where the
  // requested position would be outside the native scroll range.
  function placeTree(x: number, y: number, tree: DOMRect) {
    const box = viewport.current!,
      plane = stage.current!
    // Scroll offsets are rounded. Keep the fractional part in the padding.
    const left = Math.max(0, Math.ceil(-x))
    const top = Math.max(0, Math.ceil(-y))
    plane.style.margin = "0"
    const right = Math.max(0, box.clientWidth - tree.width - x)
    const bottom = Math.max(0, box.clientHeight - tree.height - y)
    plane.style.padding = [y + top, right, bottom, x + left]
      .map((v) => v + "px")
      .join(" ")
    box.scrollTo(left, top)
  }
  useLayoutEffect(() => {
    const pin = anchor.current
    if (!pin) return
    if (!pin.button.isConnected) {
      resetPosition()
      return
    }
    const box = viewport.current!
    const node = pin.button.getBoundingClientRect()
    const tree = content.current!.getBoundingClientRect()
    placeTree(
      pin.x - box.clientLeft - (node.left - tree.left),
      pin.y - box.clientTop - (node.top - tree.top),
      tree,
    )
    const change = pending.current
    if (change?.button === pin.button) {
      const folder = store.folders.get(pin.button.dataset.path!)
      if (change.opening && !folder?.entries && !folder?.error) return
      pending.current = null
      motions.current.push(...moveBranches(change.positions, zoom))
      const enter = change.opening && openBranch(pin.button)
      if (enter) motions.current.push(enter)
    }
  })

  function renderNode(node: Branch, missing = false): React.ReactNode {
    const { name, path, directory, owners } = node
    const included = directory && owners.length > 0
    const source = !directory && owners.length > 0
    const folder = store.folders.get(path)
    const { load, open, collapsedCount } = folderState(
      folder,
      path === "." || node.children.size > 0 || included,
      directory && !missing ? overrides.get(path) : false,
    )
    if (load) requests.push(path)
    const children: React.ReactNode[] = []
    if (open) {
      if (folder?.entries) {
        const rows = folder.entries
        const known = new Map(rows.map((e) => [e.name, e.directory]))
        const limit = pages.get(path) ?? 50
        const all = [...node.children.values()].sort(
          (a, b) =>
            Number(b.directory) - Number(a.directory) ||
            a.name.localeCompare(b.name),
        )
        let count = all.length
        if (!related)
          for (const entry of rows) {
            if (node.children.has(entry.name)) continue
            const childPath =
              path === "." ? entry.name : path + "/" + entry.name
            if (!hidden && hiddenEntry(entry, childPath, destination ?? ""))
              continue
            if (count++ < limit)
              all.push(branch(entry.name, childPath, entry.directory))
          }
        for (const child of all.slice(0, limit)) {
          children.push(
            <li key={"entry:" + child.name}>
              {renderNode(child, known.get(child.name) !== child.directory)}
            </li>,
          )
        }
        if (count > limit)
          children.push(
            <li key=":more:">
              <button
                className="tree-more"
                onClick={() => page(new Map(pages).set(path, limit + 50))}
              >
                另有 {count - limit} 项…
              </button>
            </li>,
          )
      }
    }
    const info = { path, directory, missing, owners }
    const label = [path, ...owners, missing ? "路径缺失或不可访问" : ""]
      .filter(Boolean)
      .join("\n")
    return (
      <div className={"tree-branch" + (included ? " include-frame" : "")}>
        <button
          className={
            "tree-node" +
            (source ? " source-node" : "") +
            (missing ? " absent-node" : "") +
            (path === "." ? " root-node" : "")
          }
          title={label}
          type="button"
          data-path={path}
          aria-pressed={selected?.path === path}
          aria-expanded={directory ? open : undefined}
          onClick={(e) => {
            select(info)
            if (directory && !missing) toggleFolder(path, e.currentTarget)
          }}
          onDoubleClick={() => {
            if (!directory && !missing) store.open(path)
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            select(info)
            if (edit || !missing) menu({ x: e.clientX, y: e.clientY })
          }}
        >
          {directory &&
            !missing &&
            glyph("chevron-right")}
          {glyph(
            missing
              ? "warning"
              : directory
                ? open
                  ? "folder-opened"
                  : "folder"
                : source
                  ? "file-code"
                  : "file",
          )}
          <span>{name}</span>
          {source && glyph("circle-filled")}
          {included && <b>INCLUDE</b>}
          {owners.length > 1 && <small>×{owners.length}</small>}
        </button>
        {collapsedCount && !open && (
          <small className="tree-empty">{collapsedCount} 项</small>
        )}
        {open &&
          (children.length ? (
            <ul>{children}</ul>
          ) : (
            <small className="tree-empty">
              {folder?.error
                ? "无法读取"
                : folder?.entries
                  ? related
                    ? "无关联项"
                    : "空目录"
                  : "读取中…"}
            </small>
          ))}
      </div>
    )
  }
  const fit = () => {
    interrupt()
    const before = content.current!.getBoundingClientRect()
    resetPosition()
    const box = viewport.current!,
      body = content.current!
    const next = clamp(Math.min(1, (box.clientWidth - 8) / body.offsetWidth,
      (box.clientHeight - 8) / body.offsetHeight))
    // Read the final rectangle after CSS zoom and auto margins have settled.
    flushSync(() => scale(next))
    box.scrollTo(0, 0)
    if (fullMotion()) {
      const after = body.getBoundingClientRect()
      const ratio = zoom / next
      const x = before.left + before.width / 2 - (after.left + after.width / 2)
      const y = before.top + before.height / 2 - (after.top + after.height / 2)
      fitMotion.current = animate(body, [
        { transform: "translate(" + x / next + "px," + y / next + "px) scale(" + ratio + ")" },
        { transform: "none" },
      ], 230)
    }
  }
  const countPaths = (key: "sources" | "includes") =>
    new Set(
      targets.flatMap((t) =>
        t[key].map((x) => localPath(store.root, x.value) ?? x.value),
      ),
    ).size
  return (
    <div className="file-tree">
      <div className="tree-tools row wrap">
        <span className="tree-key source-key">
          {glyph("circle-filled")}源文件 {countPaths("sources")}
        </span>
        <span className="tree-key include-key">
          <i />
          Include {countPaths("includes")}
        </span>
        <span className="spacer" />
        <label>
          <input
            type="checkbox"
            checked={related}
            onChange={(e) => filter(e.target.checked)}
          />
          仅相关
        </label>
        <label title="显示 .git、构建输出和环境目录等">
          <input
            type="checkbox"
            checked={hidden}
            disabled={related}
            onChange={(e) => showHidden(e.target.checked)}
          />
          显示隐藏项
        </label>
        <div className="row tree-zoom">
          <Tool name="remove" label="缩小" action={() => adjust(-0.1)} />
          <button title="重置缩放" onClick={() => { interrupt(); scale(1) }}>
            {Math.round(zoom * 100)}%
          </button>
          <Tool name="add" label="放大" action={() => adjust(0.1)} />
          <Tool name="screen-full" label="适应窗口" action={fit} />
          <Tool
            name="refresh"
            label="刷新文件树"
            action={() => {
              select(undefined)
              store.reload()
            }}
          />
        </div>
      </div>
      <div
        className="tree-viewport"
        ref={viewport}
        onScroll={(e) => {
          const pin = anchor.current
          if (!pin?.button.isConnected) return
          const box = e.currentTarget.getBoundingClientRect()
          const node = pin.button.getBoundingClientRect()
          pin.x = node.left - box.left
          pin.y = node.top - box.top
        }}
        onPointerDown={(e) => {
          if (
            !e.isPrimary ||
            (e.button !== 1 &&
              (e.button !== 0 || (e.target as Element).closest("button")))
          )
            return
          const el = e.currentTarget
          const box = el.getBoundingClientRect()
          if (
            e.clientX >= box.left + el.clientLeft + el.clientWidth ||
            e.clientY >= box.top + el.clientTop + el.clientHeight
          )
            return
          e.preventDefault()
          interrupt()
          el.setPointerCapture(e.pointerId)
          el.dataset.dragging = "true"
          const tree = content.current!.getBoundingClientRect()
          drag.current = {
            x: e.clientX,
            y: e.clientY,
            left: tree.left - box.left - el.clientLeft,
            top: tree.top - box.top - el.clientTop,
          }
        }}
        onPointerMove={(e) => {
          const start = drag.current
          if (!start || !e.currentTarget.hasPointerCapture(e.pointerId)) return
          anchor.current = null
          const tree = content.current!.getBoundingClientRect()
          const box = e.currentTarget
          // Keep a strip of the tree reachable at every edge.
          placeTree(
            Math.max(
              60 - tree.width,
              Math.min(box.clientWidth - 60, start.left + e.clientX - start.x),
            ),
            Math.max(
              48 - tree.height,
              Math.min(box.clientHeight - 48, start.top + e.clientY - start.y),
            ),
            tree,
          )
        }}
        onLostPointerCapture={(e) => {
          delete e.currentTarget.dataset.dragging
          drag.current = undefined
        }}
      >
        <div className="tree-stage" ref={stage}>
          <div ref={content} className="tree-content" style={{ zoom }}>
            {active ? renderNode(tree) : null}
          </div>
        </div>
      </div>
      <div className="row wrap tree-inspector">
        {selected && (
          <>
            <code title={selected.path}>{selected.path}</code>
            {selected.missing && (
              <small className="warn">路径缺失或不可访问</small>
            )}
            {targets.length > 1 && selected.owners.length > 0 && (
              <small>{selected.owners.join(" · ")}</small>
            )}
            <span className="spacer" />
            {actions}
            <Tool
              name="close"
              label="取消选择"
              action={() => select(undefined)}
            />
          </>
        )}
      </div>
      {context && (
        <div
          ref={popup}
          className="tree-popup"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              menu(undefined)
              e.preventDefault()
              e.stopPropagation()
            }
          }}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) menu(undefined)
          }}
        >
          {actions}
        </div>
      )}
      {outside.length > 0 && (
        <details>
          <summary>工程外或动态路径 · {outside.length}</summary>
          {outside.map((path) => (
            <code key={path}>{path}</code>
          ))}
        </details>
      )}
    </div>
  )
}

export function TargetCard({
  paths,
  target,
  store,
  build,
  section,
  edit,
  kind,
  children,
}: {
  target: TreeTarget
  store: Store
  build: string
  section?: string
  edit?: (patch: Partial<CmakeTarget>) => void
  kind: string
  children: React.ReactNode
  paths: React.ReactNode
}) {
  const [collapsed, fold] = useState(false)
  const [list, switchTo] = useState(false)
  const showList = !!section || list
  const closed = !section && collapsed
  return (
    <section
      className="target"
      aria-label={target.name}
      data-target={target.name}
    >
      <div className="row wrap target-title">
        <button
          type="button"
          disabled={!!section}
          aria-expanded={!closed}
          className="fold-target"
          onClick={() => fold(!collapsed)}
        >
          {!section && glyph("chevron-right")}
          {glyph(target.type === "EXECUTABLE" ? "debug-start" : "library")}
          <b>{target.name}</b>
        </button>
        <span className="tag">{kind}</span>
        {closed && (
          <small>
            {target.sources.length} 源文件 · {target.includes.length} 目录 ·{" "}
            {target.links.length} 链接
          </small>
        )}
        <span className="spacer" />
        {target.compileFeatures.length > 0 && (
          <small className="target-features">
            <code>{target.compileFeatures.map((x) => x.value).join(" ")}</code>
          </small>
        )}
        {!section && !closed && (
          <div className="view-switch">
            <button title="树状图" aria-label="树状图" aria-pressed={!showList} onClick={() => switchTo(false)}>
              {glyph("list-tree")}
            </button>
            <button title="列表" aria-label="列表" aria-pressed={showList} onClick={() => switchTo(true)}>
              {glyph("list-flat")}
            </button>
          </div>
        )}
      </div>
      {!closed && !showList && (
        <FileTree store={store} build={build} targets={[target]} edit={edit} />
      )}
      <div className="target-properties" hidden={closed} data-list={showList}>
        {showList && paths}
        {children}
      </div>
    </section>
  )
}
