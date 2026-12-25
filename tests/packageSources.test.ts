import { test } from "node:test"
import assert from "node:assert/strict"
import {
  packageCatalog,
  search,
  type PackageSources,
} from "../src/packages"
import { manifestDecision } from "../src/packages/manifest"
import { defaults, type Options, type Package } from "../src/model"

const host = { defaultTriplet: "x64-linux" }
const pkg = (name: string, extra: Partial<Package> = {}): Package => ({
  name,
  version: "1.0",
  description: name,
  installed: false,
  ...extra,
})

function fakeSources(over: Partial<PackageSources> = {}): PackageSources {
  return {
    apt: {
      installed: async () => [{ name: "libfmt-dev", version: "9", arch: "amd64" }],
      search: async () => [pkg("libfmt-dev", { installed: true })],
      preview: async () => "模拟结果",
      command: (action, name) => ["sudo", "apt-get", action, name],
      ...over.apt,
    },
    pkgConfig: {
      visible: async () => [pkg("zlib", { installed: true, owner: "zlib1g-dev" })],
      search: async () => [pkg("zlib", { installed: true, owner: "zlib1g-dev" })],
      ...over.pkgConfig,
    },
    vcpkg: {
      environment: async () => ({
        platforms: [],
        exists: false,
        native: "x64-linux",
        host: "x64-linux",
        installed: [],
      }),
      globalInstalled: async () => [{ name: "fmt", triplet: "x64-linux", version: "1" }],
      search: async () => [pkg("fmt")],
      usage: async () => "",
      ...over.vcpkg,
    },
  }
}

test("目录读取把各来源失败记为 unavailable，成功空结果不算失败", async () => {
  const ok = await packageCatalog("/work", "/vcpkg", fakeSources())
  assert.deepEqual(ok.unavailable, [])
  assert.deepEqual(ok.apt, [{ name: "libfmt-dev", version: "9", arch: "amd64" }])
  assert.deepEqual(ok.modules, [{ name: "zlib", owner: "zlib1g-dev" }])
  assert.deepEqual(ok.global.map((p) => p.name), ["fmt"])

  const failed = await packageCatalog(
    "/work",
    "/vcpkg",
    fakeSources({
      apt: {
        ...fakeSources().apt,
        installed: async () => {
          throw Error("apt failed")
        },
      },
      pkgConfig: {
        ...fakeSources().pkgConfig,
        visible: async () => {
          throw Error("pkg-config failed")
        },
      },
      vcpkg: {
        ...fakeSources().vcpkg,
        globalInstalled: async () => {
          throw Error("vcpkg failed")
        },
      },
    }),
  )
  assert.deepEqual(failed.unavailable, ["APT", "pkg-config", "vcpkg"])
  assert.deepEqual(failed.apt, [])
  assert.deepEqual(failed.modules, [])
  assert.deepEqual(failed.global, [])
})

test("自动搜索组合 vcpkg 与系统来源；失败时降级为空，显式来源错误继续抛出", async () => {
  const calls: string[] = []
  const sources = fakeSources({
    pkgConfig: {
      ...fakeSources().pkgConfig,
      search: async (_root, q) => {
        calls.push("pkg-config:" + q)
        return [pkg("zlib", { installed: true, owner: "zlib1g-dev" })]
      },
      visible: async () => {
        calls.push("visible")
        return [pkg("zlib", { installed: true, owner: "zlib1g-dev" })]
      },
    },
    apt: {
      ...fakeSources().apt,
      search: async () => {
        calls.push("apt")
        throw Error("apt search failed")
      },
    },
    vcpkg: {
      ...fakeSources().vcpkg,
      search: async (_root, _o, q, installed) => {
        calls.push("vcpkg:" + q + ":" + installed)
        return [pkg("fmt"), pkg("zlib"), pkg("spdlog")]
      },
    },
  })
  const o: Options = { ...defaults, ports: ["fmt"] }
  const auto = await search("/work", o, "自动", "fmt", false, [], host, sources)
  assert.deepEqual(calls.sort(), ["pkg-config:fmt", "vcpkg:fmt:false"])
  assert.ok(auto.some((p) => p.name === "fmt" && p.provider !== "pkg-config"))
  assert.ok(auto.some((p) => p.name === "zlib" && p.provider === "pkg-config"))

  // 空查询在自动模式下列出系统可见模块（而不是 APT 或 pkg-config 搜索）。
  calls.length = 0
  await search("/work", o, "自动", "", false, [], host, sources)
  assert.deepEqual(calls.sort(), ["vcpkg::false", "visible"])

  // 交叉目标不自动使用宿主系统模块。
  calls.length = 0
  await search("/work", { ...o, targetEnv: "cross", vcpkgTriplet: "arm-linux" }, "自动", "fmt", false, [], host, sources)
  assert.deepEqual(calls, ["vcpkg:fmt:false"])

  // 自动模式吞掉来源失败，显式模式把失败交给调用方。
  const failing = fakeSources({
    pkgConfig: {
      ...fakeSources().pkgConfig,
      search: async () => {
        throw Error("pkg-config down")
      },
    },
    apt: {
      ...fakeSources().apt,
      search: async () => {
        throw Error("apt down")
      },
    },
    vcpkg: {
      ...fakeSources().vcpkg,
      search: async () => {
        throw Error("vcpkg down")
      },
    },
  })
  const degraded = await search("/work", o, "自动", "fmt", false, [], host, failing)
  assert.deepEqual(degraded.map((p) => p.name), ["fmt"])
  assert.equal(degraded[0].provider, "vcpkg")
  await assert.rejects(search("/work", o, "APT", "fmt", false, [], host, failing), /apt down/)
  await assert.rejects(search("/work", o, "vcpkg", "fmt", false, [], host, failing), /vcpkg down/)
})

test("清单决策保留手写与对象条目、维护归属并拒绝扫描后修改", () => {
  const current =
    JSON.stringify(
      {
        name: "sample",
        dependencies: [
          "fmt",
          { name: "zlib", platform: "linux" },
          "spdlog",
          "hand-written",
        ],
        "$cpp-plus-added": ["fmt", "spdlog"],
        "$cpp-plus-links": { fmt: "fmt fmt::fmt", spdlog: "spdlog spdlog::spdlog" },
      },
      null,
      2,
    ) + "\n"
  const o: Options = {
    ...defaults,
    useVcpkg: true,
    ports: ["fmt", "boost-system"],
    links: { fmt: "fmt fmt::fmt", "boost-system": "Boost Boost::system" },
  }
  const managed = JSON.parse(manifestDecision(current, o))
  assert.deepEqual(managed.dependencies, ["fmt", "boost-system"])
  assert.deepEqual(managed["$cpp-plus-added"], ["fmt", "boost-system"])
  assert.deepEqual(managed["$cpp-plus-links"], {
    fmt: "fmt fmt::fmt",
    "boost-system": "Boost Boost::system",
  })

  const preserved = JSON.parse(manifestDecision(current, o, current, true))
  assert.deepEqual(preserved.dependencies, [
    "fmt",
    { name: "zlib", platform: "linux" },
    "hand-written",
    "boost-system",
  ])
  assert.deepEqual(preserved["$cpp-plus-links"], {
    fmt: "fmt fmt::fmt",
    "boost-system": "Boost Boost::system",
  })
  assert.throws(
    () => manifestDecision(current + " ", o, current),
    /扫描后已被修改/,
  )
  assert.throws(
    () => manifestDecision(current, { ...o, ports: ["Bad Name"] }),
    /无效 vcpkg 名称/,
  )
})
