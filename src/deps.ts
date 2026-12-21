import type { LinkChoice } from "./model"
import type { CmakeModel, CmakeTarget } from "./cmake"

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function selected(model: CmakeModel, linkTarget: string): CmakeTarget[] {
  if (!linkTarget) return model.targets
  const target = model.targets.find((t) => t.name === linkTarget)
  if (!target) throw Error("链接目标不存在：" + linkTarget)
  return [target]
}

export function mapping(value: string) {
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

/** The project model is authoritative for managed projects, including manual edits. */
export function linkedTargets(model: CmakeModel, libs: string[]): LinkChoice[] {
  return model.targets.flatMap((t) => {
    const matches=t.links.filter(l=>!l.dynamic&&libs.includes(l.value))
    if(!matches.length)return []
    const subset=[...new Set(matches.map(l=>l.value))]
    return [{target:t.name,scope:matches[0].scope,...(subset.length<libs.length?{libs:subset}:{})}]
  })
}

function assignTargets(
  model: CmakeModel,
  libs: string[],
  choices: LinkChoice[],
  preserve = false,
) {
  for (const { target, scope } of choices) {
    if (!["PUBLIC", "PRIVATE", "INTERFACE"].includes(scope))
      throw Error("无效链接作用域")
    if (!target || !model.targets.some((t) => t.name === target))
      throw Error("链接目标不存在：" + target)
  }
  for (const t of model.targets) {
    const choice = choices.find((c) => c.target === t.name)
    if (!choice) {
      t.links = t.links.filter((l) => l.dynamic || !libs.includes(l.value))
      continue
    }
    // Do not expand unchanged partial or mixed-scope imports on another target.
    const existing=t.links.filter(l=>!l.dynamic&&libs.includes(l.value))
    if(preserve && existing[0]?.scope===choice.scope)continue
    const requested=choice.libs??(preserve&&existing.length?existing.map(l=>l.value):libs)
    for (const lib of libs) {
      if (!requested.includes(lib)) continue
      const matches = t.links.filter((l) => !l.dynamic && l.value === lib)
      if (!matches.length) t.links.push({ value: lib, scope: choice.scope })
      else for (const l of matches) l.scope = choice.scope
    }
  }
}

export function boostComponents(spec: ReturnType<typeof mapping>) {
  return spec?.pkg === "Boost"
    ? spec.libs
        .flatMap((lib) => lib.match(/^Boost::(\w+)$/)?.[1] ?? [])
        .filter((c) => !["boost", "headers"].includes(c))
    : []
}
export function declaresPackage(model: CmakeModel, spec: ReturnType<typeof mapping>) {
  const components = boostComponents(spec)
  return model.packages.some(
    (pkg) => pkg.name === spec?.pkg &&
      (!components.length || components.some((c) => pkg.args.includes(c))),
  )
}
function missingComponents(model:CmakeModel,spec:ReturnType<typeof mapping>){
  return boostComponents(spec).filter(c=>!model.packages.some(p=>p.name==="Boost"&&p.args.includes(c)))
}
function protectedDeclaration(pkg:CmakeModel["packages"][number], original:CmakeModel["packages"]){
  return original.some(x=>x.name===pkg.name&&JSON.stringify(x.args)===JSON.stringify(pkg.args))
}
function dropComponents(model: CmakeModel, components: string[],original:CmakeModel["packages"]) {
  if (!components.length) return
  model.packages = model.packages.filter((pkg) => {
    if (
      protectedDeclaration(pkg,original) || pkg.name !== "Boost" ||
      pkg.args[0] !== "REQUIRED" ||
      pkg.args[1] !== "COMPONENTS" ||
      !pkg.args.slice(2).every((c) => /^[a-z0-9_]+$/.test(c))
    )
      return true
    pkg.args = pkg.args.filter((c) => !components.includes(c))
    return pkg.args.length > 2
  })
}

export function setPackageTargets(
  model: CmakeModel,
  previous: string,
  value: string,
  choices: LinkChoice[],
  protectedPackages: CmakeModel["packages"] = [],
) {
  const prior = mapping(previous)
  const current = mapping(value)
  if (choices.length && !current) throw Error("请填写 CMake 包名和导入目标")
  const next = copy(model)
  if (prior) {
    const obsolete = prior.libs.filter(
      (lib) => !choices.length || !current?.libs.includes(lib),
    )
    removeLinks(next, obsolete)
    dropComponents(next, boostComponents({ ...prior, libs: obsolete }),protectedPackages)
    if (!choices.length || current?.pkg !== prior.pkg) {
      const prefixes = [
        prior.pkg,
        ...prior.libs.map((lib) => lib.split("::")[0]),
      ].map((x) => x + "::")
      if (
        !next.targets.some((t) =>
          t.links.some(
            (l) =>
              !(
                choices.length &&
                !l.dynamic &&
                current?.libs.includes(l.value)
              ) && prefixes.some((prefix) => l.value.startsWith(prefix)),
          ),
        )
      )
        next.packages = next.packages.filter(
          (pkg) => protectedDeclaration(pkg,protectedPackages) || pkg.name !== prior.pkg || pkg.args.join(" ") !== "REQUIRED",
        )
    }
  }
  if (current && choices.length) {
    const components = missingComponents(next,current)
    if (components.length) {
      const pkg = next.packages.find(
        (p) =>
          p.name === "Boost" &&
          !protectedDeclaration(p,protectedPackages) &&
          p.args[0] === "REQUIRED" &&
          p.args[1] === "COMPONENTS" &&
          p.args.slice(2).every((c) => /^[a-z0-9_]+$/.test(c)),
      )
      if (pkg) pkg.args.push(...components)
      else
        next.packages.push({
          name: "Boost",
          args: ["REQUIRED", "COMPONENTS", ...components],
          required: true,
        })
    } else if (!next.packages.some((p) => p.name === current.pkg))
      next.packages.push({
        name: current.pkg,
        args: ["REQUIRED"],
        required: true,
      })
    assignTargets(next, current.libs, choices, previous.trim() === value.trim())
  }
  return next
}

/** For unmanaged projects emit additions only, never replace existing declarations. */
export function linkSnippet(
  model: CmakeModel,
  module: string,
  text: string,
  choices: LinkChoice[],
) {
  const lines: string[] = []
  let libs: string[]
  if (module) {
    if (!/^[\w.+-]+$/.test(module)) throw Error("无效模块名")
    const entry = model.pkgConfig.find(
      (e) => e.modules.length === 1 && e.modules[0].value === module,
    )
    const prefix = entry?.prefix ?? nextPrefix(model)
    if (!entry) {
      if (!model.packages.some((x) => x.name === "PkgConfig"))
        lines.push("find_package(PkgConfig REQUIRED)")
      lines.push(
        "pkg_check_modules(" +
          prefix +
          " REQUIRED IMPORTED_TARGET " +
          module +
          ")",
      )
    }
    libs = ["PkgConfig::" + prefix]
  } else {
    const m = mapping(text)
    if (!m) throw Error("请填写 CMake 包名和导入目标")
    const missing=missingComponents(model,m)
    if (missing.length || !model.packages.some((x) => x.name === m.pkg))
      lines.push(
        "find_package(" +
          m.pkg +
          " REQUIRED" +
          (missing.length
            ? " COMPONENTS " + missing.join(" ")
            : "") +
          ")",
      )
    libs = m.libs
  }
  for (const c of choices) {
    const t = model.targets.find((t) => t.name === c.target)
    if (!t || !/^[\w.+-]+$/.test(t.name))
      throw Error("请在原工程手动选择链接目标")
    const extra = libs.filter((lib) => (!c.libs||c.libs.includes(lib))&&!t.links.some((x) => x.value === lib))
    if (extra.length)
      lines.push(
        "target_link_libraries(" +
          t.name +
          " " +
          c.scope +
          " " +
          extra.join(" ") +
          ")",
      )
  }
  return lines.join("\n")
}

export function setModuleTargets(
  model: CmakeModel,
  name: string,
  choices: LinkChoice[],
) {
  const entries = model.pkgConfig.filter((x) =>
    x.modules.some((m) => m.value === name),
  )
  if (!choices.length) return removePkgConfigDependency(model, name)
  if (entries.length > 1 || entries.some((e) => e.modules.length !== 1))
    throw Error("此模块与其他模块共用导入目标，请在 CMake 工程结构中管理")
  const next = entries.length
    ? copy(model)
    : addPkgConfigDependency(model, name, choices[0].target)
  const prefix = next.pkgConfig.find((x) =>
    x.modules.some((m) => m.value === name),
  )!.prefix
  assignTargets(next, ["PkgConfig::" + prefix], choices, entries.length > 0)
  return next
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
  managedMapping = false,
  protectedPackages:CmakeModel["packages"]=[],
) {
  const next = copy(model)
  const parsed = mapping(mappingText)
  if (!parsed) return next
  const hadLinks = next.targets.some((target) =>
    target.links.some((x) => parsed.libs.includes(x.value)),
  )
  removeLinks(next, parsed.libs)
  const components = boostComponents(parsed)
  if (components.length) {
    if (hadLinks || managedMapping) dropComponents(next, components,protectedPackages)
    return next
  }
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
  // A recorded mapping may outlive its last link after a structure edit.
  // Keep versioned, component-specific or otherwise handwritten declarations.
  if (hadLinks || managedMapping)
    next.packages = next.packages.filter(
      (x) => protectedDeclaration(x,protectedPackages)||x.name !== parsed.pkg || x.args.join(" ") !== "REQUIRED",
    )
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
  if (!next.pkgConfig.length)
    next.packages = next.packages.filter(
      (pkg) => pkg.name !== "PkgConfig" || pkg.args.join(" ") !== "REQUIRED",
    )
  return next
}
