import { test } from "node:test"
import assert from "node:assert/strict"
import { canFormatCmake } from "../src/model"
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
  editable: true,
  linkEditable: true,
}

test("项目依赖是独立入口，可选的 CMake 工程结构排在最后", () => {
  const entries = navigationEntries(nav)
  assert.deepEqual(
    entries.map((item) => item.route.tab),
    ["project", "packages", "cmake"],
  )
  const [, packages, cmake] = entries
  const target = cmake.children![0]
  assert.equal(target.context, "managedTarget")
  assert.deepEqual(
    target.children!.map((item) => item.count),
    [6, 1, 0],
  )
  assert.equal(packages.count, 0)
  assert.equal(packages.label, "项目依赖")
  for (const item of [...target.children!, packages]) {
    assert.deepEqual(resolveRoute(item.route, nav), item.route)
    assert.equal(item.children, undefined)
  }
})

test("手写工程只显示允许的添加操作", () => {
  for (const linkEditable of [false, true]) {
    const [, , cmake] = navigationEntries({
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

test("仅切换 CMake 可访问结构页，勾选管理后才允许格式化已有文件", () => {
  const project = { existing: true, formatted: false, managed: false }
  const draft = { mode: "CMake", preset: false }
  assert.equal(resolveRoute({ tab: "cmake" }, { ...nav, editable: false }).tab, "cmake")
  assert.equal(canFormatCmake(project, draft), false)
  draft.preset = true
  assert.equal(canFormatCmake(project, draft), true)
  assert.equal(canFormatCmake(project, { ...draft, mode: "Manual" }), false)
  assert.equal(canFormatCmake({ ...project, existing: false }, draft), false)
  assert.equal(canFormatCmake({ ...project, formatted: true }, draft), false)
  assert.equal(canFormatCmake({ ...project, managed: true }, draft), false)
  draft.preset = false
  assert.equal(canFormatCmake(project, draft), false)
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
    assert.deepEqual(resolveRoute({ tab: "packages" }, other), {
      tab: "packages",
    })
    assert.deepEqual(
      navigationEntries(other).map((item) => item.route.tab),
      ["project", "packages"],
    )
    assert.equal(navigationEntries(other)[1].children, undefined)
  }
})
