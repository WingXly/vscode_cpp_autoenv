import { GraphOverview } from "./graphOverview"
import React from "react"
import { Modal, Picker } from "./controls"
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

function SectionTitle({
  icon,
  title,
  count,
  hint,
}: {
  icon: string
  title: string
  count: number
  hint?: string
}) {
  return (
    <h3 className="file-section-title">
      <i aria-hidden className={"codicon codicon-" + icon} />
      {title} <span title={hint}>{count}</span>
    </h3>
  )
}

export function CmakeGraphView({
  project,
  post,
  draft,
  instantLink,
  response,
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
  draft?: Project["cmake"] | null
  instantLink: boolean
  response?: { target: string; error?: string }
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
        <span className="codicon codicon-type-hierarchy" /> 全局文件树
      </button>
      {global && (
        <Modal title="全局文件树" onDismiss={() => showGlobal(false)}>
          <FileTree store={store} build={build} targets={previews.flat()} />
        </Modal>
      )}
    </>
  )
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
    const fileTargets =
      project.dependencyFiles?.find((f) => f.file === selectedFile.path)
        ?.targets ?? []
    const links =
      draft && draft !== project.cmake && fileTargets.length
        ? [
            ...selectedFile.links.filter(
              (l) => !fileTargets.includes(l.target),
            ),
            ...draft.targets
              .filter((t) => fileTargets.includes(t.name) && t.links.length)
              .map((t) => ({
                target: t.name,
                libs: t.links.map((l) => l.value),
                condition: undefined,
                line: 0,
              })),
          ]
        : selectedFile.links
    const authorized = graph.ownedFiles.includes(selectedFile.path)
    const node = graph.nodes.find((n) => n.path === selectedFile.path)
    const blocked = selectedFile.diagnostics.length > 0
    const editable = authorized && !blocked
    const isEntry = node?.build === "entry" || node?.test === "entry"
    const shared =
      node?.build && node.build !== "off" && node.test && node.test !== "off"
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
          aria-label={"移除 " + value}
          title={"移除 " + value}
          onClick={() => onLocalEdit(selectedFile.path, { target, value, op })}
        >
          {op === "removeLink" ? (
            <i aria-hidden className="codicon codicon-close" />
          ) : (
            <>移除 {value}</>
          )}
        </button>
      )
    return (
      <section className="cmake-graph cmake-project">
        <div className="file-toolbar">
          {!single && (
            <button
              type="button"
              className="graph-back"
              title="返回 CMake 引用关系图"
              onClick={() => onOpen("")}
            >
              <i aria-hidden="true" className="codicon codicon-arrow-left" />
              CMake 引用关系图
            </button>
          )}
          <div className="file-status">
            {(["build", "test"] as const).map((role) => {
              const state = node?.[role]
              if (!state) return null
              return (
                <span
                  className={state === "entry" ? "file-" + role : ""}
                  key={role}
                >
                  <i
                    aria-hidden
                    className={
                      "codicon codicon-" +
                      (role === "build" ? "tools" : "beaker")
                    }
                  />
                  {role === "build" ? "生成" : "测试"}
                  {state === "entry" ? "" : " · "}
                  {roleText[state]}
                </span>
              )
            })}
            {node?.configured && (
              <span>
                <i aria-hidden className="codicon codicon-pass" />
                CMake 已确认
              </span>
            )}
            {selectedFile.hasProject && !isEntry && <span>独立项目候选</span>}
          </div>
          <div className="file-actions">
            <button disabled={busy} onClick={() => onSource(selectedFile.path)}>
              <i aria-hidden className="codicon codicon-go-to-file" /> 打开
            </button>
            <button
              className="file-permission"
              data-editable={editable}
              disabled={busy || (blocked && !authorized)}
              title={
                blocked
                  ? "文件存在解析错误"
                  : editable
                    ? "撤销此文件的编辑权限"
                    : "允许编辑此文件"
              }
              onClick={() => onAuthorize(selectedFile.path, !authorized)}
            >
              <i
                aria-hidden
                className={
                  "codicon codicon-" +
                  (blocked ? "warning" : editable ? "unlock" : "lock")
                }
              />
              {blocked
                ? authorized
                  ? "无法编辑 · 撤销权限"
                  : "无法编辑"
                : editable
                  ? "读写"
                  : "只读"}
            </button>
          </div>
        </div>
        {single && (
          <div className="row wrap">
            {entryButtons(selectedFile.path)}
            {graph.selected.test && (
              <button disabled={busy} onClick={onTest}>
                运行测试
              </button>
            )}
          </div>
        )}
        {single && graph.diagnostics.length > 0 && (
          <p className="warn">{graph.diagnostics.join("；")}</p>
        )}
        {!selectedFile.hasProject && (
          <p className="warn">子目录片段可能依赖父目录上下文。</p>
        )}
        {blocked && (
          <p className="warn">{selectedFile.diagnostics.join("；")}</p>
        )}
        {shared && <p>生成与测试共享此文件。</p>}
        <SectionTitle
          icon="symbol-class"
          title="构建目标"
          count={selectedFile.targets.length}
        />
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
        <SectionTitle icon="link" title="链接声明" count={links.length} />
        {!links.length && <p>此文件没有本地 target_link_libraries 声明。</p>}
        {links.length > 0 && (
          <div className="file-section-card">
            {links.map((link, i) => (
              <div className="file-link-row" key={link.target + i}>
                <b>{link.target}</b>
                <i aria-hidden className="codicon codicon-arrow-right" />
                <div className="row wrap">
                  {link.libs.map((lib, j) => (
                    <span className="file-library" key={j}>
                      {lib}
                      {!link.condition &&
                        remove(link.target, lib, "removeLink")}
                    </span>
                  ))}
                </div>
                {link.condition && (
                  <code className="block">{link.condition}</code>
                )}
              </div>
            ))}
          </div>
        )}
        {editable && editableTargets.length > 0 && (
          <LocalEditForm
            key={selectedFile.path}
            busy={busy}
            file={selectedFile.path}
            targets={editableTargets}
            linkTargets={fileTargets}
            instantLink={instantLink}
            response={response}
            onEdit={onLocalEdit}
          />
        )}
        {selectedFile.conditions.length > 0 && (
          <>
            <SectionTitle
              icon="git-branch"
              title="可能的分支"
              count={selectedFile.conditions.length}
            />
            <div className="file-section-card file-conditions">
              {selectedFile.conditions.map((c, i) => (
                <code className="block" key={i}>
                  {c}
                </code>
              ))}
            </div>
          </>
        )}
      </section>
    )
  }
  return (
    <GraphOverview
      graph={graph}
      root={project.root}
      busy={busy}
      onSelect={onSelect}
      onOpen={onOpen}
      onTest={onTest}
      tree={globalTree}
    />
  )
}

