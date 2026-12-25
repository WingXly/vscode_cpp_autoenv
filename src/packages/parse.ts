import type { DependencyEnvironment } from "../model"

/** Pure parsing helpers shared by package readers, manifests and tests. */

export function installedPackages(status: string | null) {
  const entries: DependencyEnvironment["installed"] = []
  for (const block of status?.split(/\r?\n\r?\n/) ?? []) {
    if (
      !/^Status: install ok installed\s*$/m.test(block) ||
      /^Feature:/m.test(block)
    )
      continue
    const name = block.match(/^Package: (.+)$/m)?.[1]?.trim()
    const triplet = block.match(/^Architecture: (.+)$/m)?.[1]?.trim()
    const version = block.match(/^Version: (.+)$/m)?.[1]?.trim() ?? ""
    if (name && triplet) entries.push({ name, triplet, version })
  }
  return entries
}

export function moduleOwners(files: string, visible: string[], arch: string) {
  const owners = new Map<string, string>()
  const available = new Set(visible)
  for (const line of files.split("\n")) {
    const m = line.match(
      /^([\w.+-]+)(?::([\w-]+))?: \/.*\/pkgconfig\/([\w.+-]+)\.pc$/,
    )
    if (m && (!m[2] || m[2] === arch) && available.has(m[3]))
      owners.set(m[3], m[1])
  }
  return owners
}

// Read the port's usage example as data only. Reject alternative or complex
// recipes rather than guessing which optional components to install.
export function usageMapping(text: string) {
  const clean = text.replace(/#[^\r\n]*/g, "")
  const component = clean.match(
    /\bfind_package\s*\(\s*Boost\s+REQUIRED\s+COMPONENTS\s+(\w+)\s*\)/,
  )?.[1]
  if (component && clean.includes("Boost::" + component))
    return "Boost Boost::" + component
  const packages = [
    ...clean.matchAll(
      /\bfind_package\s*\(\s*([\w.+-]+)(?:\s+(?:CONFIG|REQUIRED))*\s*\)/gi,
    ),
  ]
  const links = [
    ...clean.matchAll(
      /\btarget_link_libraries\s*\(\s*\S+?\s+(?:(?:PRIVATE|PUBLIC|INTERFACE)\s+)?([\w.+:-]+(?:\s+[\w.+:-]+)*)\s*\)/gi,
    ),
  ]
  if (
    packages.length !== 1 ||
    links.length !== 1 ||
    !links[0][1].includes("::")
  )
    return ""
  return packages[0][1] + " " + links[0][1].trim().split(/\s+/).join(" ")
}

// A dependency changed by hand into a feature/platform object is no longer
// owned by the panel. Never infer ownership from a link mapping alone.
export function addedPorts(data: Record<string, unknown>): string[] {
  const marked = data["$cpp-plus-added"],
    deps = data.dependencies
  if (!Array.isArray(marked) || !Array.isArray(deps)) return []
  return [
    ...new Set(
      marked.filter(
        (name): name is string =>
          typeof name === "string" &&
          deps.includes(name) &&
          deps.filter((d) => (d?.name ?? d) === name).length === 1,
      ),
    ),
  ]
}
