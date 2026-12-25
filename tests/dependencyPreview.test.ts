import { test } from "node:test"
import assert from "node:assert/strict"
import { parseCmakeText } from "../src/cmake"
import { dependencyPreview } from "../src/dependencyPreview"
import { setModuleTargets, setPackageTargets } from "../src/deps"
import type { LinkChoice } from "../src/model"

test("预览反映新的链接作用域，保留同一目标各组件的作用域，过滤其他依赖", () => {
  const model = parseCmakeText(`project(demo)
find_package(fmt CONFIG REQUIRED)
add_executable(app app.cpp)
add_library(lib STATIC lib.cpp)
target_link_libraries(app PRIVATE fmt::fmt PUBLIC fmt::other unrelated)
target_link_libraries(lib PRIVATE fmt::fmt)`)
  const value = "fmt fmt::fmt fmt::other"
  const choices: LinkChoice[] = [
    { target: "app", scope: "PRIVATE" },
    { target: "lib", scope: "PUBLIC", libs: ["fmt::fmt"] },
  ]
  const after = setPackageTargets(model, value, value, choices)
  const text = dependencyPreview(after, "", value, choices)
  assert.match(text, /find_package\(fmt CONFIG REQUIRED\)/)
  assert.match(text, /app\s+PRIVATE fmt::fmt\s+PUBLIC fmt::other/)
  assert.match(text, /lib\s+PUBLIC fmt::fmt\s*\)/)
  assert.doesNotMatch(text, /unrelated/)
  assert.equal(model.targets[1].links[0].scope, "PRIVATE")
})

test("pkg-config 预览使用生成的导入目标并排除未选目标", () => {
  const model = parseCmakeText(
    "project(demo)\nadd_executable(app app.cpp)\nadd_library(other STATIC other.cpp)",
  )
  const choices: LinkChoice[] = [{ target: "app", scope: "PRIVATE" }]
  const after = setModuleTargets(model, "libcurl", choices)
  const text = dependencyPreview(after, "libcurl", "", choices)
  const prefix = after.pkgConfig[0].prefix
  assert.ok(
    text.includes(
      "pkg_check_modules(" + prefix + " REQUIRED IMPORTED_TARGET libcurl)",
    ),
  )
  assert.ok(text.includes("PRIVATE PkgConfig::" + prefix))
  assert.doesNotMatch(text, /other/)
})
