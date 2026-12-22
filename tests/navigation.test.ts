import { test } from "node:test"
import assert from "node:assert/strict"
import {
  navigationEntries,
  resolveRoute,
  type Navigation,
} from "../src/navigation"

const nav: Navigation = {
  root: "/src/US",
  mode: "CMake",
  targets: [{ name: "app", sources: 6, includes: 1, links: 0 }],
  dependencies: 0,
  installed: 1348,
  editable: true,
  linkEditable: true,
}

test("工程树与面包屑共享目标和包分类，已安装的包只显示数量", () => {
  const [, cmake, packages] = navigationEntries(nav)
  const target = cmake.children![0]
  assert.equal(target.context, "managedTarget")
  assert.deepEqual(
    target.children!.map((item) => item.count),
    [6, 1, 0],
  )
  assert.deepEqual(
    packages.children!.map((item) => item.count),
    [0, 1348, undefined],
  )
  for (const item of [...target.children!, ...packages.children!]) {
    assert.deepEqual(resolveRoute(item.route, nav), item.route)
    assert.equal(item.children, undefined)
  }
})

test("手写工程只显示允许的添加操作", () => {
  for (const linkEditable of [false, true]) {
    const [, cmake] = navigationEntries({
      ...nav,
      editable: false,
      linkEditable,
    })
    const target = cmake.children![0]
    assert.equal(target.context, linkEditable ? "linkTarget" : undefined)
    assert.deepEqual(
      target.children!.map((item) => !!item.context),
      [false, false, linkEditable],
    )
  }
})

test("失效目标退回工程总览，切换构建方式后清理不适用的选择", () => {
  assert.deepEqual(
    resolveRoute({ tab: "cmake", target: "missing", section: "links" }, nav),
    { tab: "cmake" },
  )
  for (const mode of ["Manual", "Make", "Active", "Direct"]) {
    const other = { ...nav, mode }
    assert.deepEqual(resolveRoute({ tab: "cmake", target: "app" }, other), {
      tab: "project",
    })
    assert.deepEqual(
      resolveRoute({ tab: "packages", list: "dependencies" }, other),
      { tab: "packages", list: "installed" },
    )
    assert.deepEqual(
      navigationEntries(other).map((item) => item.route.tab),
      ["project", "packages"],
    )
    assert.deepEqual(
      navigationEntries(other)[1].children!.map((item) => item.route.list),
      ["installed", "search"],
    )
  }
})
