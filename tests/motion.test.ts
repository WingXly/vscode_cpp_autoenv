import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { resolveMotion } from "../src/motion"

test("跟随模式尊重减少动态效果，显式选择优先", () => {
  for (const reduced of [false, true]) {
    const mode = resolveMotion({ mode: "auto", speed: "normal" }, reduced)
    assert.equal(mode.mode, reduced ? "off" : "full")
    for (const value of ["light", "full", "off"] as const)
      assert.equal(
        resolveMotion({ mode: value, speed: "fast" }, reduced).mode,
        value,
      )
  }
})

test("动画设置与面板使用相同的选项、默认值和耗时倍率", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"))
  const properties = pkg.contributes.configuration.properties
  const mode = properties["cppPlus.animations"]
  const speed = properties["cppPlus.animationSpeed"]
  assert.equal(mode.default, "auto")
  assert.equal(speed.default, "normal")
  assert.deepEqual(mode.enum, ["auto", "full", "light", "off"])
  assert.deepEqual(speed.enum, ["fast", "normal", "slow"])
  assert.deepEqual(
    speed.enum.map(
      (value: typeof speed.default) =>
        resolveMotion({ mode: "full", speed: value }, false).rate,
    ),
    [0.65, 1, 1.4],
  )
})
