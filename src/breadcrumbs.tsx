import {
  sections,
  type Navigation,
  type Route,
  type Section,
} from "./navigation"
import { Picker } from "./controls"

function FilePath({ path }: { path: string }) {
  const split = path.indexOf("/") + 1
  return (
    <span className="crumb-path" title={path}>
      <i aria-hidden className="codicon codicon-file-code" />
      {split > 0 && <span>{path.slice(0, split)}</span>}
      <span dir="rtl">
        <bdi>{path.slice(split)}</bdi>
      </span>
    </span>
  )
}

export function Breadcrumbs({
  nav,
  route,
  visit,
}: {
  nav: Navigation
  route: Route
  visit: (route: Route) => void
}) {
  const arrow = <i aria-hidden className="codicon codicon-chevron-right" />
  const files = nav.files
  const file = route.file ?? (files?.length === 1 ? files[0] : undefined)
  return (
    <>
      {arrow}
      <Picker
        label="切换页面"
        value={route.tab}
        items={[
          ["project", "工程配置"],
          ["packages", "项目依赖"],
          ["tools", "检查工具链"],
          ["extensions", "管理配套扩展"],
          ...(nav.mode === "CMake" ? [["cmake", "CMake 工程结构"]] : []),
        ]}
        onChange={(tab) => visit({ tab: tab as Route["tab"] })}
      />
      {route.tab === "cmake" && files && file && (
        <span className="file-crumb">
          {arrow}
          {files.length === 1 ? (
            <FilePath path={file} />
          ) : (
            <Picker
              label="切换 CMakeLists.txt"
              value={file}
              display={<FilePath path={file} />}
              items={files}
              onChange={(path) => visit({ tab: "cmake", file: path })}
            />
          )}
        </span>
      )}
      {route.tab === "cmake" && !files?.length && nav.targets.length > 0 && (
        <>
          {arrow}
          <Picker
            label="工程目标"
            value={route.target ?? ""}
            items={[["", "全部目标"], ...nav.targets.map((t) => t.name)]}
            onChange={(target) =>
              visit({ tab: "cmake", target: target || undefined })
            }
          />
          {route.target && (
            <>
              {arrow}
              <Picker
                label="目标属性"
                value={route.section ?? ""}
                items={[["", "全部属性"], ...Object.entries(sections)]}
                onChange={(section) =>
                  visit({
                    ...route,
                    section: (section as Section) || undefined,
                  })
                }
              />
            </>
          )}
        </>
      )}
    </>
  )
}
