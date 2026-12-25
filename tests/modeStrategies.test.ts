import { test } from "node:test"
import assert from "node:assert/strict"
import { allModeStrategies, isModeId, modeStrategy } from "../src/build/modes"

test("构建模式策略矩阵区分计划、预检、提交后执行与验证方式", () => {
  const matrix = Object.fromEntries(
    allModeStrategies().map((s) => [
      s.id,
      [s.cmake, s.plan, s.preflight, s.apply, s.verify, s.verifyEntries ?? ""],
    ]),
  )
  assert.deepEqual(matrix, {
    CMake: [true, "cmake", "cmake", "cmake", "cmake", ""],
    Make: [false, "make", "make", "make", "make", ""],
    Direct: [false, "direct", "safe", "databaseOnly", "direct", "single"],
    Active: [false, "active", "safe", "databaseOnly", "direct", "all"],
    Manual: [false, "manual", "none", "manual", "manual", ""],
  })
})

test("模式策略按每种模式独立选择，不受宿主和平台影响", () => {
  for (const mode of ["CMake", "Make", "Direct", "Active", "Manual"] as const) {
    assert.equal(modeStrategy(mode).id, mode)
  }
  assert.throws(() => modeStrategy("Unknown" as never), /未知构建模式/)
  assert.throws(() => modeStrategy("constructor" as never), /未知构建模式/)
  assert.equal(isModeId("CMake"), true)
  assert.equal(isModeId("unknown"), false)
  assert.equal(isModeId("constructor"), false)
  assert.equal(isModeId(undefined), false)
})
