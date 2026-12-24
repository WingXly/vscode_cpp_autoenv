import React from "react"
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
  route,
  busy,
  onSelect,
  onAuthorize,
  onOpen,
  onLocalEdit,
}: {
  project: Project
  route: Route
  busy: boolean
  onSelect: (role: "build" | "test", file: string | null) => void
  onAuthorize: (file: string, authorized: boolean) => void
  onOpen: (file: string) => void
  onLocalEdit: (file: string, edit: LocalEdit) => void
}) {
  const graph = project.cmakeGraph
  const files = graph?.files ?? []
  const file = route.file
  if (!graph) return null
  const selectedFile = files.find((f) => f.path === file)
  const nodes = new Map(graph.nodes.map((n) => [n.path, n]))
  const roleLabel = (path: string) => {
    const n = nodes.get(path)
    if (!n) return []
    return [
      n.build ? `生成:${roleText[n.build]}` : "",
      n.test ? `测试:${roleText[n.test]}` : "",
    ].filter(Boolean)
  }
  if (selectedFile) {
    const authorized = graph.ownedFiles.includes(selectedFile.path)
    return (
      <section className="cmake-graph">
        <div className="config-heading">
          <h2>
            <button className="link" onClick={() => onOpen("")}>
              ← CMakeLists 关系图
            </button>
            {" / "}
            {selectedFile.path}
          </h2>
        </div>
        <div className="row wrap">
          {selectedFile.hasProject ? (
            <span className="badge good">独立项目候选</span>
          ) : (
            <span className="badge warn">子目录片段：可能依赖父目录上下文</span>
          )}
          {roleLabel(selectedFile.path).map((label) => (
            <span className="badge" key={label}>{label}</span>
          ))}
          <span className="spacer" />
          <button
            className={authorized ? "warn" : "primary"}
            disabled={busy}
            onClick={() => onAuthorize(selectedFile.path, !authorized)}
          >
            {authorized ? "取消文件托管授权" : "授权修改此文件"}
          </button>
        </div>
        <p>
          {authorized
            ? "此文件已授权局部修改。只允许对唯一目标命令做不改变其他分支的局部插入/删除。"
            : "只读查看此文件的本地声明。授权不会自动格式化或重写整份文件。"}
        </p>
        {selectedFile.diagnostics.length > 0 && (
          <p className="warn">{selectedFile.diagnostics.join("；")}</p>
        )}
        <h3>目标</h3>
        {!selectedFile.targets.length && <p>此文件没有本地声明的可执行文件或库目标。</p>}
        {selectedFile.targets.map((t, i) => (
          <div className="item wrap" key={t.name + i}>
            <b>{t.name}</b>
            <span className="muted">{t.type}</span>
            {t.condition && <span className="path">{t.condition}</span>}
          </div>
        ))}
        <h3>链接声明</h3>
        {!selectedFile.links.length && <p>此文件没有本地 target_link_libraries 声明。</p>}
        {selectedFile.links.map((link, i) => (
          <div className="item wrap" key={link.target + i}>
            <b>{link.target}</b>
            <span>{link.libs.join(" ")}</span>
            {link.condition && <span className="path">{link.condition}</span>}
            {authorized &&
              link.libs
                .filter((lib) => !/\$\{|\$</.test(lib))
                .map((lib) => (
                  <button
                    key={lib}
                    disabled={busy}
                    onClick={() =>
                      onLocalEdit(selectedFile.path, {
                        op: "removeLink",
                        target: link.target,
                        value: lib,
                      })
                    }
                  >
                    删除 {lib}
                  </button>
                ))}
          </div>
        ))}
        {authorized && selectedFile.targets.length > 0 && (
          <LocalEditForm busy={busy} file={selectedFile.path} targets={selectedFile.targets.map((t) => t.name)} onEdit={onLocalEdit} />
        )}
        {selectedFile.conditions.length > 0 && (
          <>
            <h3>条件分支</h3>
            {selectedFile.conditions.map((c, i) => (
              <code className="block" key={i}>{c}</code>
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
        <span className="muted">
          {files.length} 个文件 · 最多一个生成入口和一个测试入口
        </span>
      </div>
      {graph.diagnostics.length > 0 && (
        <p className="warn">{graph.diagnostics.join("；")}</p>
      )}
      <p>
        这里只展示目录调用关系：实线为启用，未启用/待确定边会标明状态。
        选择入口不会执行 CMake，也不会自动修改文件。
      </p>
      <div className="item wrap">
        <b>生成入口</b>
        <span>{graph.selected.build ?? "未选择"}</span>
        <b>测试入口</b>
        <span>{graph.selected.test ?? "未选择"}</span>
      </div>
      <h3>目录调用边</h3>
      {!graph.edges.length && <p>当前没有从入口可达的目录调用边。</p>}
      {graph.edges.map((edge, i) => (
        <div className={"edge " + edge.status} key={i}>
          <span>{edge.role === "build" ? "生成" : "测试"}</span>
          <b>{edge.from}</b>
          <span>→</span>
          <button className="link" onClick={() => onOpen(edge.to)}>{edge.to}</button>
          <span className="muted">
            {roleText[edge.status]} · 第 {edge.line} 行
          </span>
          {edge.condition && <code>{edge.condition}</code>}
        </div>
      ))}
      <h3>全部 CMakeLists.txt</h3>
      <p className="muted">
        标记“独立项目候选”的文件自身包含 project()；子目录片段也可手动设为入口，
        但可能需要父目录上下文。无效入口会在重新检测后提示重选，不会自动退回根目录。
      </p>
      {files.map((info) => {
        const roles = roleLabel(info.path)
        const isBuild = graph.selected.build === info.path
        const isTest = graph.selected.test === info.path
        return (
          <div className="item wrap" key={info.path}>
            <button className="link" onClick={() => onOpen(info.path)}>
              <b>{info.path}</b>
            </button>
            {info.hasProject && <span className="badge good">独立项目候选</span>}
            {info.targets.length === 0 && <span className="muted">无本地目标声明</span>}
            {roles.map((r) => <span className="badge" key={r}>{r}</span>)}
            <span className="spacer" />
            <button
              disabled={busy}
              onClick={() => onSelect("build", isBuild ? null : info.path)}
            >
              {isBuild ? "取消生成入口" : "用作生成"}
            </button>
            <button
              disabled={busy}
              onClick={() => onSelect("test", isTest ? null : info.path)}
            >
              {isTest ? "取消测试入口" : "用作测试"}
            </button>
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
              <option key={name} value={name}>{name}</option>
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
