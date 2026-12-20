import { test } from "node:test"
import assert from "node:assert/strict"
import { emptyCmakeModel } from "../src/cmake"
import {
  addPkgConfigDependency,
  addVcpkgDependency,
  removePkgConfigDependency,
  removeVcpkgDependency,
  linkedTargets,
  setModuleTargets,
  setPackageTargets,
} from "../src/deps"

function model() {
  const doc = emptyCmakeModel("app")
  doc.targets.push(
    {
      name: "app",
      type: "EXECUTABLE",
      sources: [{ scope: "PRIVATE", value: "src/main.cpp" }],
      includes: [{ scope: "PRIVATE", value: "include" }],
      compileFeatures: [],
      defines: [],
      compileOptions: [],
      linkOptions: [],
      links: [],
    },
    {
      name: "tool",
      type: "EXECUTABLE",
      sources: [{ scope: "PRIVATE", value: "tools/tool.cpp" }],
      includes: [],
      compileFeatures: [],
      defines: [],
      compileOptions: [],
      linkOptions: [],
      links: [],
    },
  )
  return doc
}

test("每个目标独立设置作用域，可以单独解绑或全部解除", () => {
  const text = "fmt fmt::fmt"
  const original = model()
  original.targets[0].links.push({ value: "m", scope: "PRIVATE" })
  const choices = [
    { target: "app", scope: "PUBLIC" as const },
    { target: "tool", scope: "PRIVATE" as const },
  ]
  const both = setPackageTargets(original, "", text, choices)
  assert.deepEqual(linkedTargets(both, ["fmt::fmt"]), choices)
  assert.deepEqual(setPackageTargets(both, text, text, choices), both)
  const one = setPackageTargets(both, text, text, [
    { target: "app", scope: "INTERFACE" },
  ])
  assert.deepEqual(one.targets[1].links, [])
  assert.equal(one.targets[0].links[1].scope, "INTERFACE")
  assert.deepEqual(setPackageTargets(one, text, text, []), original)
  assert.throws(
    () =>
      setPackageTargets(one, text, text, [
        { target: "deleted", scope: "PRIVATE" },
      ]),
    /不存在/,
  )
})

test("替换导入目标不遗留旧链接；pkg-config 也支持按目标解绑", () => {
  const first = setPackageTargets(model(), "", "fmt fmt::fmt", [
    { target: "app", scope: "PRIVATE" },
  ])
  const next = setPackageTargets(
    first,
    "fmt fmt::fmt",
    "fmt fmt::fmt-header-only",
    [{ target: "tool", scope: "PUBLIC" }],
  )
  assert.deepEqual(next.targets[0].links, [])
  assert.deepEqual(next.targets[1].links, [
    { scope: "PUBLIC", value: "fmt::fmt-header-only" },
  ])
  const sys = setModuleTargets(next, "zlib", [
    { target: "tool", scope: "PRIVATE" },
  ])
  const moved = setModuleTargets(sys, "zlib", [
    { target: "app", scope: "PUBLIC" },
  ])
  assert.equal(moved.targets[0].links[0].scope, "PUBLIC")
  assert.deepEqual(moved.targets[1].links, next.targets[1].links)
  assert.equal(setModuleTargets(moved, "zlib", []).targets[0].links.length, 0)
})
test("vcpkg 依赖同时补充 find_package 与目标链接", () => {
  const doc = addVcpkgDependency(model(), "fmt fmt::fmt", "")
  assert.deepEqual(doc.packages, [
    { name: "fmt", args: ["REQUIRED"], required: true },
  ])
  assert.deepEqual(
    doc.targets.map((t) => t.links.map((x) => x.value)),
    [["fmt::fmt"], ["fmt::fmt"]],
  )
  const one = addVcpkgDependency(model(), "fmt fmt::fmt", "tool")
  assert.deepEqual(
    one.targets.map((t) => t.links.map((x) => x.value)),
    [[], ["fmt::fmt"]],
  )
})

test("移除一个目标上的链接保留共享依赖，全部移除才删除 find_package", () => {
  let doc = addVcpkgDependency(model(), "fmt fmt::fmt", "app")
  assert.equal(doc.packages.length, 1)
  doc = removeVcpkgDependency(doc, "fmt fmt::fmt")
  assert.equal(doc.packages.length, 0)
  assert.deepEqual(doc.targets[0].links, [])

  doc = addVcpkgDependency(doc, "fmt fmt::fmt", "")
  doc.targets[0].links = []
  doc = removeVcpkgDependency(doc, "fmt fmt::fmt")
  assert.equal(doc.packages.length, 0)
})

test("已有其他 find_package 与用户链接不被误删", () => {
  let doc = model()
  doc.packages.push({ name: "Boost", args: ["REQUIRED"], required: true })
  doc.targets[0].links.push({ scope: "PRIVATE", value: "Boost::system" })
  doc = addVcpkgDependency(doc, "fmt fmt::fmt", "")
  doc = removeVcpkgDependency(doc, "fmt fmt::fmt")
  assert.deepEqual(
    doc.packages.map((x) => x.name),
    ["Boost"],
  )
  assert.ok(doc.targets[0].links.some((x) => x.value === "Boost::system"))
  assert.ok(
    !doc.targets.some((t) => t.links.some((x) => x.value === "fmt::fmt")),
  )
})

