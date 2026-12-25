import { test } from "node:test"
import assert from "node:assert/strict"
import { run } from "../src/host/process"

test("非交互运行保留 argv、cwd 与环境，不经过 shell 展开", async () => {
  const args = [
    "-e",
    "console.log(JSON.stringify({ argv: process.argv.slice(1), value: process.env['HOST_PROCESS_TEST'], cwd: process.cwd() }))",
    "a b",
    "$(echo bad)",
    "; echo bad",
  ]
  const output = await run(process.cwd(), process.execPath, args, 10000, {
    HOST_PROCESS_TEST: "x y",
  })
  const data = JSON.parse(output)
  assert.deepEqual(data.argv, ["a b", "$(echo bad)", "; echo bad"])
  assert.equal(data.value, "x y")
  assert.equal(data.cwd, process.cwd())
})

test("非交互运行失败时保留错误格式：转发时报告退出状态，否则保留输出尾部", async () => {
  const args = ["-e", "console.error('failure detail'); process.exit(3)"]
  await assert.rejects(
    run(process.cwd(), process.execPath, args, 10000),
    (error: Error) => /failure detail/.test(error.message),
  )
  const chunks: string[] = []
  await assert.rejects(
    run(process.cwd(), process.execPath, args, 10000, {}, (chunk) => chunks.push(chunk)),
    (error: Error) =>
      /exit 3/.test(error.message) && /failure detail/.test(chunks.join("")),
  )
})

test("非交互运行保留超时语义，不把超时误当成正常空输出", async () => {
  await assert.rejects(
    run(
      process.cwd(),
      process.execPath,
      ["-e", "setTimeout(() => {}, 5000)"],
      150,
    ),
    /Command failed|timed out|ETIMEDOUT/,
  )
})
