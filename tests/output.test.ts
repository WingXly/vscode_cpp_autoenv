import { test } from "node:test"
import assert from "node:assert/strict"
import { run } from "../src/io"

test("转发命令的标准输出和错误输出，同时保留供诊断解析的结果", async () => {
  const chunks: string[] = []
  const result = await run(
    process.cwd(),
    process.execPath,
    ["-e", "console.log('编译完成'); console.error('warning')"],
    10000,
    {},
    (chunk) => chunks.push(chunk),
  )
  for (const text of [result, chunks.join("")]) {
    assert.match(text, /编译完成/)
    assert.match(text, /warning/)
  }
})