test("自定义映射移除时使用实际映射，不留下悬空链接或误删包声明", () => {
  const custom = "MyPkg my::target my::extra"
  let doc = addVcpkgDependency(model(), custom, "")
  doc.targets[0].links.push({ scope: "PRIVATE", value: "m" })
  doc = removeVcpkgDependency(doc, custom)
  assert.ok(
    !doc.targets.some((t) => t.links.some((x) => x.value.startsWith("my::"))),
  )
  assert.ok(doc.targets[0].links.some((x) => x.value === "m"))
  assert.ok(!doc.packages.some((x) => x.name === "MyPkg"))
  // 映射不匹配任何链接时，不贸然删除 find_package，避免留下悬空链接。
  let untouched = addVcpkgDependency(model(), custom, "")
  untouched.targets[0].links = [{ scope: "PRIVATE", value: "my::target" }]
  untouched = removeVcpkgDependency(untouched, "Other other::lib")
  assert.ok(untouched.packages.some((x) => x.name === "MyPkg"))
})

test("移除依赖前检查仍在使用的同包目标", () => {
  const doc = addVcpkgDependency(model(), "fmt fmt::fmt", "")
  doc.targets[0].links.push({ scope: "PRIVATE", value: "fmt::fmt-header-only" })
  assert.throws(
    () => removeVcpkgDependency(doc, "fmt fmt::fmt"),
    /fmt::fmt-header-only/,
  )
  assert.ok(doc.targets[0].links.some((x) => x.value === "fmt::fmt"))
})

test("pkg-config 依赖按模块增删并生成独立前缀", () => {
  let doc = addPkgConfigDependency(model(), "zlib", "")
  assert.deepEqual(doc.pkgConfig, [
    { prefix: "CPPPLUS_0", modules: [{ value: "zlib" }] },
  ])
  doc = addPkgConfigDependency(doc, "openssl", "app")
  assert.equal(doc.pkgConfig.length, 2)
  doc.targets[0].links.push({ scope: "PRIVATE", value: "m" })
  doc = removePkgConfigDependency(doc, "zlib")
  assert.deepEqual(doc.pkgConfig, [
    { prefix: "CPPPLUS_1", modules: [{ value: "openssl" }] },
  ])
  assert.ok(
    !doc.targets[0].links.some((x) => x.value === "PkgConfig::CPPPLUS_0"),
  )
  assert.ok(
    doc.targets[0].links.some((x) => x.value === "PkgConfig::CPPPLUS_1"),
  )
  assert.ok(doc.targets[0].links.some((x) => x.value === "m"))
  assert.ok(
    !doc.targets[1].links.some((x) => x.value === "PkgConfig::CPPPLUS_1"),
  )
})

test("移除最后一个 pkg-config 模块会清理 pkg_check_modules 与 PkgConfig 声明", () => {
  let doc = addPkgConfigDependency(model(), "zlib", "")
  doc = setModuleTargets(doc, "zlib", [])
  assert.deepEqual(doc.pkgConfig, [])
  assert.deepEqual(doc.packages, [])
  assert.deepEqual(doc.targets[0].links, [])

  // 手工声明的复杂 find_package 不自动删除。
  doc = addPkgConfigDependency(model(), "zlib", "")
  doc.packages[0].args = ["CONFIG", "REQUIRED"]
  doc = setModuleTargets(doc, "zlib", [])
  assert.deepEqual(doc.pkgConfig, [])
  assert.equal(doc.packages.length, 1)
})

test("共享 pkg_check_modules 可以只移除一个模块，最后一个移除后整体清理", () => {
  let doc = model()
  doc.packages.push({ name: "PkgConfig", args: ["REQUIRED"], required: true })
  doc.pkgConfig.push({
    prefix: "CPPPLUS_0",
    modules: [{ value: "zlib" }, { value: "openssl" }],
  })
  doc.targets[0].links.push({
    scope: "PRIVATE",
    value: "PkgConfig::CPPPLUS_0",
  })
  let next = setModuleTargets(doc, "zlib", [])
  assert.deepEqual(next.pkgConfig, [
    { prefix: "CPPPLUS_0", modules: [{ value: "openssl" }] },
  ])
  assert.equal(next.packages.length, 1)
  assert.ok(
    next.targets[0].links.some((x) => x.value === "PkgConfig::CPPPLUS_0"),
  )
  next = setModuleTargets(next, "openssl", [])
  assert.deepEqual(next.pkgConfig, [])
  assert.deepEqual(next.packages, [])
  assert.ok(
    !next.targets[0].links.some((x) => x.value === "PkgConfig::CPPPLUS_0"),
  )
})

test("未知链接目标给出明确错误", () => {
  assert.throws(
    () => addVcpkgDependency(model(), "fmt fmt::fmt", "missing"),
    /不存在/,
  )
  assert.throws(() => addPkgConfigDependency(model(), "bad name", ""), /无效/)
})
