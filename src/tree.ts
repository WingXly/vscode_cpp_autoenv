import type { CmakeTarget, CmakeScopedValue } from "./cmake"

export type FileEntry = { name: string; directory: boolean }
export type Folder = { entries?: FileEntry[]; error?: string }
// Count direct children before display filters or pagination are applied.
export function folderState(
  folder: Folder | undefined,
  relevant: boolean,
  manual?: boolean,
) {
  const candidate = manual ?? relevant
  const count = folder?.entries?.length
  const large = count !== undefined && count > 20
  return {
    load: candidate && !folder,
    open:
      manual ??
      (relevant && !large && (count !== undefined || !!folder?.error)),
    collapsedCount: large ? count : undefined,
  }
}
export type Branch = {
  name: string
  path: string
  directory: boolean
  owners: string[]
  children: Map<string, Branch>
}

export function localPath(root: string, value: string) {
  const path = value.startsWith(root + "/")
    ? value.slice(root.length + 1)
    : value === root
      ? "."
      : value
  if (!path || path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return
  const parts: string[] = []
  for (const part of path.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (!parts.pop()) return
    } else parts.push(part)
  }
  return parts.join("/") || "."
}

export function branch(name: string, path: string, directory: boolean): Branch {
  return { name, path, directory, owners: [], children: new Map() }
}

export type TreeTarget = Pick<CmakeTarget, "name" | "sources" | "includes" | "links" | "compileFeatures"> & { type: string }

// Graph commands are local to the declaring CMakeLists. Keep original values
// for edits and adapt only the read-only preview to workspace coordinates.
export function previewTargets(
  file: import("./cmakeGraph").CmakeFileInfo,
  resolved: CmakeTarget[] = [],
): TreeTarget[] {
  const dir = file.path.slice(0, file.path.lastIndexOf("/") + 1)
  function pathItem(raw: string): CmakeScopedValue {
    const path = raw.replace(/^\$\{CMAKE_CURRENT_(?:LIST|SOURCE)_DIR\}(?=\/|$)/, ".")
    const dynamic = /\$|;/.test(path)
    const value = dynamic || path.startsWith("/") ? raw : dir + path
    return { value, dynamic, scope: "PRIVATE" }
  }
  return file.targets.map(t => {
    // Prefer the original parser's resolved set()/list() paths where unambiguous.
    const matches = resolved.filter(r => r.name === t.name && r.type === t.type)
    if (!t.condition && matches.length === 1 && file.targets.filter(x => x.name === t.name).length === 1)
      return matches[0]
    return {
      name: t.name,
      type: t.type,
      sources: t.sources.map(pathItem),
      includes: t.includes.map(pathItem),
      links: file.links.filter(l => l.target === t.name).flatMap(l =>
        l.libs.map(value => ({ value, scope: "PRIVATE" as const }))),
      compileFeatures: [],
    }
  })
}

export function workspaceName(root: string) {
  // A remote Linux workspace may literally include a backslash in its name.
  const separator = /^(?:[a-z]:[\\/]|\\\\)/i.test(root) ? /[\\/]/ : "/"
  return root.split(separator).pop() || root
}

export function targetTree(root: string, targets: TreeTarget[]) {
  const tree = branch(workspaceName(root), ".", true)
  const outside = new Set<string>()
  for (const t of targets) {
    function add(item: CmakeScopedValue, directory: boolean) {
      const path = !item.dynamic && localPath(root, item.value)
      if (!path) {
        outside.add(item.value)
        return
      }
      let node = tree
      if (path !== ".")
        for (const name of path.split("/")) {
          const next = node.path === "." ? name : node.path + "/" + name
          if (!node.children.has(name))
            node.children.set(
              name,
              branch(name, next, next !== path || directory),
            )
          node = node.children.get(name)!
        }
      if (!node.owners.includes(t.name)) node.owners.push(t.name)
    }
    t.sources.forEach((x) => add(x, false))
    t.includes.forEach((x) => add(x, true))
  }
  return { tree, outside: [...outside] }
}

export function hiddenEntry(entry: FileEntry, path: string, build: string) {
  return (
    path === build ||
    (entry.directory
      ? /^(?:\.git|\.svn|\.hg|\.venv_cxx|\.cache|\.vscode|build(?:[-_].*)?|cmake-build-.*|out|bin|obj|dist|node_modules|vcpkg_installed|CMakeFiles)$/.test(
          entry.name,
        )
      : /^(?:CMakeCache\.txt|cmake_install\.cmake|compile_commands\.json|build\.ninja|\.ninja_.*)$|\.(?:o|a|so|obj|exe|dll)$/.test(
          entry.name,
        ))
  )
}

export function togglePath(
  root: string,
  items: CmakeScopedValue[],
  path: string,
): CmakeScopedValue[] {
  const rest = items.filter(
    (x) => x.dynamic || localPath(root, x.value) !== path,
  )
  return rest.length === items.length
    ? [...items, { scope: "PRIVATE", value: path }]
    : rest
}

export function executable(
  name: string,
  entry: string,
  standard: string,
  targets: CmakeTarget[],
): CmakeTarget {
  if (
    !/^[a-zA-Z0-9_][\w.+-]*$/.test(name) ||
    /^(all|clean|help|install|test|package|edit_cache|rebuild_cache|uninstall|package_source)$/.test(
      name,
    )
  )
    throw Error("请输入有效的 CMake 目标名称，避免使用保留名称。")
  if (targets.some((t) => t.name === name)) throw Error("该目标名称已存在。")
  if (!entry || /[;\r\n$]/.test(entry)) throw Error("请选择有效的入口文件。")
  return {
    name,
    type: "EXECUTABLE",
    sources: [{ scope: "PRIVATE", value: entry }],
    includes: [],
    links: [],
    compileFeatures: standard
      ? [{ scope: "PRIVATE", value: "cxx_std_" + standard }]
      : [],
    defines: [],
    compileOptions: [],
    linkOptions: [],
  }
}
