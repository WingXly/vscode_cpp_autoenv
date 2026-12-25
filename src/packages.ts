import { Options } from "./model"
import { Plan } from "./io"
import { currentHost, type HostEnvironment } from "./host/environment"
import {
  linuxPackageSources,
  type PackageSources,
} from "./packages/sources"
import {
  packageCatalog as readCatalog,
  searchPackages,
} from "./packages/service"
import { manifestDecision } from "./packages/manifest"

export { installedPackages, moduleOwners, usageMapping, addedPorts } from "./packages/parse"
export { checkPort, list, aptCommand } from "./packages/commands"
export { manifestDecision } from "./packages/manifest"
export {
  linuxPackageSources,
  linuxAptSource,
  linuxPkgConfigSource,
  linuxVcpkgSource,
  type PackageSources,
  type AptSource,
  type PkgConfigSource,
  type VcpkgSource,
} from "./packages/sources"

/** Compatibility constant for native target triplet; new code accepts host facts. */
export const nativeTriplet = currentHost().defaultTriplet

export async function dependencyEnvironment(
  root: string,
  host: Pick<HostEnvironment, "defaultTriplet" | "hostTriplet"> = currentHost(),
  sources: PackageSources = linuxPackageSources(),
) {
  return sources.vcpkg.environment(root, host)
}

export async function aptPreview(
  root: string,
  action: string,
  name: string,
  sources: PackageSources = linuxPackageSources(),
) {
  return sources.apt.preview(root, action, name)
}

export async function packageCatalog(
  root: string,
  vcpkg: string,
  sources: PackageSources = linuxPackageSources(),
) {
  return readCatalog(root, vcpkg, sources)
}

export async function usageFor(
  root: string,
  o: Options,
  name: string,
  host: Pick<HostEnvironment, "defaultTriplet"> = currentHost(),
  sources: PackageSources = linuxPackageSources(),
) {
  return sources.vcpkg.usage(root, o, name, host)
}

export async function search(
  root: string,
  o: Options,
  backend: string,
  q: string,
  installed = false,
  local: string[] = [],
  host: Pick<HostEnvironment, "defaultTriplet"> = currentHost(),
  sources: PackageSources = linuxPackageSources(),
) {
  return searchPackages(root, o, backend, q, installed, local, host, sources)
}

export async function manifest(
  plan: Plan,
  o: Options,
  scanned?: string | null,
  preserveOriginal = false,
  file = "vcpkg.json",
) {
  if (!o.useVcpkg && !o.ports.length) return
  if (o.mode !== "CMake") throw Error("vcpkg 自动集成需要 CMake")
  await plan.put(file, (s) => manifestDecision(s, o, scanned, preserveOriginal))
}

export function libraries(o: Options, target: string) {
  const result: string[] = []
  if (!/^[\w.+-]+$/.test(target)) throw Error("请指定有效的链接目标")
  for (const port of o.ports) {
    const link = o.links[port]?.trim()
    if (!link) continue
    const [pkg, ...libs] = link.split(/\s+/)
    if (
      !/^[\w.+-]+$/.test(pkg) ||
      !libs.length ||
      libs.some((s) => !/^[\w.:+-]+$/.test(s))
    )
      throw Error("链接格式应为「包名 目标名」，如 fmt fmt::fmt")
    result.push(
      `find_package(${pkg} REQUIRED)`,
      `target_link_libraries(${target} PRIVATE ${libs.join(" ")})`,
    )
  }
  if (o.system.length) result.push("find_package(PkgConfig REQUIRED)")
  o.system.forEach((lib, i) => {
    if (!/^[\w.+-]+$/.test(lib)) throw Error("无效 pkg-config 名称")
    result.push(
      `pkg_check_modules(CPPPLUS_${i} REQUIRED IMPORTED_TARGET ${lib})`,
      `target_link_libraries(${target} PRIVATE PkgConfig::CPPPLUS_${i})`,
    )
  })
  return result.join("\n")
}
