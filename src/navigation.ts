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
export type Section = keyof typeof sections
export type Route = {
  tab: "project" | "cmake" | "packages" | "tools" | "extensions"
  target?: string
  section?: Section
  /** A CMakeLists.txt path relative to the workspace root. */
  file?: string
}
export type Navigation = {
  root: string
  mode: string
  targets: ({ name: string } & Record<Section, number>)[]
  /** Selected entry files shown as the second-level sidebar items. */
  entries?: { path: string; role: "build" | "test" | "both" }[]
  /** All CMakeLists files known to the graph view. */
  files?: string[]
  dependencies?: number
  editable: boolean
  linkEditable: boolean
}

// Resolve stale selections after rescanning, changing build mode or renaming a target.
export function resolveRoute(route: Route, nav: Navigation): Route {
  if (route.tab === "cmake") {
    if (nav.mode !== "CMake") return { tab: "project" }
    if (
      route.file !== undefined &&
      !nav.files?.includes(route.file) &&
      !nav.entries?.some((e) => e.path === route.file)
    )
      return { tab: "cmake" }
    if (
      route.target !== undefined &&
      !nav.targets.some((t) => t.name === route.target)
    )
      return { tab: "cmake" }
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
    {
      label: "项目依赖",
      icon: "package",
      route: { tab: "packages" },
      count: nav.mode === "CMake" ? nav.dependencies : undefined,
    },
  ]
  if (nav.mode === "CMake") {
    const entries = nav.entries?.map((entry) => ({
      label:
        (entry.role === "both"
          ? "生成 / 测试"
          : entry.role === "build"
            ? "生成"
            : "测试") +
        " · " +
        entry.path,
      icon: "file-code",
      route: { tab: "cmake" as const, file: entry.path },
    }))
    items.push({
      label: "CMake 工程结构",
      context: nav.files?.length ? "cmakeGraph" : undefined,
      icon: "type-hierarchy",
      route: { tab: "cmake" },
      children: nav.entries
        ? entries
        : nav.targets.map((t) => ({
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
  return items
}
