import { test } from "node:test"
import assert from "node:assert/strict"
import { moduleOwners } from "../src/packages"
import { aptPorts, assertSources, combinedResults } from "../src/providers"
import { defaults } from "../src/model"
import { buildEnv } from "../src/generate"
import { proxies } from "../src/mirror"
import { parseCmakeText } from "../src/cmake"
import { linkSnippet } from "../src/deps"

const fmt = { name: "fmt", description: "", installed: true, version: "9" }
test("优先复用项目或系统，APT 模块按架构和实际可见性过滤", () => {
  const owners = moduleOwners(
    [
      "libfmt-dev:amd64: /usr/lib/x86_64-linux-gnu/pkgconfig/fmt.pc",
      "other:arm64: /usr/lib/aarch64-linux-gnu/pkgconfig/fmt.pc",
      "unrelated: /usr/share/pkgconfig/unrelated.pc",
    ].join("\n"),
    ["fmt"],
    "amd64",
  )
  assert.deepEqual([...owners], [["fmt", "libfmt-dev"]])
  assert.deepEqual(aptPorts({ ...fmt, name: "libfmt-dev", modules: ["fmt"] }), [
    "fmt",
  ])
  assert.equal(
    combinedResults([fmt], [fmt], [], "fmt")[0].provider,
    "pkg-config",
  )
  assert.equal(
    combinedResults([fmt], [fmt], ["fmt"], "fmt")[0].provider,
    "vcpkg",
  )
  const curl = { ...fmt, name: "libcurl" }
  assert.equal(
    combinedResults([{ ...fmt, name: "curl" }], [curl], [], "curl").length,
    1,
  )
})
test("新来源冲突与交叉编译检查不改变旧工程已有组合", () => {
  const both = { ...defaults, system: ["libcurl"], ports: ["curl"] }
  assert.throws(() => assertSources(defaults, both), /重复/)
  assert.doesNotThrow(() => assertSources(both, both))
  assert.throws(
    () =>
      assertSources(defaults, {
        ...defaults,
        system: ["fmt"],
        targetEnv: "cross",
      }),
    /交叉编译/,
  )
})
test("只读工程片段不改模型、不重复已有声明", () => {
  const model = parseCmakeText(
    "project(foo)\nfind_package(PkgConfig REQUIRED)\nadd_executable(foo main.cpp)",
  )
  const copy = structuredClone(model)
  const text = linkSnippet(model, "fmt", "", [
    { target: "foo", scope: "PRIVATE" },
  ])
  assert.equal(
    text,
    "pkg_check_modules(CPPPLUS_0 REQUIRED IMPORTED_TARGET fmt)\ntarget_link_libraries(foo PRIVATE PkgConfig::CPPPLUS_0)",
  )
  assert.deepEqual(model, copy)
})
test("镜像仅作用于 vcpkg，并拒绝拼接来源或凭据", () => {
  const env = (assetMirror: string) =>
    buildEnv({ ...defaults, useVcpkg: true, assetMirror }).X_VCPKG_ASSET_SOURCES
  assert.equal(env(""), undefined)
  assert.equal(
    env("https://cache.example/assets"),
    "x-azurl,https://cache.example/assets/,,read",
  )
  for (const proxy of proxies) assert.ok(env(proxy).includes(proxy + "$1"))
  for (const url of [
    "https://host/,write",
    "https://x/;x-script,evil",
    "https://token@host",
    "https://host/?secret=abc",
    "http://host",
  ])
    assert.throws(() => env(url))
  assert.deepEqual(buildEnv({ ...defaults, assetMirror: proxies[0] }), {})
})
