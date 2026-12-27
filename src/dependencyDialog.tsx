import React, { useState, useMemo, useContext, createContext } from "react"
import { createPortal } from "react-dom"
import { dismissModal, Picker } from "./controls"
import type { HostEvent } from "./messages"
import type { CmakeModel, CmakeTarget } from "./cmake"
import type { LinkChoice } from "./model"
import { linkedTargets, mapping, linkSnippet } from "./deps"
import { dependencyPreview } from "./dependencyPreview"
import "./dependencyDialog.css"

const icon = (name: string) => (
  <i aria-hidden className={"codicon codicon-" + name} />
)
const Slots = createContext<{
  targets: HTMLElement | null
  actions: HTMLElement | null
}>({ targets: null, actions: null })

export function DependencyBody({
  children,
  meta,
  summary,
  description,
}: {
  children: React.ReactNode
  meta?: string
  summary: React.ReactNode
  description?: string
}) {
  const [targets, setTargets] = useState<HTMLDivElement | null>(null)
  const [actions, setActions] = useState<HTMLElement | null>(null)
  const [expanded, expand] = useState(false)
  const descriptionRef = React.useRef<HTMLParagraphElement>(null)
  const [clipped, markClipped] = useState(false)
  React.useLayoutEffect(() => {
    const el = descriptionRef.current
    if (!el || expanded) return
    const observer = new ResizeObserver(() =>
      markClipped(el.scrollHeight > el.clientHeight),
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [description, expanded])
  return (
    <Slots.Provider value={{ targets, actions }}>
      <div className="dep-columns">
        <div className="dep-info">
          <div className="dep-meta">
            <span>{meta}</span>
            {summary}
          </div>
          {description && (
            <div className="dep-description">
              <p ref={descriptionRef} className={expanded ? "" : "clamp"}>
                {description}
              </p>
              {clipped && (
                <button className="link" onClick={() => expand(!expanded)}>
                  {expanded ? "收起" : "展开说明"}
                </button>
              )}
            </div>
          )}
          {children}
        </div>
        <div className="dep-selection" ref={setTargets} />
      </div>
      <footer className="dep-footer" ref={setActions} />
    </Slots.Provider>
  )
}

export function ModuleChoice({
  items,
  label,
  render,
}: {
  items: string[]
  label: string
  render: (name: string) => React.ReactNode
}) {
  const [picked, set] = useState(items[0])
  const name = items.includes(picked) ? picked : items[0]
  if (!name) return null
  return (
    <>
      {items.length > 1 ? (
        <div className="field">
          <span>{label}</span>
          <Picker label={label} items={items} value={name} onChange={set} />
        </div>
      ) : (
        label === "pkg-config 模块" && (
          <p>
            {label} · {name}
          </p>
        )
      )}
      <React.Fragment key={name}>{render(name)}</React.Fragment>
    </>
  )
}

const types: Record<string, string> = {
  EXECUTABLE: "可执行文件",
  STATIC: "静态库",
  SHARED: "动态库",
  MODULE: "模块库",
  OBJECT: "对象库",
  DEFAULT: "库",
  INTERFACE: "接口库",
}
const scopes = ["PRIVATE", "PUBLIC", "INTERFACE"]
const isInterface = (t: CmakeTarget) => String(t.type) === "INTERFACE"
function fuzzy(text: string, term: string) {
  let start = 0
  for (const c of term) {
    const at = text.indexOf(c, start)
    if (at < 0) return false
    start = at + 1
  }
  return true
}
function Targets({
  targets,
  choices,
  existing,
  choose,
}: {
  targets: CmakeTarget[]
  choices: LinkChoice[]
  existing: LinkChoice[]
  choose: (values: LinkChoice[]) => void
}) {
  const [query, search] = useState(""),
    [only, filter] = useState(false),
    [type, kind] = useState("")
  const selected = new Map(choices.map((c) => [c.target, c]))
  const byName = new Map(existing.map((c) => [c.target, c]))
  const term = query.toLowerCase().trim()
  const visible = targets.filter(
    (t) =>
      (!only || selected.has(t.name)) &&
      (!type || type === t.type) &&
      fuzzy(t.name.toLowerCase(), term),
  )
  const menu = [
    ["", "全部类型"],
    ...Array.from(new Set(targets.map((t) => t.type)), (v) => [
      v,
      types[v] ?? v,
    ]),
  ]
  function add(list: CmakeTarget[]) {
    const extra = list
      .filter((t) => !selected.has(t.name))
      .map(
        (t) =>
          byName.get(t.name) ?? {
            target: t.name,
            scope: isInterface(t)
              ? ("INTERFACE" as const)
              : ("PRIVATE" as const),
          },
      )
    choose([...choices, ...extra])
  }
  function update(scope: string, name?: string) {
    const eligible = new Set(
      targets
        .filter((t) => !isInterface(t) && (!name || name === t.name))
        .map((t) => t.name),
    )
    choose(
      choices.map((c) =>
        eligible.has(c.target)
          ? { ...c, scope: scope as LinkChoice["scope"] }
          : c,
      ),
    )
  }
  const all = visible.every((t) => selected.has(t.name))
  return (
    <section className="dep-targets" aria-label="链接目标">
      <div className="row">
        <h3>{icon("link")}链接目标</h3>
        <span className="spacer" />
        <small>
          已选 {choices.length} / {targets.length}
        </small>
      </div>
      <input
        aria-label="搜索目标"
        type="search"
        value={query}
        placeholder="搜索目标名称"
        onChange={(e) => search(e.target.value)}
      />
      <div className="row dep-tabs">
        <button aria-pressed={!only} onClick={() => filter(false)}>
          全部 {targets.length}
        </button>
        <button aria-pressed={only} onClick={() => filter(true)}>
          已选 {choices.length}
        </button>
        <span className="spacer" />
        <Picker label="目标类型" value={type} items={menu} onChange={kind} />
      </div>
      <div className="dep-list" key={query + only + type}>
        {visible.map((t) => {
          const c = selected.get(t.name)
          return (
            <div className="dep-choice" key={t.name}>
              <label title={t.name + " · " + (types[t.type] ?? t.type)}>
                <input
                  type="checkbox"
                  checked={!!c}
                  onChange={(e) =>
                    e.target.checked
                      ? add([t])
                      : choose(choices.filter((x) => x.target !== t.name))
                  }
                />
                {icon(t.type === "EXECUTABLE" ? "debug-start" : "library")}{" "}
                <span>{t.name}</span>
              </label>
              {c && (
                <Picker
                  disabled={isInterface(t)}
                  label={t.name + " 链接作用域"}
                  value={c.scope}
                  items={scopes}
                  onChange={(s) => update(s, t.name)}
                />
              )}
            </div>
          )
        })}
        {!visible.length && (
          <small>
            {!targets.length
              ? "没有可编辑的目标"
              : only && !choices.length
                ? "尚未选择目标"
                : "没有匹配的目标"}
          </small>
        )}
      </div>
      <div className="row dep-batch">
        <button className="link" disabled={all} onClick={() => add(visible)}>
          全选当前结果
        </button>
        <button
          className="link"
          disabled={!choices.length}
          onClick={() => choose([])}
        >
          清空选择
        </button>
        <span className="spacer" />
        <Picker
          label="批量设置作用域"
          value=""
          items={scopes}
          display="批量作用域"
          disabled={
            choices.length < 2 ||
            !targets.some((t) => selected.has(t.name) && !isInterface(t))
          }
          onChange={(s) => update(s)}
        />
      </div>
    </section>
  )
}

export function LinkEditor({
  readOnly,
  name,
  provider,
  actionLabel,
  model,
  initial,
  onSave,
  onCancel,
  resolve,
  more,
  copy,
}: {
  readOnly: boolean
  name: string
  provider: string
  actionLabel: string
  model: CmakeModel
  initial: string
  onSave: (text: string, choices: LinkChoice[]) => void
  onCancel: () => void
  resolve: (text: string, choices: LinkChoice[]) => CmakeModel
  more: { label: string; run: () => void }[]
  copy: (text: string) => void
}) {
  const slots = useContext(Slots)
  const [copied, setCopied] = useState(false)
  React.useEffect(() => {
    let timer: number
    function receive({ data }: MessageEvent<HostEvent>) {
      if (data.type !== "feedback" || data.data !== "copied") return
      setCopied(true)
      clearTimeout(timer)
      timer = window.setTimeout(() => setCopied(false), 1500)
    }
    window.addEventListener("message", receive)
    return () => {
      window.removeEventListener("message", receive)
      clearTimeout(timer)
    }
  }, [])
  const [first, ...rest] = initial.trim().split(/\s+/)
  const system = provider === "pkg-config"
  const [pkg, setPkg] = useState(first || name)
  const [libs, setLibs] = useState(rest.join(" "))
  const [open, toggle] = useState(false)
  const existing = useMemo(
    () => linkedTargets(model, initial.trim().split(/\s+/).slice(1)),
    [model, initial],
  )
  const [choices, choose] = useState<LinkChoice[]>(() =>
    !existing.length && model.targets.length === 1
      ? [
          {
            target: model.targets[0].name,
            scope: isInterface(model.targets[0]) ? "INTERFACE" : "PRIVATE",
          },
        ]
      : existing,
  )
  const unlink = !readOnly && !choices.length && existing.length > 0
  const value = system ? initial : pkg.trim() + " " + libs.trim()
  const preview = useMemo(() => {
    try {
      if (
        !system &&
        (!/^[\w.+-]+$/.test(pkg.trim()) || !libs.trim() || !mapping(value))
      )
        throw Error("请填写有效的包名和导入目标")
      if (!choices.length) return { text: "" }
      if (readOnly)
        return { text: linkSnippet(model, system ? name : "", value, choices) }
      return {
        text: dependencyPreview(
          resolve(value, choices),
          system ? name : "",
          value,
          choices,
        ),
      }
    } catch (e) {
      return { error: (e as Error).message, text: "" }
    }
  }, [choices, value, system, name, resolve, libs, pkg, readOnly, model])
  return (
    <>
      {readOnly && <p>只读预览，仅生成可手动添加的代码。</p>}
      {!system && (
        <details className="dep-details" open={!initial}>
          <summary>
            高级配置 <small title={libs}>{libs || "需要映射"}</small>
          </summary>
          <label className="field">
            <span>CMake 包名</span>
            <input value={pkg} onChange={(e) => setPkg(e.target.value)} />
          </label>
          <label className="field">
            <span>导入目标（空格分隔）</span>
            <input value={libs} onChange={(e) => setLibs(e.target.value)} />
          </label>
        </details>
      )}
      {preview.error && !unlink && <p className="warn">{preview.error}</p>}
      <details
        className="dep-details"
        open={open}
        onToggle={(e) => toggle(e.currentTarget.open)}
      >
        <summary>
          CMake 代码预览 <small>{choices.length} 个目标</small>
        </summary>
        {preview.text ? (
          <>
            <div className="row">
              <small>所选目标的链接片段</small>
              <span className="spacer" />
              <button className="link" onClick={() => copy(preview.text)}>
                {icon(copied ? "check" : "copy")} 复制
              </button>
            </div>
            <pre className="dep-code">
              <code>
                {preview.text
                  .split(
                    /(find_package|target_link_libraries|pkg_check_modules|PRIVATE|PUBLIC|INTERFACE|REQUIRED|IMPORTED_TARGET)/g,
                  )
                  .map((token, i) => (i % 2 ? <b key={i}>{token}</b> : token))}
              </code>
            </pre>
          </>
        ) : (
          <p>
            {unlink
              ? "将解除全部链接"
              : preview.error
                ? "请先修正配置"
                : choices.length
                  ? "所选目标已有这些链接"
                  : "请选择链接目标"}
          </p>
        )}
      </details>
      {slots.targets &&
        createPortal(
          <Targets
            targets={model.targets}
            choices={choices}
            existing={existing}
            choose={choose}
          />,
          slots.targets,
        )}
      {slots.actions &&
        createPortal(
          <>
            {more.length > 0 && (
              <Picker
                label="更多操作"
                value=""
                display="更多"
                items={more.map((m) => m.label)}
                onChange={(v) => more.find((m) => m.label === v)?.run()}
              />
            )}
            <span className="spacer" />
            <button onClick={(e) => dismissModal(e.currentTarget, onCancel)}>取消</button>
            {readOnly ? (
              <button
                className="primary"
                disabled={!preview.text}
                onClick={() => copy(preview.text)}
              >
                {icon(copied ? "check" : "copy")} 复制 CMake 代码
              </button>
            ) : (
              <button
                className="primary"
                disabled={!unlink && (!choices.length || !!preview.error)}
                onClick={() => onSave(value, choices)}
              >
                {unlink ? "解除全部链接" : actionLabel}
              </button>
            )}
          </>,
          slots.actions,
        )}
    </>
  )
}
