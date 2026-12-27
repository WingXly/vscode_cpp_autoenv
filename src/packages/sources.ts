import { join } from "node:path"
import { readdir, stat } from "node:fs/promises"
import {
  envFolder,
  type DependencyEnvironment,
  type Options,
  type Package,
} from "../model"
import { json, read, safe } from "../io"
import { run } from "../host/process"
import { installedPackages, moduleOwners, usageMapping } from "./parse"
import { aptCommand, checkPort } from "./commands"
import { portForModule } from "../providers"
import type { HostEnvironment } from "../host/environment"
import { vcpkgTargetTriplet } from "../target/facts"

export type InstalledDebian = { name: string; version: string; arch: string }

/** APT/dpkg capability: installed packages, search and install preview. */
export interface AptSource {
  installed(root: string): Promise<InstalledDebian[]>
  search(root: string, q: string, installed: boolean): Promise<Package[]>
  preview(root: string, action: string, name: string): Promise<string>
  /** Validated argv for the interactive install/remove command (never executed here). */
  command(action: string, name: string): string[]
}

/** Read-only pkg-config visibility; installing belongs to the APT provider. */
export interface PkgConfigSource {
  visible(root: string): Promise<Package[]>
  search(root: string, q: string): Promise<Package[]>
}

/** Read capability of vcpkg project/global environments and ports. */
export interface VcpkgSource {
  environment(
    root: string,
    host: Pick<HostEnvironment, "defaultTriplet" | "hostTriplet">,
  ): Promise<DependencyEnvironment>
  globalInstalled(vcpkgRoot: string): Promise<DependencyEnvironment["installed"]>
  search(
    root: string,
    o: Options,
    q: string,
    installed: boolean,
    host: Pick<HostEnvironment, "defaultTriplet">,
  ): Promise<Package[]>
  usage(
    root: string,
    o: Options,
    name: string,
    host: Pick<HostEnvironment, "defaultTriplet">,
  ): Promise<string>
}

/** Source capabilities are composed; they are not forced into one install interface. */
export interface PackageSources {
  apt: AptSource
  pkgConfig: PkgConfigSource
  vcpkg: VcpkgSource
}

// ---- Linux system adapter -------------------------------------------------

async function installedDebian(root: string): Promise<InstalledDebian[]> {
  const output = await run(
    root,
    "dpkg-query",
    ["-W", "-f=${db:Status-Status} ${Package} ${Version} ${Architecture}\\n"],
    8000,
  )
  return output
    .split("\n")
    .filter((line) => line.startsWith("installed "))
    .map((line) => {
      const [, name, version, arch] = line.split(" ")
      return { name, version, arch }
    })
}

async function systemPackages(root: string): Promise<Package[]> {
  const [list, files, arch] = await Promise.all([
    run(root, "pkg-config", ["--list-all"], 8000),
    process.platform === "win32" ? "" : run(root, "dpkg-query", ["-S", "*/pkgconfig/*.pc"], 8000).catch(() => ""),
    process.platform === "win32" ? "" : run(root, "dpkg", ["--print-architecture"]).catch(() => ""),
  ])
  const rows = list
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([n]) => /^[\w.+-]+$/.test(n))
  const owners = moduleOwners(
    files,
    rows.map(([name]) => name),
    arch.trim(),
  )
  return rows.map(([name, ...desc]) => ({
    name,
    description: desc.join(" "),
    installed: true,
    version: "",
    owner: owners.get(name),
  }))
}

async function aptPreview(root: string, action: string, name: string) {
  const args = aptCommand(action, name).slice(2)
  const output = await run(root, "apt-get", ["--simulate", ...args])
  const changes = []
  for (const [event, title] of [
    ["Remv", "将移除"],
    ["Inst", "将安装或升级"],
  ]) {
    const names = output
      .split("\n")
      .filter((line) => line.startsWith(event + " "))
      .map((line) => line.split(/\s+/)[1])
    if (names.length)
      changes.push(title + " " + names.length + " 个包\n" + names.join("、"))
  }
  return changes.join("\n\n") || "模拟结果没有软件包变更"
}

