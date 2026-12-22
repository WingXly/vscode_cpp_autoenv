import type { CmakeModel, CmakeScopedValue } from "./cmake"
import {
  declaresPackage,
  linkedTargets,
  mapping,
  setModuleTargets,
  setPackageTargets,
} from "./deps"
import { mappings, Options, Project, LinkChoice } from "./model"
import { assertSources, portForModule, systemMatch } from "./providers"
import { portRequirements } from "./platform"

export type DependencyEdit = { model: CmakeModel; options: Options }
export const mappingFor = (p: Project, o: Options, name: string) =>
  (Object.hasOwn(o.links, name) && o.links[name]) ||
  (Object.hasOwn(mappings, name) && mappings[name]) ||
  (p.packageHints &&
    Object.hasOwn(p.packageHints, name) &&
    p.packageHints[name]) ||
  ""

export function canRemovePort(p: Project, name: string) {
  return !p.existing || p.managed || !p.options.ports.includes(name) ||
    !!p.addedPorts?.includes(name)
}

export function withoutPort(p: Project, o: Options, name: string) {
  const ports = o.ports.filter((n) => n !== name)
  const links = { ...o.links }
  const linkChoices = { ...o.linkChoices }
  delete links[name]
  delete linkChoices[name]
  // Keep an existing manifest writable even when its last entry is removed.
  const useVcpkg = ports.length > 0 || p.options.useVcpkg || p.options.ports.length > 0
  return { ...o, ports, links, linkChoices, useVcpkg }
}

export function bindDependency(
  p: Project,
  { model, options: o }: DependencyEdit,
  system: boolean,
  name: string,
  value: string,
  choices: LinkChoice[],
) {
  const key = system ? "pkg:" + name : name
  const previous = system ? "" : mappingFor(p, o, name)
  const prior = mapping(previous)
  // A subset applies to the original mapping only, not to a replacement chosen by the user.
  if(!system&&prior&&choices.length&&prior.libs.join(" ")!==mapping(value)?.libs.join(" "))
    choices=choices.map(({target,scope})=>({target,scope}))
  const linkChoices = { ...o.linkChoices, [key]: choices }
  const active =
    prior &&
    (linkedTargets(model, prior.libs).length ||
      o.links[name] ||
      o.ports.includes(name))
      ? previous
      : ""
  const next = system
    ? setModuleTargets(model, name, choices)
    : setPackageTargets(model, active, value, choices, p.linkBase?.packages)
  let options = { ...o, linkChoices }
  if (system) {
    const original = p.linkBase?.pkgConfig.find((e) =>
      e.modules.some((m) => m.value === name),
    )
    if (!choices.length && original) next.pkgConfig.push(original)
    options.system =
      choices.length || original
        ? [...new Set([...o.system, name])]
        : o.system.filter((x) => x !== name)
  } else if (choices.length || o.ports.includes(name)) {
    options.useVcpkg = true
    options.ports = [...new Set([...o.ports, name])]
    options.links = { ...o.links, [name]: choices.length ? value : previous }
  }
  // Handwritten declarations remain owned by the author even after unlinking.
  if (p.linkBase) {
    for (const pkg of p.linkBase.packages)
      if (!next.packages.some((dep) => dep.name === pkg.name))
        next.packages.push(pkg)
  }
  // Undo a pending install together with its last link. Existing manifest
  // entries and installed packages require an explicit removal.
  if (
    !system && !choices.length && o.linkChoices?.[name]?.length &&
    !p.options.ports.includes(name) && !projectContext(p, o).installed.has(name) &&
    !declaresPackage(next, prior)
  ) options = withoutPort(p, options, name)
  assertSources(p.options, options)
  return { options, model: next }
}

function knownPort(p: Project, o: Options, input: string) {
  const all = new Set([
    ...o.ports,
    ...Object.keys(mappings),
    ...Object.keys(p.packageHints ?? {}),
  ])
  for (const name of all) {
    const text = mappingFor(p, o, name)
    let spec
    try {
      spec = mapping(text)
    } catch {
      continue
    }
    if (
      spec &&
      (name === input.toLowerCase() ||
        (spec.pkg === input && input !== "Boost") ||
        spec.libs.includes(input) ||
        (name.startsWith("boost-") &&
          name ===
            input
              .toLowerCase()
              .replace(/^boost::/, "boost-")
              .replaceAll("_", "-")))
    )
      return { name, text, spec }
  }
}
function moduleFor(model: CmakeModel, input: string) {
  return model.pkgConfig.find((e) => "PkgConfig::" + e.prefix === input)
    ?.modules[0]?.value
}
export const nativeLibs = new Set([
  "m",
  "dl",
  "rt",
  "pthread",
  "atomic",
  "stdc++",
  "c",
  "gcc",
  "resolv",
  "util",
  "stdc++fs",
])
function local(model: CmakeModel, s: string) {
  return nativeLibs.has(s) || model.targets.some((t) => t.name === s)
}

