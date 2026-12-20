import type { CmakeModel } from "./cmake"
import {
  envFolder,
  type DependencyEnvironment,
  type Options,
  type Project,
} from "./model"
import { mappingFor,nativeLibs } from "./linking"
import { linkedTargets } from "./deps"

export type PackageCatalog = {
  apt: { name: string; version: string; arch: string }[]
  modules: { name: string; owner?: string }[]
  global: DependencyEnvironment["installed"]
  unavailable: string[]
}

type Source = {
  kind: "pkg-config" | "vcpkg" | "APT" | "CMake"
  detail: string
}
export type Library = { name: string; sources: Source[]; targets: string[] }

function add(
  groups: Map<string, Library>,
  name: string,
  source: Source,
  targets: string[] = [],
) {
  const row: Library = groups.get(name) ?? { name, sources: [], targets: [] }
  if (
    !row.sources.some(
      (s) => s.kind === source.kind && s.detail === source.detail,
    )
  )
    row.sources.push(source)
  row.targets = [...new Set([...row.targets, ...targets])]
  groups.set(name, row)
}

export function libraryLists(
  p: Project,
  o: Options,
  doc: CmakeModel | null,
  catalog?: PackageCatalog,
) {
  const used = new Map<string, Library>(),
    installed = new Map<string, Library>()
  const owners = new Set<string>()
  const modules =
    catalog && !catalog.unavailable.includes("pkg-config")
      ? catalog.modules
      : (p.availableModules?.map((name) => ({ name, owner: undefined })) ?? [])
  const apt = new Map<string, string[]>()
  for (const pkg of catalog?.apt ?? []) {
    const versions = apt.get(pkg.name) ?? []
    versions.push([pkg.version, pkg.arch].filter(Boolean).join(" · "))
    apt.set(pkg.name, versions)
  }
  // A development package and its .pc file describe the same installation.
  // Keep its Debian name searchable in the detail, including multi-module packages.
  const moduleSources = new Map<string, Source>()
  for (const { name, owner } of modules) {
    if (owner) owners.add(owner)
    const source: Source = {
      kind: "pkg-config",
      detail: owner
        ? ["APT", owner, ...(apt.get(owner) ?? [])].join(" · ")
        : "",
    }
    moduleSources.set(name, source)
    add(installed, name, source)
  }
  for (const [name, versions] of apt)
    if (!owners.has(name))
      add(installed, name, { kind: "APT", detail: versions.join(" / ") })
  const local = p.dependencies?.installedByTarget
  const environments = local
    ? Object.entries(local)
    : [["", p.dependencies?.installed ?? []] as const]
  for (const [env, packages] of environments)
    for (const pkg of packages)
      add(installed, pkg.name, {
        kind: "vcpkg",
        detail: [
          envFolder,
          env && env !== pkg.triplet ? env + " / " + pkg.triplet : pkg.triplet,
          pkg.version,
        ]
          .filter(Boolean)
          .join(" · "),
      })
  for (const pkg of catalog?.global ?? [])
    add(installed, pkg.name, {
      kind: "vcpkg",
      detail: ["全局", pkg.triplet, pkg.version].filter(Boolean).join(" · "),
    })

  const targets = (libs: string[]) =>
    doc ? linkedTargets(doc, libs).map((t) => t.target) : []
  const handledPackages = new Set(["PkgConfig"])
  const handledLinks = new Set<string>()
  const triplet =
    o.targetEnv === "native" ? p.dependencies?.native : o.vcpkgTriplet
  for (const name of o.ports) {
    const [pkg, ...libs] = mappingFor(p, o, name).trim().split(/\s+/)
    if (pkg) handledPackages.add(pkg)
    for (const lib of libs) handledLinks.add(lib)
    const version = p.dependencies?.installed.find(
      (x) => x.name === name && x.triplet === triplet,
    )?.version
    add(
      used,
      name,
      { kind: "vcpkg", detail: [triplet, version].filter(Boolean).join(" · ") },
      targets(libs),
    )
  }
  const system = new Set(o.system)
  for (const entry of doc?.pkgConfig ?? []) {
    for (const m of entry.modules) if (!m.dynamic) system.add(m.value)
    handledLinks.add("PkgConfig::" + entry.prefix)
  }
  for (const name of system) {
    const libs =
      doc?.pkgConfig
        .filter((e) => e.modules.some((m) => m.value === name))
        .map((e) => "PkgConfig::" + e.prefix) ?? []
    add(
      used,
      name,
      moduleSources.get(name) ?? { kind: "pkg-config", detail: "未检测到" },
      targets(libs),
    )
  }
  // Handwritten CMake may import a dependency without any package manager.
  // Don't infer installation provenance from a namespace alone.
  const imports = new Map<string, string[]>()
  const localNames = new Set(doc?.targets.map((t) => t.name))
  for (const target of doc?.targets ?? []) {
    for (const { value, dynamic } of target.links) {
      if (
        dynamic ||
        handledLinks.has(value) ||
        localNames.has(value) || nativeLibs.has(value)||
        !/^[\w.+][\w.+:-]*$/.test(value)
      )
        continue
      const name = value.split("::")[0]
      if (handledPackages.has(name)) continue
      const list = imports.get(name) ?? []
      list.push(target.name)
      imports.set(name, list)
    }
  }
  for (const pkg of doc?.packages ?? []) {
    if (handledPackages.has(pkg.name)) continue
    add(
      used,
      pkg.name,
      { kind: "CMake", detail: "find_package" },
      imports.get(pkg.name),
    )
    imports.delete(pkg.name)
  }
  for (const [name, refs] of imports)
    add(used, name, { kind: "CMake", detail: "target_link_libraries" }, refs)
  for (const row of used.values()) {
    const entry = installed.get(row.name)
    if (
      entry &&
      entry.sources.some((s) =>
        row.sources.some((source) => s.kind === source.kind),
      )
    )
      entry.targets = row.targets
  }
  const byName = (a: Library, b: Library) => a.name.localeCompare(b.name)
  return {
    project: [...used.values()].sort(byName),
    installed: [...installed.values()].sort(
      (a, b) =>
        Number(used.has(b.name)) - Number(used.has(a.name)) || byName(a, b),
    ),
  }
}
