import type { CmakeModel, CmakeTarget } from "./cmake"

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function selected(model: CmakeModel, linkTarget: string): CmakeTarget[] {
  if (!linkTarget) return model.targets
  const target = model.targets.find((t) => t.name === linkTarget)
  if (!target) throw Error("链接目标不存在：" + linkTarget)
  return [target]
}

function mapping(value: string) {
  const parts = value.trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return null
  const [pkg, ...libs] = parts
  if (
    !/^[\w.+-]+$/.test(pkg) ||
    !libs.length ||
    libs.some((s) => !/^[\w.:+-]+$/.test(s))
  )
    throw Error("链接格式应为「包名 目标名」，如 fmt fmt::fmt")
  return { pkg, libs }
}

function addLinks(model: CmakeModel, linkTarget: string, values: string[]) {
  for (const target of selected(model, linkTarget)) {
    for (const value of values)
      if (!target.links.some((x) => x.value === value))
        target.links.push({ scope: "PRIVATE", value })
  }
}

function removeLinks(model: CmakeModel, values: string[]) {
  for (const target of model.targets)
    target.links = target.links.filter(
      (x) => x.dynamic || !values.includes(x.value),
    )
}

function nextPrefix(model: CmakeModel) {
  const used = new Set(model.pkgConfig.map((x) => x.prefix))
  let index = 0
  while (used.has("CPPPLUS_" + index)) index++
  return "CPPPLUS_" + index
}

export function addVcpkgDependency(
  model: CmakeModel,
  mappingText: string,
  linkTarget: string,
) {
  const next = copy(model)
  const parsed = mapping(mappingText)
  if (!parsed) return next
  if (!next.packages.some((x) => x.name === parsed.pkg))
    next.packages.push({
      name: parsed.pkg,
      args: ["REQUIRED"],
      required: true,
    })
  addLinks(next, linkTarget, parsed.libs)
  return next
}

export function removeVcpkgDependency(
  model: CmakeModel,
  mappingText: string,
) {
  const next = copy(model)
  const parsed = mapping(mappingText)
  if (!parsed) return next
  const hadLinks = next.targets.some((target) =>
    target.links.some((x) => parsed.libs.includes(x.value)),
  )
  removeLinks(next, parsed.libs)
  const namespaces = new Set(
    [parsed.pkg, ...parsed.libs].map((lib) => lib.split("::")[0] + "::"),
  )
  const remaining = next.targets
    .flatMap((t) => t.links)
    .find((link) =>
      [...namespaces].some((prefix) => link.value.startsWith(prefix)),
    )
  if (remaining)
    throw Error(
      "仍在使用 " +
        remaining.value +
        "，请先调整链接目标后再移除 " +
        parsed.pkg,
    )
  // 只有在确实匹配并移除了该映射的链接时才删除 find_package；
  // 映射被改写或链接名不同的时候宁可留下包声明，也不能留下悬空链接。
  if (hadLinks)
    next.packages = next.packages.filter((x) => x.name !== parsed.pkg)
  return next
}

export function addPkgConfigDependency(
  model: CmakeModel,
  moduleName: string,
  linkTarget: string,
) {
  const name = moduleName.trim()
  if (!/^[\w.+-]+$/.test(name)) throw Error("无效 pkg-config 名称 " + name)
  const next = copy(model)
  if (next.pkgConfig.some((x) => x.modules.some((m) => m.value === name)))
    return next
  const prefix = nextPrefix(next)
  next.pkgConfig.push({ prefix, modules: [{ value: name }] })
  if (!next.packages.some((x) => x.name === "PkgConfig"))
    next.packages.push({
      name: "PkgConfig",
      args: ["REQUIRED"],
      required: true,
    })
  addLinks(next, linkTarget, ["PkgConfig::" + prefix])
  return next
}

export function removePkgConfigDependency(model: CmakeModel, name: string) {
  const next = copy(model)
  const removedPrefixes: string[] = []
  next.pkgConfig = next.pkgConfig.filter((entry) => {
    entry.modules = entry.modules.filter((x) => x.value !== name)
    if (!entry.modules.length) {
      removedPrefixes.push(entry.prefix)
      return false
    }
    return true
  })
  if (removedPrefixes.length)
    removeLinks(
      next,
      removedPrefixes.map((prefix) => "PkgConfig::" + prefix),
    )
  return next
}
