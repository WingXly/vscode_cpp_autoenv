import { test } from "node:test"
import assert from "node:assert/strict"
import { decideRequest, planScope } from "../src/application/request"
import { parseCmakeText } from "../src/cmake"
import { defaults, type Options, type Project } from "../src/model"

function project(overrides: Partial<Project> = {}): Project {
  const cmake = parseCmakeText("project(sample CXX)\nadd_executable(app main.cpp)")
  return {
    root: "/work/sample",
    source: ["main.cpp"],
    entries: ["main.cpp"],
    existing: true,
    managed: true,
    formatted: true,
    options: { ...defaults },
    make: false,
    cmake,
    versions: {},
    standards: {},
    folders: [],
    snap: false,
    env: "",
    targets: [],
    ...overrides,
  }
}

test("请求解释：无修改的 validate 不执行，apply 恢复环境提升为 configure", () => {
  const p = project()
  const options: Options = { ...p.options }
  const none = decideRequest("validate", p, { options })
  assert.deepEqual(
    { requested: none.requested, execution: none.execution, pending: none.pendingConfigure },
    { requested: "none", execution: "none", pending: false },
  )
  assert.equal(planScope(none), "none")

  const restore = decideRequest("apply", p, { options })
  assert.equal(restore.requested, "none")
  assert.equal(restore.execution, "configure")
  assert.equal(planScope(restore), "configure")

  // 仅切换语言服务：validate 只执行 settings，不配置项目。
  const settings = decideRequest("validate", p, {
    options: { ...options, tidy: !options.tidy },
  })
  assert.equal(settings.requested, "settings")
  assert.equal(settings.execution, "settings")
  const applySettings = decideRequest("apply", p, {
    options: { ...options, tidy: !options.tidy },
  })
  assert.equal(applySettings.requested, "settings")
  assert.equal(applySettings.execution, "configure")
})

test("预览与执行使用同一范围算法，preview 仍只计划 requested", () => {
  const p = project({ needsConfigure: true })
  const options: Options = { ...p.options, cpp: "23" }
  const preview = decideRequest("preview", p, { options })
  const validate = decideRequest("validate", p, { options, cmake: p.cmake })
  assert.equal(preview.requested, validate.requested)
  assert.equal(preview.requested, "configure")
  assert.equal(planScope(preview), "configure")
  assert.equal(validate.execution, "configure")
  assert.equal(planScope(validate), "configure")
})

test("validate 的 pendingConfigure 仅在无改动且已有待配置标记时提升为 full", () => {
  const p = project({ needsConfigure: true })
  // Manual 草稿会剥离构建草稿；此时 scopeFor 为 none，旧的 pending 分支可触发。
  const manual = decideRequest("validate", p, {
    options: { ...p.options, mode: "Manual" },
  })
  assert.equal(manual.requested, "none")
  assert.equal(manual.pendingConfigure, true)
  assert.equal(manual.execution, "full")
  // 同一输入 preview 不做执行提升，apply 也不走 pending 分支。
  assert.equal(decideRequest("preview", p, { options: { ...p.options, mode: "Manual" } }).execution, "none")
  assert.equal(decideRequest("apply", p, { options: { ...p.options, mode: "Manual" } }).execution, "configure")
})

test("Manual 预览/验证丢弃陈旧构建草稿，apply 不做这个降级", () => {
  const p = project({ managed: false, needsConfigure: false })
  p.options = { ...p.options, mode: "Manual", cpp: "20", tidy: true }
  const stale: Options = {
    ...p.options,
    mode: "Manual",
    cpp: "17",
    compiler: "Clang",
    tidy: false,
    useVcpkg: true,
  }
  const preview = decideRequest("preview", p, { options: stale })
  assert.equal(preview.options.cpp, "20")
  assert.equal(preview.options.compiler, p.options.compiler)
  assert.equal(preview.options.useVcpkg, false)
  assert.equal(preview.options.tidy, false, "偏好项仍采用草稿值")
  assert.equal(preview.requested, "settings")

  const apply = decideRequest("apply", p, { options: stale })
  assert.equal(apply.options.cpp, "17")
  assert.equal(apply.options.compiler, "Clang")
  assert.equal(apply.options.useVcpkg, true)
})

test("依赖纯新增走 dependencies；删除或工具链变化回到 configure/full", () => {
  const p = project()
  p.options = {
    ...p.options,
    useVcpkg: true,
    ports: ["fmt"],
    links: { fmt: "fmt fmt::fmt" },
    linkChoices: { fmt: [{ target: "app", scope: "PUBLIC" }] },
  }
  const cmake = parseCmakeText(
    [
      "project(sample CXX)",
      "find_package(fmt CONFIG REQUIRED)",
      "add_executable(app main.cpp)",
      "target_link_libraries(app PRIVATE fmt::fmt)",
    ].join("\n"),
  )
  p.cmake = cmake
  p.dependencies = {
    platforms: ["x64-linux"],
    exists: true,
    native: "x64-linux",
    host: "x64-linux",
    installed: [{ name: "fmt", triplet: "x64-linux", version: "1" }],
  }
  const add: Options = {
    ...p.options,
    ports: ["fmt", "spdlog"],
    links: { fmt: "fmt fmt::fmt", spdlog: "spdlog spdlog::spdlog" },
    linkChoices: {
      fmt: [{ target: "app", scope: "PUBLIC" }],
      spdlog: [{ target: "app", scope: "PUBLIC" }],
    },
  }
  const addDoc = parseCmakeText(
    [
      "project(sample CXX)",
      "find_package(fmt CONFIG REQUIRED)",
      "find_package(spdlog CONFIG REQUIRED)",
      "add_executable(app main.cpp)",
      "target_link_libraries(app PRIVATE fmt::fmt spdlog::spdlog)",
    ].join("\n"),
  )
  const added = decideRequest("validate", p, { options: add, cmake: addDoc })
  assert.equal(added.requested, "dependencies")
  assert.equal(added.execution, "dependencies")

  const removed = decideRequest("validate", p, {
    options: { ...p.options, ports: [], links: {}, linkChoices: {} },
  })
  assert.equal(removed.requested, "configure")
  const toolchain = decideRequest("validate", p, {
    options: { ...p.options, compiler: "Clang" },
  })
  assert.equal(toolchain.requested, "full")
})
