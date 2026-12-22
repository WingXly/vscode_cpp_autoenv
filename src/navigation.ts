export const toolCommands = [
  { id: "open", icon: "layout", label: "打开开发面板" },
  { id: "verify", icon: "pulse", label: "诊断当前项目" },
  { id: "batch", icon: "files", label: "批量配置子项目" },
  { id: "undo", icon: "discard", label: "回滚上次配置" },
  { id: "tools", icon: "tools", label: "检查工具链" },
  { id: "extensions", icon: "extensions", label: "管理配套扩展" },
]
export const sections = {
  sources: "源文件",
  includes: "头文件目录",
  links: "链接依赖",
} as const
export const lists = {
  dependencies: "项目依赖",
  installed: "已安装的包",
  search: "搜索依赖",
} as const
export type Section = keyof typeof sections
export type PackageList = keyof typeof lists
export type Route = {
  tab: "project" | "cmake" | "packages" | "tools" | "extensions"
  target?: string
  section?: Section
  list?: PackageList
}
export type Navigation = {
  root: string
  mode: string
  targets: ({ name: string } & Record<Section, number>)[]
  dependencies?: number
  installed?: number
  editable: boolean
  linkEditable: boolean
}

// Resolve stale selections after rescanning, changing build mode or renaming a target.
export function resolveRoute(route: Route, nav: Navigation): Route {
  if (route.tab === "cmake") {
    if (nav.mode !== "CMake") return { tab: "project" }
    if (
      route.target !== undefined &&
      !nav.targets.some((t) => t.name === route.target)
    )
      return { tab: "cmake" }
  }
  if (route.tab === "packages") {
    const list = route.list
    if (!list || (list === "dependencies" && nav.mode !== "CMake"))
      return {
        tab: "packages",
        list: nav.mode === "CMake" ? "dependencies" : "installed",
      }
  }
  return route
}

export type Entry = {
  label: string
  icon: string
  route: Route
  count?: number
  children?: Entry[]
  context?: string
}

export function navigationEntries(nav: Navigation): Entry[] {
  const items: Entry[] = [
    { label: "工程配置", icon: "settings-gear", route: { tab: "project" } },
  ]
  if (nav.mode === "CMake") {
    items.push({
      label: "CMake 工程结构",
      icon: "type-hierarchy",
      route: { tab: "cmake" },
      children: nav.targets.map((t) => ({
        label: t.name,
        icon: "symbol-class",
        route: { tab: "cmake", target: t.name },
        context: nav.editable
          ? "managedTarget"
          : nav.linkEditable
            ? "linkTarget"
            : undefined,
        children: (Object.keys(sections) as Section[]).map((section) => ({
          label: sections[section],
          icon: { sources: "file-code", includes: "folder", links: "link" }[
            section
          ],
          route: { tab: "cmake", target: t.name, section },
          count: t[section],
          context: (section === "links" ? nav.linkEditable : nav.editable)
            ? "addEntry"
            : undefined,
        })),
      })),
    })
  }
  items.push({
    label: "包管理器",
    icon: "package",
    route: { tab: "packages" },
    children: (Object.keys(lists) as PackageList[])
      .filter((list) => list !== "dependencies" || nav.mode === "CMake")
      .map((list) => ({
        label: lists[list],
        route: { tab: "packages", list },
        icon: {
          dependencies: "checklist",
          installed: "library",
          search: "search",
        }[list],
        count: list === "search" ? undefined : nav[list],
      })),
  })
  return items
}
