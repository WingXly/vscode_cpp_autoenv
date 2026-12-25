import { createHash } from "node:crypto"
import { parseCmakeText, type CmakeModel } from "./cmake"
import { linkBase, withLinkBlock } from "./linkBlock"
import { mapping } from "./deps"
import { mappingFor } from "./linking"
import { read, safe, type Plan } from "./io"
import type { Options, Project } from "./model"

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function unique<T>(items: T[]) {
  return [...new Map(items.map((x) => [JSON.stringify(x), x])).values()]
}

// Keep a single dependency model for the two views. Only the declaring file
// can receive a target's links. Never infer ownership from directory names.
export async function collectDependencyFiles(p: Project) {
  const graph = p.cmakeGraph
  if (!graph || p.managed || p.formatted || !graph.files.length) return
  p.existing = true
  p.dependencyFiles = []
  p.linkBase = undefined
  const active = graph.files.filter((f) =>
    graph.nodes.some(
      (n) => n.path === f.path && (n.build === "entry" || n.build === "on"),
    ),
  )
  const names = new Map<string, number>()
  for (const f of active)
    for (const t of f.targets) names.set(t.name, (names.get(t.name) ?? 0) + 1)
  const parts: { base: CmakeModel; current: CmakeModel; file: string }[] = []
  for (const f of active) {
    if (
      !f.targets.length ||
      f.diagnostics.length ||
      f.targets.some(
        (t) => t.condition || t.name.includes("$") || names.get(t.name) !== 1,
      )
    )
      continue
    const text = await read(await safe(p.root, f.path))
    if (!text || createHash("sha256").update(text).digest("hex") !== f.revision)
      continue
    const current = parseCmakeText(text)
    const base = linkBase(text, current)
    if (!base || !base.targets.length) continue
    parts.push({ base, current, file: f.path })
    p.dependencyFiles.push({
      file: f.path,
      targets: base.targets.map((t) => t.name),
    })
  }
  if (!parts.length) return
  const entry = graph.selected.build
  const source = entry && (await read(await safe(p.root, entry)))
  const header = source ? parseCmakeText(source) : parts[0].base
  const combine = (key: "base" | "current"): CmakeModel => ({
    ...header,
    files: parts.map((x) => x.file),
    targets: parts.flatMap((x) => x[key].targets),
    packages: unique(parts.flatMap((x) => x[key].packages)),
    pkgConfig: unique(parts.flatMap((x) => x[key].pkgConfig)),
  })
  p.cmake = combine("current")
  p.linkBase = combine("base")
  p.options.system = [
    ...new Set(
      p.cmake.pkgConfig.flatMap((x) =>
        x.modules.filter((m) => !m.dynamic).map((m) => m.value),
      ),
    ),
  ]
}

export async function planDependencyFiles(
  plan: Plan,
  p: Project,
  o: Options,
  doc: CmakeModel,
) {
  if (!p.cmake || same(doc, p.cmake)) return
  const graph = p.cmakeGraph!
  if (
    !same(
      doc.targets.map((t) => t.name),
      p.cmake.targets.map((t) => t.name),
    )
  )
    throw Error("生成入口或目标已变化，请重新检测")
  for (const { file, targets } of p.dependencyFiles!) {
    const next = doc.targets.filter((t) => targets.includes(t.name))
    const previous = p.cmake.targets.filter((t) => targets.includes(t.name))
    if (
      same(next, previous) &&
      same(doc.packages, p.cmake.packages) &&
      same(doc.pkgConfig, p.cmake.pkgConfig)
    )
      continue
    await plan.put(file, (text) => {
      if (
        !text ||
        createHash("sha256").update(text).digest("hex") !==
          graph.files.find((f) => f.path === file)?.revision
      )
        throw Error(file + " 已变化，请重新检测")
      const current = parseCmakeText(text)
      const base = linkBase(text, current)
      if (!base) throw Error(file + " 无法安全追加依赖")
      const libs = new Set(
        next.flatMap((t) =>
          t.links
            .filter(
              (l) =>
                !l.dynamic &&
                !base.targets
                  .find((b) => b.name === t.name)
                  ?.links.some((x) => same(x, l)),
            )
            .map((l) => l.value),
        ),
      )
      const pkgConfig = [...base.pkgConfig]
      for (const pc of doc.pkgConfig)
        if (
          libs.has("PkgConfig::" + pc.prefix) &&
          !pkgConfig.some((x) => same(x, pc))
        )
          pkgConfig.push(pc)
      const needed = new Set<string>()
      if (pkgConfig.length > base.pkgConfig.length) needed.add("PkgConfig")
      for (const port of o.ports) {
        const spec = mapping(mappingFor(p, o, port))
        if (spec?.libs.some((lib) => libs.has(lib))) needed.add(spec.pkg)
      }
      const packages = [...base.packages]
      for (const name of needed) {
        const declarations = doc.packages.filter((x) => x.name === name)
        if (name === "Boost") {
          const components = [...libs]
            .flatMap((l) => l.match(/^Boost::(\w+)$/)?.slice(1) ?? [])
            .filter(
              (c) =>
                !["boost", "headers"].includes(c) &&
                !base.packages.some(
                  (b) => b.name === name && b.args.includes(c),
                ),
            )
          if (components.length) {
            packages.push({
              name,
              required: true,
              args: ["REQUIRED", "COMPONENTS", ...components],
            })
            continue
          }
        }
        if (base.packages.some((b) => b.name === name)) continue
        if (!declarations.length) throw Error("缺少依赖声明 " + name)
        packages.push({ name, required: true, args: ["REQUIRED"] })
      }
      const after = withLinkBlock(text, base, {
        ...current,
        targets: next,
        packages,
        pkgConfig,
      })
      if (after !== text && !graph.ownedFiles.includes(file))
        throw Error("请先允许编辑 " + file)
      return after
    })
  }
}
