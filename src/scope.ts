import { allowsDependencies } from "./model"
import type { CmakeModel } from "./cmake"
import type { Options, Project } from "./model"
import { nativeLibs } from "./linking"

export type Scope = "none" | "settings" | "dependencies" | "configure" | "full"
export function management(p: Project, o: Options) {
  if (o.mode !== "CMake" || !o.preset) return "browse"
  return (p.managed || p.buildReady) && p.options.preset ? "managed" : "pending"
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
export const editorKeys: (keyof Options)[] = [
  "clangd",
  "tidy",
  "format",
  "style",
  "extras",
]
export const preferenceKeys: (keyof Options)[] = [
  ...editorKeys,
  "vcpkg",
  "systemBinaries",
  "crossGdbSkip",
]
const localKeys = [...editorKeys, "assetMirror", "systemBinaries", "args", "crossGdbSkip"]
const toolchain: (keyof Options)[] = [
  "compiler",
  "cc",
  "cxx",
  "targetEnv",
  "targetTriple",
  "sysroot",
  "toolchainFile",
  "vcpkgTriplet",
  "generator",
  "directory",
  "vcpkg",
]
export function toolchainChanged(p: Project, o: Options) {
  return toolchain.some(k => o[k] !== p.options[k] &&
    (k !== "vcpkg" || o.useVcpkg || o.ports.length > 0))
}
const dependencyKeys = ["ports", "useVcpkg", "links", "linkChoices", "system"]

// Only additions may skip project configuration. Changes of scope, removals,
// local targets and arbitrary linker flags must use the normal project path.
export function additions(p: Project, o: Options, doc: CmakeModel) {
  const old = p.cmake
  if (
    !old ||
    p.options.ports.some((n) => !o.ports.includes(n)) ||
    p.options.system.some((n) => !o.system.includes(n)) ||
    (p.options.useVcpkg && !o.useVcpkg)
  )
    return
  const structure = ({
    packages,
    pkgConfig,
    targets,
    ...rest
  }: CmakeModel) => ({
    ...rest,
    targets: targets.map(({ links, ...t }) => t),
  })
  if (!same(structure(old), structure(doc))) return
  for (const pkg of old.packages) {
    if (
      !doc.packages.some(
        (next) =>
          same(pkg, next) ||
          (pkg.name === "Boost" &&
            next.name === pkg.name &&
            pkg.args.every((a, i) => next.args[i] === a)),
      )
    )
      return
  }
  if (old.pkgConfig.some((pc) => !doc.pkgConfig.some((next) => same(pc, next))))
    return
  const libs = new Set<string>()
  for (const [i, target] of doc.targets.entries()) {
    const before = old.targets[i].links
    let index = 0
    for (const link of target.links) {
      if (same(link, before[index])) {
        index++
        continue
      }
      if (
        link.dynamic ||
        nativeLibs.has(link.value) ||
        doc.targets.some((t) => t.name === link.value) ||
        !/^[\w.+][\w.:+-]*$/.test(link.value)
      )
        return
      libs.add(link.value)
    }
    if (index !== before.length) return
  }
  const ports = o.ports.filter((n) => !p.options.ports.includes(n))
  if (!ports.length && !libs.size) return
  return { ports, libs: [...libs] }
}

export function scopeFor(
  p: Project,
  o: Options,
  doc?: CmakeModel | null,
): Scope {
  const changed = (Object.keys(o) as (keyof Options)[]).filter(
    (k) => !same(o[k], p.options[k]),
  )
  const state = management(p, o)
  if (o.mode === "CMake") {
    if (state === "browse")
      return changed.some((k) => preferenceKeys.includes(k) || k === "preset")
        ? "settings"
        : "none"
    if (state === "pending") return "full"
    if (toolchainChanged(p, o)) return "full"
    // For an existing managed project the model owns target choices. Empty
    // selection metadata left by an add/undo pair isn't a project change.
    const modelChanged = allowsDependencies(p) && !!doc && !same(doc, p.cmake)
    const effective = changed.filter((k) => k !== "linkChoices" || modelChanged)
    if (!modelChanged && !effective.length) return p.needsConfigure ? "configure" : "none"
    if (
      modelChanged ||
      effective.some((k) => !localKeys.includes(k) && k !== "vcpkg")
    ) {
      if (
        p.managed && doc &&
        changed.every((k) => dependencyKeys.includes(k)) &&
        additions(p, o, doc)
      )
        return "dependencies"
      return "configure"
    }
  } else {
    if (o.mode === "Manual")
      return changed.some((k) => preferenceKeys.includes(k))
        ? "settings"
        : "none"
    if (p.buildPending || changed.some((k) => !preferenceKeys.includes(k)))
      return "full"
  }
  return changed.length ? "settings" : "none"
}
