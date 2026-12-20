import type { Options, Package } from "./model"

// Explicit aliases only. Similar package names can represent incompatible ABIs.
const modules: Record<string, string[]> = {
  "nlohmann-json": ["nlohmann_json"],
  curl: ["libcurl"],
  openssl: ["openssl", "libssl", "libcrypto"],
  opencv4: ["opencv4"],
  libpng: ["libpng", "libpng16"],
  "libjpeg-turbo": ["libjpeg"],
  bzip2: ["bzip2"],
  libxml2: ["libxml-2.0"],
  protobuf: ["protobuf", "protobuf-lite"],
  gtest: ["gtest", "gtest_main", "gmock", "gmock_main"],
}
export function portForModule(name: string) {
  return (
    Object.keys(modules).find((port) => modules[port].includes(name)) ?? name
  )
}
export function systemMatch(port: string, names: string[]) {
  return names.find((n) => portForModule(n) === port)
}
const debian: Record<string, string> = {
  "libfmt-dev": "fmt",
  "libspdlog-dev": "spdlog",
  "libssl-dev": "openssl",
  "zlib1g-dev": "zlib",
  "libsqlite3-dev": "sqlite3",
  "libgtest-dev": "gtest",
  "libeigen3-dev": "eigen3",
  "nlohmann-json3-dev": "nlohmann-json",
  "libopencv-dev": "opencv4",
  "libcurl4-openssl-dev": "curl",
  "libcurl4-gnutls-dev": "curl",
  "libpng-dev": "libpng",
  "libxml2-dev": "libxml2",
  "libprotobuf-dev": "protobuf",
}
export function aptPorts(pkg: Package) {
  return [
    ...new Set([
      ...(pkg.modules ?? []).map(portForModule),
      ...(Object.hasOwn(debian, pkg.name) ? [debian[pkg.name]] : []),
    ]),
  ]
}
export function assertSources(before: Options, next: Options) {
  for (const module of next.system) {
    const port = portForModule(module)
    if (
      next.ports.includes(port) &&
      !(before.ports.includes(port) && before.system.includes(module))
    )
      throw Error(
        "系统模块 " +
          module +
          " 与 vcpkg 包 " +
          port +
          " 重复，请仅选择一个来源",
      )
    if (
      next.targetEnv !== "native" &&
      (!before.system.includes(module) || before.targetEnv === "native")
    )
      throw Error(
        "不能将本机 pkg-config 模块 " +
          module +
          " 自动用于交叉编译，请配置目标 sysroot",
      )
  }
}
export function combinedResults(
  ports: Package[],
  system: Package[],
  declared: string[],
  q: string,
  linkedModules: string[] = [],
) {
  const selected = new Map<string, Package>()
  for (const pkg of ports) selected.set(pkg.name, { ...pkg, provider: "vcpkg" })
  for (const name of declared)
    if (!selected.has(name) && name.toLowerCase().includes(q))
      selected.set(name, {
        name,
        provider: "vcpkg",
        version: "",
        description: "项目依赖",
        installed: false,
      })
  for (const pkg of system) {
    const id = portForModule(pkg.name)
    if (!q && !selected.has(id) && !linkedModules.includes(pkg.name)) continue
    if (declared.includes(id) && selected.has(id)) continue
    // Keep distinct modules of a system library individually selectable.
    const key =
      selected.get(id)?.provider === "pkg-config" ? "pkg:" + pkg.name : id
    selected.set(key, { ...pkg, provider: "pkg-config" })
  }
  const score = (x: Package) =>
    x.name === q || portForModule(x.name) === q
      ? 0
      : x.name.startsWith(q)
        ? 1
        : 2
  const rank = (x: Package) =>
    x.provider === "pkg-config"
      ? linkedModules.includes(x.name)
        ? 0
        : 1
      : declared.includes(x.name)
        ? 0
        : 2
  return [...selected.values()]
    .sort((a, b) => rank(a) - rank(b) || score(a) - score(b))
    .slice(0, 100)
}
