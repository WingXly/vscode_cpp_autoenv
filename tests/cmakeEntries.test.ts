import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runRegisteredTests, testRegistration } from "../src/ctest"
import { interfaceOnly } from "../src/engine"
import { discover } from "../src/inspect"
import { firstConfigurePreset } from "../src/presets"
import { run } from "../src/io"
import { defaults } from "../src/model"
import { scanCmakeGraph } from "../src/cmakeGraph"
import { initCmakeSyntax } from "../src/cmakeSyntax"

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cpp-entry-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test("Linux 交叉编译启用 UNIX、LINUX 和 CMAKE_CROSSCOMPILING", async t => {
  await initCmakeSyntax()
  const root = await fixture(t)
  await mkdir(join(root, "linux"))
  await writeFile(join(root, "CMakeLists.txt"),
    "project(demo)\nif(UNIX AND LINUX AND CMAKE_CROSSCOMPILING)\nadd_subdirectory(linux)\nendif()\n")
  await writeFile(join(root, "linux/CMakeLists.txt"), "add_library(os INTERFACE)\n")
  const graph = await scanCmakeGraph(root, { ...defaults, targetEnv: "cross" }, {}, "CMakeLists.txt")
  assert.equal(graph.edges.find(e => e.to === "linux/CMakeLists.txt")?.status, "on")
})

test("子目录入口恢复自己的 Preset、标准和构建目录", async t => {
  const root = await fixture(t)
  const source = join(root, "app")
  await mkdir(source)
  await writeFile(join(source, "CMakeLists.txt"), "project(app)\n")
  await writeFile(join(source, "CMakePresets.json"), JSON.stringify({
    configurePresets: [{ name: "cpp-plus", binaryDir: "out", cacheVariables: { CMAKE_CXX_STANDARD: "23" } }],
  }))
  const p = await discover(root, { mode: "CMake" }, [root], undefined, source)
  assert.equal(p.hasPresets, true)
  assert.equal(p.options.cpp, "23")
  assert.equal((await firstConfigurePreset(source))?.binaryDir, join(source, "out"))
})

test("只有非空且全部为接口库的 codemodel 允许缺少编译数据库", async t => {
  const root = await fixture(t)
  const folder = join(root, ".cmake/api/v1/reply")
  await mkdir(folder, {recursive:true})
  const put = (file: string, obj: unknown) => writeFile(join(folder, file), JSON.stringify(obj))
  await put("index-test.json", {objects:[{kind:"codemodel",jsonFile:"model.json"}]})
  await put("api.json", {type:"INTERFACE_LIBRARY"})
  await put("tool.json", {type:"UTILITY"})
  const api = {jsonFile:"api.json"}, tool = {jsonFile:"tool.json"}
  for (const targets of [[], [tool], [api, tool], [api]]) {
    await put("model.json", {configurations:[{targets}]})
    assert.equal(await interfaceOnly(root), targets.length === 1 && targets[0] === api)
  }
})

test("CTest 按根工程注册的子目录运行，使用缓存配置且不运行父级测试", async t => {
  const root = await fixture(t)
  if (!await run(root, "cmake", ["--version"]).catch(() => "")) return t.skip("需要 CMake")
  const tests = join(root, "tests")
  const build = join(root, "out")
  await mkdir(tests)
  await writeFile(join(root, "CMakeLists.txt"), [
    "cmake_minimum_required(VERSION 3.15)", "project(sample NONE)", "enable_testing()",
    'add_test(NAME parent COMMAND "${CMAKE_COMMAND}" -E false)', 'add_subdirectory(tests "test bin")',
  ].join("\n"))
  await writeFile(join(tests, "CMakeLists.txt"), 'add_test(NAME smoke COMMAND "${CMAKE_COMMAND}" -E true)\n')
  await run(root, "cmake", ["-S", ".", "-B", build, "-G", "Unix Makefiles", "-DCMAKE_MAKE_PROGRAM=make", "-DCMAKE_BUILD_TYPE=Release"])
  const result = await testRegistration(tests, [build])
  assert.deepEqual(result, {dir:join(build,"test bin"), configs:["Release"]})
  const output = await runRegisteredTests(result.dir, result.configs[0])
  assert.match(output, /smoke/)
  assert.doesNotMatch(output, /parent/)
  await assert.rejects(testRegistration(join(root, "other"), [build]), /未找到/)
  await assert.rejects(runRegisteredTests(root), /没有注册/)
})
