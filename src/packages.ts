import type { PackageCatalog } from "./catalog"
import { combinedResults, portForModule } from "./providers"
import { join } from "node:path"
import { readdir, stat } from "node:fs/promises"
import { Options, Package, envFolder, DependencyEnvironment } from "./model"
import { read, run, Plan, patch, json, safe } from "./io"
import { currentHost, type HostEnvironment } from "./host/environment"

/** Compatibility constant for native target triplet; new code accepts host facts. */
export const nativeTriplet = currentHost().defaultTriplet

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

export async function dependencyEnvironment(
  root: string,
  host: Pick<HostEnvironment, "defaultTriplet" | "hostTriplet"> = currentHost(),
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

export const list = (s: string) =>
  s
    .split(/[\n,]+/)
    .map((x) => x.trim())
    .filter(Boolean)
export function checkPort(s: string) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(s)) throw Error("无效 vcpkg 名称 " + s)
  return s
}
export function aptCommand(action: string, name: string) {
  if (
    typeof name !== "string" ||
    !/^[a-z0-9][a-z0-9.+-]+$/.test(name) ||
    /[+-]$/.test(name) ||
    !["install", "remove"].includes(action)
  )
    throw Error("无效 APT 请求")
  return ["sudo", "apt-get", action, name]
}
export async function aptPreview(root: string, action: string, name: string) {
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

export async function packageCatalog(
  root: string,
  vcpkg: string,
): Promise<PackageCatalog> {
  const unavailable: string[] = []
  const [apt, modules, global] = await Promise.all([
    installedDebian(root).catch(() => {
      unavailable.push("APT")
      return []
    }),
    systemPackages(root).catch(() => {
      unavailable.push("pkg-config")
      return []
    }),
    vcpkg
      ? read(join(vcpkg, "installed", "vcpkg", "status"))
          .then(installedPackages)
          .catch(() => {
            unavailable.push("vcpkg")
            return []
          })
      : [],
  ])
  return {
    apt,
    modules: modules.map(({ name, owner }) => ({ name, owner })),
    global,
    unavailable,
  }
}

async function installedDebian(root: string) {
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

async function systemPackages(root: string) {
  const [list, files, arch] = await Promise.all([
    run(root, "pkg-config", ["--list-all"], 8000),
    run(root, "dpkg-query", ["-S", "*/pkgconfig/*.pc"], 8000).catch(() => ""),
    run(root, "dpkg", ["--print-architecture"]).catch(() => ""),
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
// Only infer from an installed CMake export when both package and target
// are unique. CMake scripts are inspected as text and never evaluated here.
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
export async function usageFor(
  root: string,
  o: Options,
  name: string,
  host: Pick<HostEnvironment, "defaultTriplet"> = currentHost(),
) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return ""
  const triplet = o.targetEnv === "native" ? host.defaultTriplet : o.vcpkgTriplet
  const paths = o.vcpkg ? [join(o.vcpkg, "ports", name, "usage")] : []
  const dir = /^[\w-]+$/.test(triplet)
    ? join(root, envFolder, triplet, triplet, "share", name)
    : undefined
  if (dir) paths.unshift(join(dir, "usage"))
  for (const path of paths) {
    const hint = usageMapping((await read(path).catch(() => null)) ?? "")
    if (hint) return hint
  }
  const exported=dir?await installedExport(dir).catch(()=>""):""
  if(exported)return exported
  // Most Boost ports generate usage only during installation. Verify a real
  // port before deriving its component, so typos cannot create dependencies.
  if(o.vcpkg&&/^boost-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)){
    const file=join(o.vcpkg,"ports",name,"vcpkg.json")
    const data=await read(file).then(json).catch(()=>null)
    if(data?.name===name)return "Boost Boost::"+name.slice(6).replaceAll("-","_")
  }
  return ""
}
export async function search(
  root: string,
  o: Options,
  backend: string,
  q: string,
  installed = false,
  local: string[] = [],
  host: Pick<HostEnvironment, "defaultTriplet"> = currentHost(),
): Promise<Package[]> {
  const result: Package[] = []
  if (backend === "自动") {
    const [ports, system] = await Promise.all([
      search(root, o, "vcpkg", q, false, [], host).catch(() => []),
      o.targetEnv === "native"
        ? (q ? search(root, o, "pkg-config", q, false, [], host) : systemPackages(root)).catch(
            () => [],
          )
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
  if (backend === "APT") {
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
  } else if (backend === "pkg-config") {
    const term = q.toLowerCase()
    const rows = (await systemPackages(root)).filter((x) =>
      [x.name, x.description, x.owner ?? "", portForModule(x.name)].some((s) =>
        s.toLowerCase().includes(term),
      ),
    )
    rows.sort((a, b) => Number(b.name === term) - Number(a.name === term))
    return rows.slice(0, 100)
  } else {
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
        cmakeHint: await usageFor(root, o, name, host),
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
  }
  return result.slice(0, 100)
}
// A dependency changed by hand into a feature/platform object is no longer
// owned by the panel. Never infer ownership from a link mapping alone.
export function addedPorts(data:Record<string,unknown>):string[]{
  const marked=data["$cpp-plus-added"],deps=data.dependencies
  if(!Array.isArray(marked)||!Array.isArray(deps))return []
  return [...new Set(marked.filter(name=>typeof name==="string"&&deps.includes(name)&&deps.filter(d=>(d?.name??d)===name).length===1))]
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
  await plan.put(file, (s) => {
    if (scanned !== undefined && s !== scanned)
      throw Error("vcpkg.json 在扫描后已被修改，请重新检测")
    const data=json(s)
    const old = data.dependencies ?? []
    const names = new Set(o.ports.map(checkPort))
    if(preserveOriginal){
      const added=new Set(addedPorts(data))
      const removed=new Set([...added].filter(name=>!names.has(name)))
      const deps=old.filter((d:unknown)=>typeof d!=="string"||!removed.has(d))
      for(const d of old)names.delete(d.name??d)
      const owned=[...[...added].filter(name=>!removed.has(name)),...names]
      const links={...data["$cpp-plus-links"]}
      for(const name of removed)delete links[name]
      for(const name of o.ports)
        if(typeof o.links[name]==="string"&&(o.links[name]||Object.hasOwn(links,name)))links[name]=o.links[name]
      return patch(s,{dependencies:[...deps,...names],
        "$cpp-plus-added":owned.length?owned:undefined,
        "$cpp-plus-links":Object.keys(links).length?links:undefined})
    }
    const deps = old.filter((d: any) => names.has(d.name ?? d))
    for (const d of deps) names.delete(d.name ?? d)
    deps.push(...names)
    // The project may lose its verified status after a failed configure.
    // Keep ownership of simple entries we added so they can still be removed.
    const owned = [...addedPorts(data).filter((name) => deps.includes(name)), ...names]
    // vcpkg permits $-prefixed comment fields in the manifest root.
    const links = Object.fromEntries(
      o.ports
        .filter((name) => typeof o.links[name] === "string")
        .map((name) => [name, o.links[name]]),
    )
    return patch(s, {
      dependencies: deps,
      "$cpp-plus-added": owned.length ? owned : undefined,
      "$cpp-plus-links": Object.keys(links).length ? links : undefined,
    })
  })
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
