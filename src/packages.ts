import { join } from "node:path"
import { readdir } from "node:fs/promises"
import { Options, Package } from "./model"
import { read, run, Plan, patch, json } from "./io"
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
export async function search(
  root: string,
  o: Options,
  backend: string,
  q: string,
  installed = false,
) {
  const result: Package[] = []
  if (backend === "APT") {
    const terms =
      q.trim() ||
      "libfmt-dev|libspdlog-dev|nlohmann-json3-dev|libopencv-dev|libboost-dev|libssl-dev"
    if (!/^[\w.+|-]{1,90}$/.test(terms)) throw Error("请输入包名或关键词")
    const pkgs = await run(root, "dpkg-query", [
      "-W",
      "-f=${db:Status-Status} ${Package} ${Version}\\n",
    ])
    const db = new Map(
      pkgs
        .split("\n")
        .filter((x) => x.startsWith("installed "))
        .map((x) => {
          const [, n, v] = x.split(" ")
          return [n, v]
        }),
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
  } else if (backend === "pkg-config") {
    for (const row of (await run(root, "pkg-config", ["--list-all"])).split(
      "\n",
    )) {
      const [name, ...desc] = row.split(/\s+/)
      if (name && row.toLowerCase().includes(q.toLowerCase()))
        result.push({
          name,
          version: "",
          description: desc.join(" "),
          installed: o.system.includes(name),
        })
    }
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
export async function manifest(
  plan: Plan,
  o: Options,
  scanned?: string | null,
) {
  if (!o.useVcpkg && !o.ports.length) return
  if (o.mode !== "CMake") throw Error("vcpkg 自动集成需要 CMake")
  await plan.put("vcpkg.json", (s) => {
    if (scanned !== undefined && s !== scanned)
      throw Error("vcpkg.json 在扫描后已被修改，请重新检测")
    const old = json(s).dependencies ?? []
    const names = new Set(o.ports.map(checkPort))
    const deps = old.filter((d: any) => names.has(d.name ?? d))
    for (const d of deps) names.delete(d.name ?? d)
    deps.push(...names)
    // vcpkg permits $-prefixed comment fields in the manifest root.
    const links = Object.fromEntries(
      o.ports
        .filter((name) => typeof o.links[name] === "string")
        .map((name) => [name, o.links[name]]),
    )
    return patch(s, {
      dependencies: deps,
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
