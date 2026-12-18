import { test } from "node:test"
import assert from "node:assert/strict"
import { Installer, Inventory } from "../src/installer"
import { pack } from "../src/model"
import { setImmediate as tick } from "node:timers/promises"
const ids = Object.keys(pack)
test("自动探测不下载，批量限流、跳过已安装、失败隔离、去重和重试", async () => {
  const visible = new Set([ids[0]])
  const called: string[] = []
  let items: Inventory = {},
    running = 0,
    max = 0,
    fail = true
  const manager = new Installer(
    (id) => visible.has(id),
    async (id) => {
      called.push(id)
      max = Math.max(max, ++running)
      await tick()
      running--
      if (fail && id === ids[1]) throw Error("download failed")
      visible.add(id)
    },
    (x) => (items = x),
  )
  manager.refresh()
  assert.equal(items[ids[0]].state, "installed")
  assert.equal(items[ids[1]].state, "missing")
  manager.request("unlisted.invalid")
  assert.equal(called.length, 0)
  manager.request("all")
  manager.request("all")
  assert.equal(items[ids[1]].state, "installing")
  assert.equal(items[ids[14]].state, "queued")
  for (let i = 0; i < 16; i++) await tick()
  assert.equal(max, 3)
  assert.deepEqual(called, ids.slice(1))
  assert.equal(items[ids[1]].error, "download failed")
  assert.equal(items[ids[14]].state, "installed")
  fail = false
  manager.request("retry")
  await tick()
  await tick()
  assert.equal(items[ids[1]].state, "installed")
  assert.equal(called.length, 15)
  visible.delete(ids[0])
  manager.refresh()
  assert.equal(items[ids[0]].state, "missing")
})
test("单项重试并等待宿主确认", async () => {
  let seen = false,
    attempt = 0,
    items: Inventory = {}
  const m = new Installer(
    () => seen,
    async () => {
      if (!attempt++) throw Error("timeout")
    },
    (x) => (items = x),
  )
  m.request(ids[0])
  await tick()
  assert.equal(items[ids[0]].state, "failed")
  m.request(ids[0])
  await tick()
  assert.equal(items[ids[0]].state, "pending")
  seen = true
  m.refresh()
  assert.equal(items[ids[0]].state, "installed")
})
