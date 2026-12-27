import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile, appendFile, rename } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import {
  createTerminalLog,
  downloadLine,
  downloadSample,
  watchDownloads,
} from "../src/downloadProgress"

const data = { name: "fmt-11.2.zip", count: 1, bytes: 2097152, speed: 524288 }
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "")

test("下载速率只使用同名文件的增量，忽略完成、重置及新加入文件的初始大小", () => {
  const old = new Map([
    ["finished.part", 987654],
    ["reset.part", 800],
    ["fmt.345.part", 10],
  ])
  const files = new Map([
    ["reset.part", 0],
    ["fmt.345.part", 60],
    ["new.part", 500],
  ])
  assert.deepEqual(downloadSample(files, old, 2000), {
    name: "fmt",
    bytes: 560,
    speed: 25,
    count: 3,
  })
  assert.equal(downloadSample(files, new Map(), 1000)?.speed, undefined)
  assert.equal(downloadSample(new Map(), files, 1000), undefined)
})

test("下载条随终端宽度缩短，未知总量不显示百分比", () => {
  const line = plain(downloadLine({ ...data, count: 3 }, 80, 1))
  assert.match(line, /vcpkg fmt-11.2.zip \+2 \[[-=]+\] 2.0 MiB  512.0 KiB\/s/)
  assert.doesNotMatch(line, /%|\n/)
  assert.notEqual(downloadLine(data, 80, 0), downloadLine(data, 80, 1))
  assert.doesNotMatch(downloadLine(data, 80), /\x1b|===/)
  for (let width = 1; width <= 130; width++) {
    const text = downloadLine(
      { ...data, name: "x".repeat(250), count: 12 },
      width,
      2,
    )
    assert.ok(plain(text).length < width)
  }
})

test("进度原地刷新，正常输出前擦除，不打断未结束的行，停止后不残留", () => {
  const output: string[] = []
  const log = createTerminalLog(
    (s) => output.push(s),
    () => 80,
    () => false,
  )
  log.progress(data)
  log.progress(data)
  assert.equal(output.length, 2)
  assert.ok(output.every((s) => s.startsWith("\r\x1b[2K") && !s.includes("\n")))
  log.write("build")
  log.progress(data)
  log.write("ing\n")
  assert.deepEqual(output.slice(2), ["\r\x1b[2Kbuild", "ing\n"])
  log.progress(data)
  log.progress()
  log("done")
  assert.deepEqual(output.slice(-2), ["\r\x1b[2K", "done\n"])
})

test("监控 VCPKG_DOWNLOADS 下的实际临时文件，增长后报告速度，重命名后清除", async () => {
  const dir = await mkdtemp(join(tmpdir(), "autoenv-progress-"))
  const file = join(dir, "fmt.zip.123.part")
  const output: string[] = []
  const log = createTerminalLog(
    (s) => output.push(s),
    () => 80,
    () => true,
  )
  const stop = watchDownloads({ vcpkg: "" }, log, { VCPKG_DOWNLOADS: dir })
  async function until(predicate: () => boolean) {
    for (let i = 0; i < 150 && !predicate(); i++) await wait(25)
    assert.ok(predicate(), JSON.stringify(output))
  }
  try {
    await writeFile(file, Buffer.alloc(1024))
    await until(() => output.length >= 2)
    assert.match(output[0], /fmt\.zip .*1\.0 KiB/)
    assert.notEqual(output[0], output[1])
    await appendFile(file, Buffer.alloc(8192))
    await until(() =>
      output.some((s) => s.includes("9.0 KiB") && s.includes("KiB/s")),
    )
    await rename(file, join(dir, "fmt.zip"))
    await until(() => output.at(-1) === "\r\x1b[2K")
    stop()
    const count = output.length
    await wait(250)
    assert.equal(output.length, count)
  } finally {
    stop()
    await rm(dir, { recursive: true, force: true })
  }
})