function projectContext(p: Project, o: Options) {
  const triplet =
    o.targetEnv === "native" ? p.dependencies?.native : o.vcpkgTriplet
  const installed = new Set(
    p.dependencies?.installed
      .filter((pkg) => pkg.triplet === triplet)
      .map((pkg) => pkg.name),
  )
  return { triplet, installed }
}

export function linkMessages(
  p: Project,
  o: Options,
  doc: CmakeModel,
  items: CmakeScopedValue[],
) {
  const { installed, triplet } = projectContext(p, o)
  const notices = new Map<string, string>()
  for (const item of items) {
    const s = item.value
    if (
      item.dynamic ||
      local(doc, s) ||
      s.startsWith("-") ||
      s.includes("/") ||
      s.startsWith("$")
    )
      continue
    const mod = moduleFor(doc, s)
    if (mod) {
      if (o.targetEnv === "native" && !p.availableModules?.includes(mod))
        notices.set(s, "未检测到系统模块 " + mod)
      continue
    }
    const port = knownPort(p, o, s)
    if (port) {
      if (!doc.packages.some((pkg) => pkg.name === port.spec.pkg))
        notices.set(s, "缺少 find_package(" + port.spec.pkg + ")")
      else if (o.ports.includes(port.name)) {
        if (
          triplet &&
          !portRequirements(
            p,
            port.name,
            triplet,
            p.dependencies?.host ?? triplet,
          ).required.includes(triplet)
        )
          notices.set(s, "当前平台不满足依赖条件")
        else if (!installed.has(port.name))
          notices.set(
            s,
            p.vcpkgCheck?.root === o.vcpkg && p.vcpkgCheck.state !== "ready"
              ? "尚未安装，请先检查 vcpkg 工具链"
              : p.hasPresets && !o.preset
                ? "尚未安装，请先启用受管预设"
                : "尚未安装，应用时自动安装",
          )
      } else if (
        !installed.has(port.name) &&
        !(
          o.targetEnv === "native" &&
          systemMatch(port.name, p.availableModules ?? [])
        )
      )
        notices.set(s, "未在项目或系统中检测到此依赖")
    } else if (!doc.packages.some((pkg) => s.startsWith(pkg.name + "::")))
      notices.set(s, "未识别的链接目标，请核对名称")
    else notices.set(s, "未识别的导入目标，请核对名称或用 CMake 验证")
  }
  return [...notices].map(([name, message]) => name + " · " + message)
}

