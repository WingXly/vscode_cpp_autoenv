import {
  CmakeModel,
  parseCmakeText,
  supportsLinkBlock,
  isManagedCmake,
} from "./cmake"

const start = "# cpp-plus dependencies begin"
const end = "# cpp-plus dependencies end"

function original(text: string) {
  const offset = text.indexOf(start)
  if (offset < 0) return text
  return text.slice(0, offset).replace(/\r?\n$/, "")
}

// Only a round-trippable suffix belongs to the extension. Never regenerate the
// handwritten prefix or adopt a section whose contents have been edited.
export function linkBase(text: string, current: CmakeModel) {
  const prefix = original(text)
  if (!prefix || isManagedCmake(text) || !supportsLinkBlock(prefix)) return
  const base = parseCmakeText(prefix)
  if (
    !base.targets.length ||
    base.targets.length !== current.targets.length ||
    current.files.length !== 1
  )
    return
  try {
    if (withLinkBlock(text, base, current) === text) return base
  } catch {}
}

function additions<T>(base: T[], next: T[]) {
  const delta = [...next]
  for (const x of base) {
    const i = delta.findIndex((y) => JSON.stringify(x) === JSON.stringify(y))
    if (i < 0) throw Error("不能从面板删除或修改手写的依赖声明")
    delta.splice(i, 1)
  }
  return delta
}

export function withLinkBlock(
  text: string,
  base: CmakeModel,
  current: CmakeModel,
) {
  const prefix = original(text)
  const lines: string[] = []
  const token = (s: string) => {
    if (!/^[a-zA-Z0-9_][\w.+:-]*$/.test(s))
      throw Error("不支持自动写入的 CMake 名称 " + s)
    return s
  }
  for (const dep of additions(base.packages, current.packages)) {
    if (
      dep.args.join(" ") !== "REQUIRED" &&
      !(
        dep.name === "Boost" &&
        dep.args[0] === "REQUIRED" &&
        dep.args[1] === "COMPONENTS"
      )
    )
      throw Error("请在原工程编辑复杂 find_package")
    lines.push(
      "find_package(" +
        token(dep.name) +
        " " +
        dep.args.map(token).join(" ") +
        ")",
    )
  }
  for (const entry of additions(base.pkgConfig, current.pkgConfig)) {
    lines.push(
      "pkg_check_modules(" +
        token(entry.prefix) +
        " REQUIRED IMPORTED_TARGET " +
        entry.modules.map((m) => token(m.value)).join(" ") +
        ")",
    )
  }
  for (const t of base.targets) {
    const next = current.targets.find((v) => v.name === t.name)
    if (!next) throw Error("工程目标已变化，请重新检测")
    for (const link of additions(t.links, next.links)) {
      if (
        !["PUBLIC", "PRIVATE", "INTERFACE"].includes(link.scope) ||
        link.dynamic
      )
        throw Error("无法自动写入此链接")
      lines.push(
        "target_link_libraries(" +
          token(t.name) +
          " " +
          link.scope +
          " " +
          token(link.value) +
          ")",
      )
    }
  }
  if (!lines.length) return prefix
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  return prefix + eol + [start, ...lines, end, ""].join(eol)
}
