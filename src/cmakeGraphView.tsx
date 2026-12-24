import { GraphOverview } from "./graphOverview"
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
        <span className="codicon codicon-type-hierarchy" /> 全局文件树
      </button>
      {global && (
        <Modal title="全局文件树" onDismiss={() => showGlobal(false)}>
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
          <h2 className="graph-file-path" title={selectedFile.path}>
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
            <h3>可能的分支</h3>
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
