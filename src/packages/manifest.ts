import type { Options } from "../model"
import { json, patch } from "../jsonc"
import { addedPorts } from "./parse"
import { checkPort } from "./commands"

export { addedPorts }

/**
 * Pure vcpkg manifest decision: keep hand-written/object entries, preserve
 * ownership markers and only remove plugin-added entries that are no longer
 * requested. Writing, symlink checks and scan-race handling stay in the
 * caller's Plan.
 */
export function manifestDecision(
  current: string | null,
  o: Options,
  scanned?: string | null,
  preserveOriginal = false,
): string {
  if (scanned !== undefined && current !== scanned)
    throw Error("vcpkg.json 在扫描后已被修改，请重新检测")
  const data = json(current)
  const old = data.dependencies ?? []
  const names = new Set(o.ports.map(checkPort))
  if (preserveOriginal) {
    const added = new Set(addedPorts(data))
    const removed = new Set([...added].filter((name) => !names.has(name)))
    const deps = old.filter(
      (d: unknown) => typeof d !== "string" || !removed.has(d),
    )
    for (const d of old) names.delete(d.name ?? d)
    const owned = [...[...added].filter((name) => !removed.has(name)), ...names]
    const links = { ...data["$cpp-plus-links"] }
    for (const name of removed) delete links[name]
    for (const name of o.ports)
      if (
        typeof o.links[name] === "string" &&
        (o.links[name] || Object.hasOwn(links, name))
      )
        links[name] = o.links[name]
    return patch(current, {
      dependencies: [...deps, ...names],
      "$cpp-plus-added": owned.length ? owned : undefined,
      "$cpp-plus-links": Object.keys(links).length ? links : undefined,
    })
  }
  const deps = old.filter((d: any) => names.has(d.name ?? d))
  for (const d of deps) names.delete(d.name ?? d)
  deps.push(...names)
  // The project may lose its verified status after a failed configure.
  // Keep ownership of simple entries we added so they can still be removed.
  const owned = [
    ...addedPorts(data).filter((name) => deps.includes(name)),
    ...names,
  ]
  // vcpkg permits $-prefixed comment fields in the manifest root.
  const links = Object.fromEntries(
    o.ports
      .filter((name) => typeof o.links[name] === "string")
      .map((name) => [name, o.links[name]]),
  )
  return patch(current, {
    dependencies: deps,
    "$cpp-plus-added": owned.length ? owned : undefined,
    "$cpp-plus-links": Object.keys(links).length ? links : undefined,
  })
}