function LocalEditForm({
  busy,
  file,
  targets,
  linkTargets,
  instantLink,
  response,
  onEdit,
}: {
  busy: boolean
  file: string
  targets: string[]
  linkTargets: string[]
  instantLink: boolean
  response?: { target: string; error?: string }
  onEdit: (file: string, edit: LocalEdit) => void
}) {
  const [selected, setTarget] = React.useState(targets[0])
  const target = targets.includes(selected) ? selected : targets[0]
  const [values, setValues] = React.useState({
    addSource: "",
    addInclude: "",
    addLink: "",
  })
  React.useEffect(() => {
    if (response && response.target === target && !response.error)
      setValues((old) => ({ ...old, addLink: "" }))
  }, [response])
  const fields = [
    ["addSource", "源文件", "相对路径，如 src/a.cpp"],
    ["addInclude", "头文件目录", "相对路径，如 include"],
    ["addLink", "链接", "库名或导入目标，如 fmt、fmt::fmt"],
  ] as const
  return (
    <>
      <SectionTitle
        icon="edit"
        title="局部修改"
        count={targets.length}
        hint="可编辑目标数"
      />
      <div className="file-section-card local-edit">
        <div className="edit-target">
          <span>目标</span>
          <Picker
            label="目标"
            value={target}
            items={targets}
            disabled={busy}
            onChange={setTarget}
          />
        </div>
        {fields.map(([op, label, placeholder]) => {
          if (op === "addLink" && !linkTargets.includes(target))
            return (
              <p key={op} className="warn">
                此目标未参与当前生成或无法安全追加依赖，请检查生成入口及条件声明。
              </p>
            )
          const value = values[op].trim()
          return (
            <div key={op} className="edit-field">
              <input
                placeholder={placeholder}
                aria-label={label}
                value={values[op]}
                disabled={busy}
                onChange={(e) => setValues({ ...values, [op]: e.target.value })}
              />
              <button
                type="button"
                disabled={busy || !value || !target}
                onClick={() => {
                  onEdit(file, { op, target, value })
                  if (op !== "addLink") setValues({ ...values, [op]: "" })
                }}
              >
                <i aria-hidden className="codicon codicon-add" />
                {op === "addLink"
                  ? instantLink
                    ? "安装并链接"
                    : "加入草稿"
                  : "添加" + label}
              </button>
            </div>
          )
        })}
        {response?.target === target && response.error && (
          <p role="alert" className="warn">
            {response.error}
          </p>
        )}
      </div>
    </>
  )
}
