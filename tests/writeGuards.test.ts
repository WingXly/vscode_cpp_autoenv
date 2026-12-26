import { test } from "node:test"
import assert from "node:assert/strict"
import {
  assertFileAuthorization,
  assertWorkspaceAccess,
} from "../src/application/writeGuards"
import { isActiveProject, isLatestResponse, openTreeFile } from "../src/application/lateResponse"

test("树文件解析和打开编辑器的迟到错误只通知原工程", async () => {
  const initial = { root: "/a" }
  let current = initial
  const errors: string[] = []
  const active = () => isActiveProject(current, initial)
  const report = (error: string) => errors.push(error)
  const fail = async () => { throw Error("文件已删除") }
  const pending = openTreeFile(active, fail, async () => assert.fail(), report)
  current = { root: "/b" }
  await pending
  current = initial
  await openTreeFile(active, async () => "main.cpp", async () => {
    current = { root: "/a" }
    throw Error("无法打开编辑器")
  }, report)
  assert.deepEqual(errors, [])
  current = initial
  await openTreeFile(active, fail, async () => assert.fail(), report)
  assert.deepEqual(errors, ["文件已删除"])
})

test("确认期间撤销文件授权：确认前后的授权检查使用新状态", () => {
  let trusted = true
  let rootOpen = true
  let owned = ["CMakeLists.txt"]
  const checkAfterConfirm = () =>
    assertFileAuthorization(trusted, rootOpen, owned, "CMakeLists.txt")
  assert.doesNotThrow(checkAfterConfirm)
  owned = []
  assert.throws(checkAfterConfirm, /文件授权已变化/)
  trusted = false
  owned = ["CMakeLists.txt"]
  assert.throws(checkAfterConfirm, /文件授权已变化/)
  trusted = true
  rootOpen = false
  assert.throws(checkAfterConfirm, /文件授权已变化/)
})

test("工作区写入守卫区分信任与工作区归属，并使用指定错误文案", () => {
  assert.doesNotThrow(() => assertWorkspaceAccess(true, true))
  assert.throws(() => assertWorkspaceAccess(false, true), /工作区或信任状态已变化/)
  assert.throws(
    () => assertWorkspaceAccess(true, false, "已取消覆盖缓存"),
    /已取消覆盖缓存/,
  )
})

test("切换工程后拒绝前一个工程的迟到异步响应，请求号也须是最新", () => {
  const p1 = { root: "/work/one" }
  const p2 = { root: "/work/two" }
  assert.equal(isActiveProject(p1, p1), true)
  assert.equal(isActiveProject(p2, p1), false)
  assert.equal(isActiveProject(undefined, p1), false)
  // 同一个根重新扫描后也是新对象，旧对象的响应不再有效。
  assert.equal(isActiveProject({ root: p1.root }, p1), false)

  assert.equal(isLatestResponse(2, 2, p1, p1, p1.root), true)
  assert.equal(isLatestResponse(1, 2, p1, p1, p1.root), false, "旧请求号")
  assert.equal(isLatestResponse(2, 2, p2, p1, p1.root), false, "工程已切换")
  assert.equal(isLatestResponse(2, 2, p1, p1, p2.root), false, "根不匹配")
  assert.equal(isLatestResponse(2, 2, undefined, p1, p1.root), false)
})
