import type { PackageCatalog } from "../catalog"
import type { Options, Package } from "../model"
import { combinedResults } from "../providers"
import { currentHost, type HostEnvironment } from "../host/environment"
import { targetKind } from "../target/facts"
import {
  linuxPackageSources,
  type PackageSources,
} from "./sources"

/**
 * Package read use-cases. They combine source capabilities and apply the
 * "failure vs empty result" policy; adapters only hide commands and parsing.
 */
export async function packageCatalog(
  root: string,
  vcpkg: string,
  sources: PackageSources = linuxPackageSources(),
): Promise<PackageCatalog> {
  const unavailable: string[] = []
  const [apt, modules, global] = await Promise.all([
    sources.apt.installed(root).catch(() => {
      unavailable.push("APT")
      return []
    }),
    sources.pkgConfig.visible(root).catch(() => {
      unavailable.push("pkg-config")
      return []
    }),
    sources.vcpkg.globalInstalled(vcpkg).catch(() => {
      unavailable.push("vcpkg")
      return []
    }),
  ])
  return {
    apt,
    modules: modules.map(({ name, owner }) => ({ name, owner })),
    global,
    unavailable,
  }
}

export async function searchPackages(
  root: string,
  o: Options,
  backend: string,
  q: string,
  installed = false,
  local: string[] = [],
  host: Pick<HostEnvironment, "defaultTriplet"> = currentHost(),
  sources: PackageSources = linuxPackageSources(),
): Promise<Package[]> {
  if (backend === "自动") {
    const [ports, system] = await Promise.all([
      searchPackages(root, o, "vcpkg", q, false, [], host, sources).catch(
        () => [],
      ),
      targetKind(o) === "native"
        ? (q
            ? searchPackages(root, o, "pkg-config", q, false, [], host, sources)
            : sources.pkgConfig.visible(root)
          ).catch(() => [])
        : [],
    ])
    return combinedResults(
      ports,
      system,
      [...o.ports, ...local],
      q.toLowerCase(),
      o.system,
    )
  }
  if (backend === "APT")
    return sources.apt.search(root, q, installed)
  if (backend === "pkg-config")
    return sources.pkgConfig.search(root, q)
  return sources.vcpkg.search(root, o, q, installed, host)
}
