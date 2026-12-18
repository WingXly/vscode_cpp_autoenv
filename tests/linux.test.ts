import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { discover } from "../src/inspect"
import { planFor } from "../src/generate"
import { restore, read, json, exists, run } from "../src/io"
import { applyConfig, verify } from "../src/engine"
import { search, aptCommand, aptPreview } from "../src/packages"
import { Options, pack } from "../src/model"
const linux = process.platform === "linux"
test("APT 安装、移除影响预览", { skip: !linux }, async () => {
  assert.match(
    await aptPreview(tmpdir(), "install", "bear"),
    /将安装或升级|没有软件包变更/,
  )
  assert.match(
    await aptPreview(tmpdir(), "remove", "libfmt-dev"),
    /将移除|没有软件包变更/,
  )
})
const starter = "int main(){return 0;}\n"
const snapshot = (root: string) => root + "/.snapshot"
const log = (line: string) => console.log(line)
async function fixture(input: Record<string, string>) {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp plus-"))
  for (const [name, content] of Object.entries(input)) {
    await fs.mkdir(join(root, name, ".."), { recursive: true })
    await fs.writeFile(join(root, name), content)
  }
  return root
}
async function setup(root: string, config: Partial<Options> = {}) {
  const p = await discover(root)
  const o = { ...p.options, ...config }
  const plan = await planFor(p, o)
  assert.ok(!(await exists(snapshot(root))))
  assert.ok(plan.changes.length)
  await applyConfig(p, o, snapshot(root), log)
  const project = await discover(root, o)
  await verify(project, o, log)
  return project
}
test("包名与扩展列表", () => {
  assert.equal(Object.keys(pack).length, 15)
  assert.throws(() => aptCommand("install", "fmt;exit"))
  assert.throws(() => aptCommand("install", "--help"))
  assert.deepEqual(aptCommand("install", "libfmt-dev"), [
    "sudo",
    "apt-get",
    "install",
    "libfmt-dev",
  ])
})
test(
  "配置预览、保留注释、引擎互斥、回滚与冲突保护",
  { skip: !linux },
  async () => {
    const raw =
      '{\n // keep\n "editor.fontSize": 17,\n "clangd.arguments":["--log=verbose"],\n}\n'
    const root = await fixture({
      ".vscode/settings.json": raw,
      ".vscode/tasks.json": '{"tasks":[{"label":"custom"}]}',
    })
    const p = await setup(root, { language: "C", extras: true })
    const settings = async () =>
      json(await read(join(root, ".vscode/settings.json")))
    assert.equal((await settings())["C_Cpp.intelliSenseEngine"], "disabled")
    assert.equal((await settings())["clangd.enable"], true)
    assert.equal((await settings())["editor.fontSize"], 17)
    assert.match(
      (await read(join(root, ".vscode/settings.json")))!,
      /\/\/ keep/,
    )
    assert.equal((await planFor(p, p.options)).changes.length, 0)
    assert.equal(
      (await run(root, "./" + p.targets[0].program, [])).trim(),
      "Hello, C!",
    )
    await restore(root, snapshot(root))
    assert.equal(await read(join(root, ".vscode/settings.json")), raw)
    assert.equal(await read(join(root, "src/main.c")), null)
    const off = await setup(root, { clangd: false, directory: "build-off" })
    assert.equal((await settings())["C_Cpp.intelliSenseEngine"], "default")
    assert.equal((await settings())["clangd.enable"], false)
    await fs.appendFile(join(root, ".vscode/tasks.json"), "\n")
    await assert.rejects(restore(root, snapshot(root)), /其他修改/)
    assert.equal(off.options.clangd, false)
  },
)
const mixed = {
  "src/数 值.c": "int value(void) {return 42;}\n",
  "src/main.cpp":
    'extern "C" int value();\nint main() {return value() != 42;}\n',
}
for (const mode of ["CMake", "Direct"]) {
  test(mode + " 混合 C/C++ 与含空格路径", { skip: !linux }, async () => {
    const root = await fixture(mixed)
    const p = await setup(root, { mode, c: "17", cpp: "20" })
    const db = (await read(
      join(root, mode === "CMake" ? "build/" : "", "compile_commands.json"),
    ))!
    assert.match(db, /-std=c17/)
    assert.match(db, /-std=c\+\+20/)
    const program =
      mode === "CMake" ? p.targets[0].program : "bin/" + p.options.name
    await run(root, "./" + program, [])
  })
}
test("多入口和多目标", { skip: !linux }, async () => {
  const files = { "a.c": starter, "b.cpp": starter }
  const active = await setup(await fixture(files))
  assert.equal(active.options.mode, "Active")
  const multi = await setup(await fixture(files), { mode: "CMake" })
  assert.equal(multi.targets.length, 2)
  assert.equal(
    json(await read(join(multi.root, ".vscode/launch.json"))).configurations
      .length,
    2,
  )
})
test("已有 CMake 目标和输出路径、保留原文", { skip: !linux }, async () => {
  const old =
    'cmake_minimum_required(VERSION 3.20)\nproject(origin)\nadd_executable(myexe a.cpp)\nset_target_properties(myexe PROPERTIES RUNTIME_OUTPUT_DIRECTORY "nested" OUTPUT_NAME "diff")\n'
  const root = await fixture({ "CMakeLists.txt": old, "a.cpp": starter })
  const p = await setup(root)
  assert.equal(p.targets[0].program, "build/nested/diff")
  assert.equal(await read(join(root, "CMakeLists.txt")), old)
  assert.match(
    (await read(join(root, ".vscode/launch.json")))!,
    /build\/nested\/diff/,
  )
})
test("库工程", { skip: !linux }, async () => {
  const p = await setup(
    await fixture({ "lib.cpp": "int value(){return 42;}\n" }),
  )
  assert.equal(p.targets[0].type, "STATIC_LIBRARY")
})
test(
  "Make 执行 Bear 捕获",
  { skip: !linux || !process.env.TEST_BEAR },
  async () => {
    const p = await setup(
      await fixture({
        Makefile: "all:\n\tgcc -DMAGIC=42 -g main.c -o sample\n",
        "main.c": "int main(){return MAGIC-42;}\n",
      }),
    )
    assert.match(
      (await read(join(p.root, "compile_commands.json")))!,
      /MAGIC=42/,
    )
    assert.equal(p.options.program, "sample")
  },
)
test("APT 系统库查询和已安装过滤", { skip: !linux }, async () => {
  const p = await discover(await fixture({}))
  assert.ok(
    (await search(p.root, p.options, "APT", "libfmt-dev")).some(
      (x) => x.name === "libfmt-dev",
    ),
  )
  assert.ok(
    (await search(p.root, p.options, "APT", "gdb", true)).some(
      (x) => x.name === "gdb",
    ),
  )
  assert.ok((await search(p.root, p.options, "pkg-config", "")).length)
})
test(
  "vcpkg fmt 安装和自动链接",
  { skip: !linux || !process.env.VCPKG_ROOT },
  async () => {
    const root = await fixture({
      "main.cpp":
        '#include <fmt/core.h>\nint main(){fmt::print("Hello fmt");}\n',
    })
    const p = await setup(root, {
      ports: ["fmt"],
      useVcpkg: true,
      links: { fmt: "fmt fmt::fmt" },
    })
    assert.equal((await search(root, p.options, "vcpkg", "fmt"))[0].name, "fmt")
    assert.equal(await run(root, "./" + p.targets[0].program, []), "Hello fmt")
    await restore(root, snapshot(root))
    assert.equal(await read(join(root, "vcpkg.json")), null)
  },
)
