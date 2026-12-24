import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cmakeSemanticIssues, parseCmakeText, renderCmake } from "../src/cmake"
import {
  targetTree,
  previewTargets,
  localPath,
  togglePath,
  executable,
  hiddenEntry,
  folderState,
} from "../src/tree"
import { treeFiles, treePath } from "../src/treeFiles"

test("目录只按直接子项数量决定默认展开状态，手动操作优先", () => {
  const small = {
    entries: Array.from({ length: 20 }, (_, i) => ({
      name: String(i),
      directory: false,
    })),
  }
  const large = {
    entries: [...small.entries, { name: ".git", directory: true }],
  }
  assert.equal(folderState(undefined, true).load, true)
  assert.equal(folderState({}, true).open, false)
  assert.equal(folderState(small, true).open, true)
  assert.equal(folderState(small, false).open, false)
  assert.equal(folderState(large, true).open, false)
  assert.equal(folderState(large, true).collapsedCount, 21)
  assert.equal(folderState(large, true, true).open, true)
  assert.equal(folderState(small, true, false).open, false)
  assert.equal(folderState(undefined, false, true).load, true)
})

test("目标树只标记本目标，合并预览保留共享文件的归属和嵌套 Include", () => {
  const a = executable("app", "src/main.cpp", "20", [])
  const b = executable("test_app", "test/main.cpp", "", [a])
  for (const target of [a, b])
    target.sources = togglePath("/work", target.sources, "src/shared.cpp")
  a.includes = togglePath("/work", a.includes, "src")
  a.includes = togglePath("/work", a.includes, "src/detail")
  b.includes = togglePath("/work", b.includes, ".")
  const one = targetTree("/work", [a]).tree
  assert.equal(one.children.has("test"), false)
  assert.deepEqual(one.children.get("src")!.owners, ["app"])
  assert.deepEqual(one.children.get("src")!.children.get("detail")!.owners, [
    "app",
  ])
  const all = targetTree("/work", [a, b]).tree
  assert.deepEqual(all.owners, ["test_app"])
  assert.deepEqual(
    all.children.get("src")!.children.get("shared.cpp")!.owners,
    ["app", "test_app"],
  )
  b.sources = togglePath("/work", b.sources, "src/shared.cpp")
  assert.equal(b.sources.length, 1)
  assert.equal(a.sources.length, 2)
})
test("树上编辑保留作用域和外部路径，过滤构建目录", () => {
  assert.equal(localPath("/work", "/work/src/../inc/."), "inc")
  for (const p of ["/work-old/file", "../file", "src/../../file"])
    assert.equal(localPath("/work", p), undefined)
  const t = executable("app", "main.cpp", "", [])
  t.includes = [
    { value: "./include/", scope: "PUBLIC" },
    { value: "/usr/local/include", scope: "INTERFACE" },
    { value: "${x}", scope: "PRIVATE", dynamic: true },
  ]
  assert.deepEqual(targetTree("/work", [t]).outside, [
    "/usr/local/include",
    "${x}",
  ])
  assert.deepEqual(
    togglePath("/work", t.includes, "include"),
    t.includes.slice(1),
  )
  for (const name of [".git", "build", "build-debug", ".venv_cxx", "custom"])
    assert.ok(hiddenEntry({ name, directory: true }, name, "custom"))
  assert.ok(!hiddenEntry({ name: "src", directory: true }, "src", "custom"))
})
test("新增可执行文件可通过受管 CMake 往返校验，拒绝重复和非法名称", () => {
  const m = parseCmakeText(
    "project(sample LANGUAGES CXX)\nadd_executable(app main.cpp)",
  )
  for (const name of ["", "app", "clean", "a b", "bad)"])
    assert.throws(() => executable(name, "test/main.cpp", "", m.targets))
  const t = executable("test_app", "test/main.cpp", "20", m.targets)
  t.includes = togglePath("/work", t.includes, "src")
  m.targets.push(t)
  assert.deepEqual(cmakeSemanticIssues(m), [])
  const roundtrip = parseCmakeText(renderCmake(m))
  assert.equal(roundtrip.targets[1].compileFeatures[0].value, "cxx_std_20")
  assert.equal(roundtrip.targets[0].sources[0].value, "main.cpp")
})
test(
  "文件树仅列出当前层，拒绝访问工程外的文件及符号链接",
  { skip: process.platform !== "linux" },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "tree-test-"))
    t.after(() => rm(temp, { recursive: true, force: true }))
    const root = join(temp, "sample")
    await mkdir(join(root, "src"), { recursive: true })
    await writeFile(join(root, "src", "main.cpp"), "")
    await writeFile(join(temp, "outside"), "")
    await symlink(temp, join(root, "other"))
    assert.deepEqual(await treeFiles(root, "."), [
      { name: "src", directory: true },
    ])
    assert.equal(
      await treePath(root, "src/main.cpp", false),
      join(root, "src/main.cpp"),
    )
    await assert.rejects(treePath(root, "../outside", false))
    await assert.rejects(treePath(root, "other/outside", false))
    await assert.rejects(treeFiles(root, "other"))
  },
)

test("CMakeLists 树形预览按声明目录定位文件，动态项不生成虚假节点", () => {
  const file = {
    path: "modules/api/CMakeLists.txt", revision: "", hasProject: false,
    links: [], subdirs: [], packages: [], conditions: [], diagnostics: [],
    targets: [{
      name: "api", type: "STATIC", line: 1,
      sources: ["src/api.cpp", "../shared.cpp", "${GENERATED}"],
      includes: ["${CMAKE_CURRENT_SOURCE_DIR}/include"],
    }],
  }
  const {tree, outside} = targetTree("/work", previewTargets(file))
  const modules = tree.children.get("modules")!
  const api = modules.children.get("api")!
  assert.deepEqual(api.children.get("src")?.children.get("api.cpp")?.owners, ["api"])
  assert.deepEqual(api.children.get("include")?.owners, ["api"])
  assert.deepEqual(modules.children.get("shared.cpp")?.owners, ["api"])
  assert.deepEqual(outside, ["${GENERATED}"])
  assert.equal(file.targets[0].sources[0], "src/api.cpp")
})

test("单文件预览保留原解析器展开的源文件列表", () => {
  const doc = parseCmakeText("project(app)\nset(SRC a.cpp b.cpp)\nadd_executable(app ${SRC})\n")
  const [target] = previewTargets({
    path: "CMakeLists.txt", revision: "", hasProject: true,
    links: [], subdirs: [], packages: [], conditions: [], diagnostics: [],
    targets: [{ name: "app", type: "EXECUTABLE", line: 3, sources: ["${SRC}"], includes: [] }],
  }, doc.targets)
  assert.deepEqual(target.sources.map(s => s.value), ["a.cpp", "b.cpp"])
})