// Resolve a whole edit on a copy. A bad token never leaves a partial manifest.
export function editLinks(
  p: Project,
  o: Options,
  doc: CmakeModel,
  target: string,
  links: CmakeScopedValue[],
  raw = false,
): DependencyEdit {
  const before = doc.targets.find((t) => t.name === target)
  if (!before) throw Error("链接目标不存在")
  const { triplet, installed } = projectContext(p, o)
  let state = { model: structuredClone(doc), options: { ...o } }
  const current = () => state.model.targets.find((t) => t.name === target)!
  const removed = before.links.filter(
    (l) => !links.some((x) => x.value === l.value),
  )
  current().links = links.filter((l) =>
    before.links.some((x) => x.value === l.value),
  )
  for (const l of removed) {
    if(l.dynamic||local(doc,l.value))continue
    const entry=doc.pkgConfig.find(e=>"PkgConfig::"+e.prefix===l.value)
    if(entry){
      if(linkedTargets(state.model,[l.value]).length||p.linkBase?.pkgConfig.some(e=>e.prefix===entry.prefix))continue
      // Remove this prefix only. Other prefixes can still use any of its modules.
      state.model.pkgConfig=state.model.pkgConfig.filter(e=>e.prefix!==entry.prefix)
      const stillUsed=new Set(state.model.pkgConfig.flatMap(e=>e.modules.map(m=>m.value)))
      const removedModules=entry.modules.filter(m=>!stillUsed.has(m.value)).map(m=>m.value)
      state.options.system=state.options.system.filter(m=>!removedModules.includes(m))
      state.options.linkChoices={...state.options.linkChoices}
      for(const m of removedModules)delete state.options.linkChoices["pkg:"+m]
      if(!state.model.pkgConfig.length&&!p.linkBase?.packages.some(pkg=>pkg.name==="PkgConfig"))
        state.model.packages=state.model.packages.filter(pkg=>pkg.name!=="PkgConfig"||pkg.args.join(" ")!=="REQUIRED")
      continue
    }
    const port = knownPort(p, o, l.value)
    if (port && state.options.ports.includes(port.name)) {
      const remaining = linkedTargets(state.model, port.spec.libs)
      if (!remaining.length) {
        state = bindDependency(p, state, false, port.name, port.text, [])
        // Removing the last CMake use also drops the direct manifest request.
        // Keep handwritten declarations and rules serving other platforms/tools.
        if (
          state.options.ports.includes(port.name) &&
          canRemovePort(p, port.name) &&
          !declaresPackage(state.model, port.spec) &&
          !p.portRules?.some(r => r.name === port.name && (r.host || r.platform))
        ) state.options = withoutPort(p, state.options, port.name)
      } else
        state.options.linkChoices = {
          ...state.options.linkChoices,
          [port.name]: remaining,
        }
    }else if(!linkedTargets(state.model,[l.value]).length){
      const pkg=l.value.split("::")[0]
      const previous=port?.text??(l.value.includes("::")&&doc.packages.some(x=>x.name===pkg)?pkg+" "+l.value:"")
      if(previous&&!linkedTargets(state.model,mapping(previous)!.libs).length)
        state.model=setPackageTargets(state.model,previous,"",[],p.linkBase?.packages)
    }
  }
  const added = links.slice(before.links.length)
  for (const l of added) {
    const input = l.value
    if (target === input) throw Error("目标不能链接自身")
    if (raw || local(doc, input)) {
      current().links.push(l)
      continue
    }
    if (!/^[\w.+:-]+$/.test(input))
      throw Error("无法识别 " + input + "，请检查链接名称")
    const port = knownPort(p, state.options, input)
    const mod =
      moduleFor(doc, input) ??
      (input.startsWith("PkgConfig::") ? input.slice(11) : input)
    const modules = p.availableModules ?? []
    const candidates = port
      ? modules.filter((m) => portForModule(m) === port.name)
      : []
    const systemName = modules.includes(mod)
      ? mod
      : port && (!input.includes("::") || port.spec.libs.length === 1)
        ? (systemMatch(
            port.name,
            state.options.system.filter((m) => modules.includes(m)),
          ) ??
          (candidates.includes(port.name)
            ? port.name
            : candidates.length === 1
              ? candidates[0]
              : undefined))
        : undefined
    const name = port?.name ?? portForModule(mod)
    const explicitSystem = input.startsWith("PkgConfig::")
    if (explicitSystem && (!systemName || o.targetEnv !== "native"))
      throw Error("当前环境没有可用模块 " + mod)
    const useSystem =
      systemName &&
      o.targetEnv === "native" &&
      (explicitSystem ||
        (!state.options.ports.includes(name) &&
          !installed.has(name) &&
          (!port || !linkedTargets(doc, port.spec.libs).length)))
    if (!useSystem && !port)
      throw Error("未识别依赖 " + input + "，请检查拼写或在「项目依赖」中指定映射")
    if (
      !useSystem &&
      triplet &&
      !portRequirements(
        p,
        name,
        triplet,
        p.dependencies?.host ?? triplet,
      ).required.includes(triplet)
    )
      throw Error(name + " 不适用于当前目标平台")
    const module = useSystem ? systemName : undefined
    const prefix = state.model.pkgConfig.find((x) =>
      x.modules.some((y) => y.value === module),
    )?.prefix
    const libs = module ? ["PkgConfig::" + prefix] : port!.spec.libs
    const choices = linkedTargets(state.model, libs)
    const single = libs.length > 1 && libs.includes(input)
    if (!choices.some((c) => c.target === target))
      choices.push({
        target,
        scope: l.scope,
        ...(single ? { libs: [input] } : {}),
      })
    else if (single && !current().links.some((x) => x.value === input))
      current().links.push(l)
    state = bindDependency(
      p,
      state,
      !!module,
      module ?? name,
      port?.text ?? "",
      choices,
    )
  }
  // Keep original scopes when only one target is edited.
  const options = state.options
  for (const module of options.system) {
    const entry = state.model.pkgConfig.find((e) =>
      e.modules.some((m) => m.value === module),
    )
    if (entry)
      options.linkChoices = {
        ...options.linkChoices,
        ["pkg:" + module]: linkedTargets(state.model, [
          "PkgConfig::" + entry.prefix,
        ]),
      }
  }
  if (!p.existing) {
    const libs = new Set<string>()
    for (const n of options.ports) {
      const values = mapping(options.links[n] || "")?.libs ?? []
      for (const value of values) libs.add(value)
      if (values.length < 2) continue
      const exact = state.model.targets.flatMap((t) => {
        const links = t.links.filter((l) => values.includes(l.value))
        return links.length
          ? [
              {
                target: t.name,
                scope: links[0].scope,
                libs: links.map((l) => l.value),
              },
            ]
          : []
      })
      options.linkChoices = { ...options.linkChoices, [n]: exact }
    }
    for (const e of state.model.pkgConfig) libs.add("PkgConfig::" + e.prefix)
    options.extraLinks = {
      ...options.extraLinks,
      [target]: current().links.filter((l) => !libs.has(l.value)),
    }
  }
  return state
}