async function aptSearch(
  root: string,
  q: string,
  installed: boolean,
): Promise<Package[]> {
  const result: Package[] = []
  const terms =
    q.trim() ||
    "libfmt-dev|libspdlog-dev|nlohmann-json3-dev|libopencv-dev|libboost-dev|libssl-dev"
  if (!/^[\w.+|-]{1,90}$/.test(terms)) throw Error("请输入包名或关键词")
  const db = new Map(
    (await installedDebian(root)).map(({ name, version }) => [name, version]),
  )
  if (installed) {
    for (const [name, version] of db)
      if (!q || name.includes(q))
        result.push({
          name,
          version,
          description: "已安装 · 系统",
          installed: true,
        })
  } else {
    const out = await run(root, "apt-cache", [
      "search",
      "--names-only",
      "--",
      terms.replace(/[.+]/g, "\\$&"),
    ])
    for (const row of out.split("\n")) {
      const [name, ...desc] = row.split(" - ")
      if (name && desc.length)
        result.push({
          name,
          version: db.get(name) || "",
          description: desc.join(" - "),
          installed: db.has(name),
        })
    }
  }
  const page = result.slice(0, 100)
  if (page.some((x) => x.installed)) {
    const modules = await systemPackages(root).catch(() => [])
    for (const pkg of page)
      if (pkg.installed)
        pkg.modules = modules
          .filter((m) => m.owner === pkg.name)
          .map((m) => m.name)
  }
  return page
}

async function pkgConfigSearch(root: string, q: string): Promise<Package[]> {
  const term = q.toLowerCase()
  const rows = (await systemPackages(root)).filter((x) =>
    [x.name, x.description, x.owner ?? "", portForModule(x.name)].some((s) =>
      s.toLowerCase().includes(term),
    ),
  )
  rows.sort((a, b) => Number(b.name === term) - Number(a.name === term))
  return rows.slice(0, 100)
}

// ---- Linux vcpkg adapter --------------------------------------------------

async function dependencyEnvironment(
  root: string,
  host: Pick<HostEnvironment, "defaultTriplet" | "hostTriplet">,
): Promise<DependencyEnvironment> {
  const empty = {
    platforms: [],
    exists: false,
    native: host.defaultTriplet,
    host: host.hostTriplet,
    installed: [],
  }
  try {
    const dir = await safe(root, envFolder)
    const info = await stat(dir).catch((e) => {
      if (e.code !== "ENOENT") throw e
    })
    if (!info) return empty
    if (!info.isDirectory()) throw Error(envFolder + " 已被文件占用")
    const installed: DependencyEnvironment["installed"] = []
    const platforms: string[] = []
    const installedByTarget: NonNullable<
      DependencyEnvironment["installedByTarget"]
    > = {}
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        !/^[\w][\w.-]*$/.test(entry.name) ||
        entry.name.includes("..")
      )
        throw Error("无法识别已有 .venv_cxx 内容，请检查 " + entry.name)
      const folder = await safe(root, join(envFolder, entry.name))
      const marker = await safe(root, join(envFolder, entry.name, ".cpp-plus"))
      const path = await safe(root, join(envFolder, entry.name, "vcpkg/status"))
      const status = await read(path)
      if ((await read(marker)) !== "1\n" && !status)
        throw Error("未托管的依赖目录 " + folder)
      const packages = installedPackages(status)
      installedByTarget[entry.name] = packages
      installed.push(...packages.filter((pkg) => pkg.triplet === entry.name))
      platforms.push(entry.name)
    }
    return { ...empty, exists: true, installed, platforms, installedByTarget }
  } catch (e) {
    return { ...empty, warning: e instanceof Error ? e.message : String(e) }
  }
}

