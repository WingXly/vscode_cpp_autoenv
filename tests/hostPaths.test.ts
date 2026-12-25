import { test } from "node:test"
import assert from "node:assert/strict"
import { dirname, join, resolve } from "node:path"
import { projectRelative } from "../src/host/paths"
import { normalizeGraphPath } from "../src/cmakeGraph"

test("宿主相对路径身份按真实路径段判断，不用字符串前缀", () => {
  const root = resolve("work", "cpp plus")
  assert.equal(projectRelative(root, root), "")
  assert.equal(projectRelative(root, join(root, "src", "a.cpp")), "src/a.cpp")
  assert.equal(projectRelative(root, root + "-sibling"), undefined)
  assert.equal(projectRelative(root, join(root, "..hidden")), "..hidden")
  assert.equal(projectRelative(root, dirname(root)), undefined)
  assert.equal(projectRelative(root, dirname(root) + "/outside"), undefined)
})

test("仅在 Windows 宿主把路径分隔符转为正斜杠，Linux 保留名字中的反斜杠", () => {
  const root = resolve("work", "cpp plus")
  assert.equal(
    projectRelative(root, join(root, "a\\b.cpp")),
    process.platform === "win32" ? "a/b.cpp" : "a\\b.cpp",
  )
})

test("CMake 图路径只做词法根内身份，根自身不是图节点，越界拒绝", () => {
  const root = resolve("work", "cpp plus")
  assert.equal(normalizeGraphPath(root, join(root, "app", "CMakeLists.txt")), "app/CMakeLists.txt")
  assert.equal(normalizeGraphPath(root, root), undefined)
  assert.equal(normalizeGraphPath(root, join(root, "..hidden")), "..hidden")
  assert.equal(normalizeGraphPath(root, join(root, "..", "other", "CMakeLists.txt")), undefined)
  assert.equal(normalizeGraphPath(root, "sub/../CMakeLists.txt"), "CMakeLists.txt")
})
