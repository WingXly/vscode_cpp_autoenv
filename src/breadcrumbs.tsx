import {
  lists,
  sections,
  type Navigation,
  type Route,
  type Section,
  type PackageList,
} from "./navigation"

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
  return (
    <>
      {arrow}
      <select
        aria-label="切换页面"
        value={route.tab}
        onChange={(e) => visit({ tab: e.target.value as Route["tab"] })}
      >
        <option value="project">工程配置</option>
        {nav.mode === "CMake" && <option value="cmake">CMake 工程结构</option>}
        <option value="packages">包管理器</option>
        <option value="tools">检查工具链</option>
        <option value="extensions">管理配套扩展</option>
      </select>
      {route.tab === "cmake" && nav.targets.length > 0 && (
        <>
          {arrow}
          <select
            aria-label="工程目标"
            value={route.target ?? ""}
            onChange={(e) =>
              visit({ tab: "cmake", target: e.target.value || undefined })
            }
          >
            <option value="">全部目标</option>
            {nav.targets.map((t) => (
              <option key={t.name}>{t.name}</option>
            ))}
          </select>
          {route.target && (
            <>
              {arrow}
              <select
                aria-label="目标属性"
                value={route.section ?? ""}
                onChange={(e) =>
                  visit({
                    ...route,
                    section: (e.target.value as Section) || undefined,
                  })
                }
              >
                <option value="">全部属性</option>
                {Object.entries(sections).map(([key, label]) => (
                  <option value={key} key={key}>
                    {label}
                  </option>
                ))}
              </select>
            </>
          )}
        </>
      )}
      {route.tab === "packages" && (
        <>
          {arrow}
          <select
            aria-label="依赖分类"
            value={route.list}
            onChange={(e) =>
              visit({ ...route, list: e.target.value as PackageList })
            }
          >
            {Object.entries(lists)
              .filter(([key]) => key !== "dependencies" || nav.mode === "CMake")
              .map(([key, label]) => (
                <option value={key} key={key}>
                  {label}
                </option>
              ))}
          </select>
        </>
      )}
    </>
  )
}