async function installedExport(dir: string) {
  const files = await readdir(dir).catch(() => [] as string[])
  const configs = files.filter((f) =>
    /^[\w.+-]+(?:Config|-config)\.cmake$/.test(f),
  )
  if (configs.length !== 1) return ""
  const libs = new Set<string>()
  for (const file of files.filter(
    (f) => f === configs[0] || /targets\.cmake$/i.test(f),
  )) {
    const path = join(dir, file)
    if ((await stat(path)).size > 512 * 1024) return ""
    const text = await read(path)
    for (const match of text?.matchAll(
      /^[ \t]*add_library\s*\(\s*([\w.+-]+::[\w.+:-]+)\s+(?:(?:STATIC|SHARED|INTERFACE|UNKNOWN)\s+)?IMPORTED\b/gim,
    ) ?? [])
      libs.add(match[1])
  }
  return libs.size === 1
    ? configs[0].replace(/(?:Config|-config)\.cmake$/, "") + " " + [...libs][0]
    : ""
}

async function vcpkgUsage(
  root: string,
  o: Options,
  name: string,
  host: Pick<HostEnvironment, "defaultTriplet">,
): Promise<string> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return ""
  const triplet = vcpkgTargetTriplet(o, undefined, host.defaultTriplet)
  const paths = o.vcpkg ? [join(o.vcpkg, "ports", name, "usage")] : []
  const dir = triplet && /^[\w-]+$/.test(triplet)
    ? join(root, envFolder, triplet, triplet, "share", name)
    : undefined
  if (dir) paths.unshift(join(dir, "usage"))
  for (const path of paths) {
    const hint = usageMapping((await read(path).catch(() => null)) ?? "")
    if (hint) return hint
  }
  const exported = dir ? await installedExport(dir).catch(() => "") : ""
  if (exported) return exported
  // Most Boost ports generate usage only during installation. Verify a real
  // port before deriving its component, so typos cannot create dependencies.
  if (o.vcpkg && /^boost-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    const file = join(o.vcpkg, "ports", name, "vcpkg.json")
    const data = await read(file).then(json).catch(() => null)
    if (data?.name === name)
      return "Boost Boost::" + name.slice(6).replaceAll("-", "_")
  }
  return ""
}

async function vcpkgSearch(
  root: string,
  o: Options,
  q: string,
  installed: boolean,
  host: Pick<HostEnvironment, "defaultTriplet">,
): Promise<Package[]> {
  const result: Package[] = []
  const ports = join(o.vcpkg, "ports")
  const names = installed
    ? o.ports
    : q
      ? (await readdir(ports))
          .filter((x) => x.includes(q.toLowerCase()))
          .sort((a, b) => (a === q ? -1 : b === q ? 1 : a.localeCompare(b)))
      : [
          "fmt",
          "spdlog",
          "nlohmann-json",
          "boost",
          "opencv4",
          "openssl",
          "zlib",
          "gtest",
          "eigen3",
          "sqlite3",
        ]
  for (const name of names.slice(0, 80)) {
    const item = json(await read(join(ports, checkPort(name), "vcpkg.json")))
    result.push({
      name,
      cmakeHint: await vcpkgUsage(root, o, name, host),
      description: [item.description].flat().join(" ") || "vcpkg port",
      version:
        item.version ||
        item["version-string"] ||
        item["version-semver"] ||
        item["version-date"] ||
        "",
      installed: o.ports.includes(name),
    })
  }
  return result.slice(0, 100)
}

export const linuxAptSource: AptSource = {
  installed: installedDebian,
  search: aptSearch,
  preview: aptPreview,
  command: aptCommand,
}

export const linuxPkgConfigSource: PkgConfigSource = {
  visible: systemPackages,
  search: pkgConfigSearch,
}

export const linuxVcpkgSource: VcpkgSource = {
  environment: dependencyEnvironment,
  globalInstalled: async (vcpkgRoot) =>
    vcpkgRoot
      ? installedPackages(
          await read(join(vcpkgRoot, "installed", "vcpkg", "status")),
        )
      : [],
  search: vcpkgSearch,
  usage: vcpkgUsage,
}

export function hostPackageSources(): PackageSources {
  if (process.platform !== "win32") return linuxPackageSources()
  const unsupported = () => { throw Error("Windows 不支持 APT") }
  return {
    ...linuxPackageSources(),
    apt: {
      installed: async () => [],
      search: async () => [],
      preview: async () => unsupported(),
      command: unsupported,
    },
  }
}

export function linuxPackageSources(): PackageSources {
  return {
    apt: linuxAptSource,
    pkgConfig: linuxPkgConfigSource,
    vcpkg: linuxVcpkgSource,
  }
}
