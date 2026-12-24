import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { initCmakeSyntax, parseCmakeSyntax } from "../src/cmakeSyntax"
import { evaluateCondition, scanCmakeGraph } from "../src/cmakeGraph"
import { applyLocalEdit } from "../src/cmakeLocalEdit"
import type { SyntaxArg } from "../src/cmakeSyntax"

const arg = (value: string, quoted = false): SyntaxArg => ({
  value,
  raw: quoted ? JSON.stringify(value) : value,
  quoted,
  range: [0, 0],
})

test("WASM 解析保留嵌套 if 分支、注释与非 ASCII 范围", async () => {
  await initCmakeSyntax()
  const text = [
    "project(demo CXX)",
    "# 注释",
    "if(A AND B)",
    '  add_executable(app "a b.cpp")',
    "elseif(NOT A)",
    '  message("中文")',
    "else()",
    "  add_library(lib STATIC lib.cpp)",
    "endif()",
    "",
  ].join("\r\n")
  const syntax = parseCmakeSyntax(text)
  assert.equal(syntax.hasError, false)
  const block = syntax.nodes.find((n) => n.kind === "if")
  assert.ok(block && block.kind === "if")
  assert.equal(block.branches.length, 3)
  assert.deepEqual(
    block.branches.map((b) => b.condition?.map((a) => a.value)),
    [["A", "AND", "B"], ["NOT", "A"], undefined],
  )
  assert.equal(block.branches[2].nodes[0].kind, "command")
  assert.equal(
    text.slice(block.range[0], block.range[1]).endsWith("endif()"),
    true,
  )
  assert.equal(
    text
      .slice(block.branches[1].range[0], block.branches[1].range[1])
      .includes("中文"),
    true,
  )
})

test("条件求值区分成立、不成立与未知", () => {
  const vars = new Map<string, string | undefined>([
    ["ON", "TRUE"],
    ["OFF", "FALSE"],
    ["NAME", "demo"],
    ["X", "ok"],
  ])
  const targets = new Set(["app"])
  assert.equal(
    evaluateCondition(
      [arg("ON"), arg("AND"), arg("DEFINED"), arg("NAME")],
      vars,
      targets,
    ),
    true,
  )
  assert.equal(
    evaluateCondition(
      [arg("OFF"), arg("OR"), arg("TARGET"), arg("app")],
      vars,
      targets,
    ),
    true,
  )
  assert.equal(evaluateCondition([arg("NOT"), arg("OFF")], vars, targets), true)
  assert.equal(
    evaluateCondition(
      [arg("NAME"), arg("STREQUAL"), arg("other")],
      vars,
      targets,
    ),
    false,
  )
  // Constants must not be looked up as unset variables.
  assert.equal(evaluateCondition([arg("TRUE")], vars, targets), true)
  assert.equal(evaluateCondition([arg("OFF")], vars, targets), false)
  // Quoted variable references are expanded before string comparison.
  assert.equal(
    evaluateCondition(
      [arg("${X}", true), arg("STREQUAL"), arg("ok", true)],
      vars,
      targets,
    ),
    true,
  )
  // Parentheses and AND-before-OR precedence.
  assert.equal(
    evaluateCondition(
      [arg("("), arg("A"), arg("OR"), arg("B"), arg(")"), arg("AND"), arg("C")],
      new Map([
        ["A", "true"],
        ["B", "false"],
        ["C", "false"],
      ]),
      targets,
    ),
    false,
  )
  // Unsupported expressions remain unknown; an undefined top-level variable
  // follows CMake's false semantics instead.
  assert.equal(evaluateCondition([arg("UNKNOWN")], vars, targets), false)
  assert.equal(
    evaluateCondition([arg("EXISTS"), arg("/tmp/x")], vars, targets),
    "unknown",
  )
  assert.equal(
    evaluateCondition(
      [arg("ON"), arg("AND"), arg("EXISTS"), arg("/tmp/x")],
      vars,
      targets,
    ),
    "unknown",
  )
  assert.equal(
    evaluateCondition(
      [arg("OFF"), arg("AND"), arg("EXISTS"), arg("/tmp/x")],
      vars,
      targets,
    ),
    false,
  )
})

test("多入口共享节点、条件边与失效入口不退回根目录", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-graph-"))
  try {
    await fs.mkdir(join(root, "examples/app"), { recursive: true })
    await fs.mkdir(join(root, "lib"), { recursive: true })
    await fs.mkdir(join(root, "examples/off"), { recursive: true })
    await fs.writeFile(
      join(root, "examples/app/CMakeLists.txt"),
      [
        "project(app CXX)",
        "set(USE_LIB ON)",
        "set(OFF OFF)",
        "if(USE_LIB)",
        "  add_subdirectory(../../lib lib)",
        "  add_executable(app main.cpp)",
        "endif()",
        "if(OFF)",
        "  add_subdirectory(../off off)",
        "endif()",
        "",
      ].join("\n"),
    )
    await fs.writeFile(
      join(root, "lib/CMakeLists.txt"),
      "project(lib CXX)\nadd_library(lib STATIC lib.cpp)\ntarget_link_libraries(lib PRIVATE fmt::fmt)\n",
    )
    await fs.writeFile(
      join(root, "examples/off/CMakeLists.txt"),
      "project(off CXX)\nadd_executable(off main.cpp)\n",
    )
    const options = {
      build: "Debug",
      directory: "build",
      targetEnv: "native",
      compiler: "GCC",
    } as any
    const graph = await scanCmakeGraph(
      root,
      options,
      {},
      "examples/app/CMakeLists.txt",
    )
    assert.equal(graph.selected.build, "examples/app/CMakeLists.txt")
    assert.equal(graph.files.length, 3)
    const lib = graph.nodes.find((n) => n.path === "lib/CMakeLists.txt")
    assert.equal(lib?.build, "on")
    const edge = graph.edges.find((e) => e.to === "lib/CMakeLists.txt")
    assert.equal(edge?.status, "on")
    const offEdge = graph.edges.find(
      (e) => e.to === "examples/off/CMakeLists.txt",
    )
    assert.ok(!offEdge || offEdge.status === "off")

    const bad = await scanCmakeGraph(root, options, {
      build: "deleted/CMakeLists.txt",
    })
    assert.equal(bad.selected.build, undefined)
    assert.ok(bad.diagnostics.some((d) => d.includes("已失效")))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("局部编辑只改目标范围，保留其他分支与注释", async () => {
  const text = [
    "project(app CXX)",
    "  add_executable(app main.cpp)",
    "if(DEBUG)",
    "  # keep this comment",
    "else()",
    "  add_executable(other release.cpp)",
    "endif()",
    "target_link_libraries(app PRIVATE fmt::fmt)",
    "",
  ].join("\n")
  const added = await applyLocalEdit(text, {
    op: "addSource",
    target: "app",
    value: "src/a.cpp",
  })
  assert.match(added, /add_executable\(app main\.cpp "src\/a\.cpp"\)/)
  assert.match(added, /add_executable\(other release\.cpp\)/)
  assert.equal(added.replace(' "src/a.cpp"', ""), text)

  const linked = await applyLocalEdit(text, {
    op: "addLink",
    target: "app",
    value: "spdlog::spdlog",
  })
  assert.equal(
    linked,
    text.replace(
      "  add_executable(app main.cpp)\n",
      "  add_executable(app main.cpp)\n  target_link_libraries(app PRIVATE spdlog::spdlog)\n",
    ),
  )
  const removed = await applyLocalEdit(text, {
    op: "removeLink",
    target: "app",
    value: "fmt::fmt",
  })
  assert.equal(
    removed,
    text.replace("target_link_libraries(app PRIVATE fmt::fmt)\n", ""),
  )
})

test("入口通过变量的上级目录调用仍能建立关系", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-graph-up-"))
  try {
    await fs.mkdir(join(root, "examples/app"), { recursive: true })
    await fs.writeFile(
      join(root, "CMakeLists.txt"),
      "project(kernel C CXX)\nadd_library(kernel STATIC kernel.c)\n",
    )
    await fs.writeFile(
      join(root, "examples/app/CMakeLists.txt"),
      [
        "project(example CXX)",
        'set(KERNEL_PATH "../../")',
        "add_subdirectory(${KERNEL_PATH} KERNEL)",
        "add_executable(example main.cpp)",
        "target_link_libraries(example PRIVATE kernel)",
        "",
      ].join("\n"),
    )
    const graph = await scanCmakeGraph(
      root,
      {
        build: "Debug",
        directory: "build",
        targetEnv: "native",
        compiler: "GCC",
      } as any,
      {},
      "examples/app/CMakeLists.txt",
    )
    const edge = graph.edges.find((e) => e.to === "CMakeLists.txt")
    assert.equal(edge?.from, "examples/app/CMakeLists.txt")
    assert.equal(edge?.status, "on")
    assert.equal(
      graph.nodes.find((n) => n.path === "CMakeLists.txt")?.build,
      "on",
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("条件常量、引号展开、括号优先级与未知 else 在关系图中生效", async () => {
  await initCmakeSyntax()
  const expr = (source: string) => {
    const block = parseCmakeSyntax(`if(${source})\nendif()`).nodes.find(
      (n) => n.kind === "if",
    )
    assert.ok(block && block.kind === "if")
    const vars = new Map<string, string | undefined>([
      ["A", "true"],
      ["B", "false"],
      ["C", "false"],
      ["X", "ok"],
    ])
    return evaluateCondition(block.branches[0].condition ?? [], vars, new Set())
  }
  assert.equal(expr("TRUE"), true)
  assert.equal(expr("OFF"), false)
  assert.equal(expr('"${X}" STREQUAL "ok"'), true)
  assert.equal(expr("(A OR B) AND C"), false)
  assert.equal(expr('EXISTS "/no/such/path"'), "unknown")

  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-graph-if-"))
  try {
    for (const name of ["lib", "off", "u", "e"])
      await fs.mkdir(join(root, name), { recursive: true })
    for (const name of ["lib", "off", "u", "e"])
      await fs.writeFile(
        join(root, name, "CMakeLists.txt"),
        `project(${name} CXX)\n`,
      )
    await fs.writeFile(
      join(root, "CMakeLists.txt"),
      [
        "project(root CXX)",
        "if(TRUE)",
        "  add_subdirectory(lib lib)",
        "else()",
        "  add_subdirectory(off off)",
        "endif()",
        'if(EXISTS "/no/such/path")',
        "  add_subdirectory(u u)",
        "else()",
        "  add_subdirectory(e e)",
        "endif()",
        "",
      ].join("\n"),
    )
    const graph = await scanCmakeGraph(
      root,
      {
        build: "Debug",
        directory: "build",
        targetEnv: "native",
        compiler: "GCC",
      } as any,
      {},
      "CMakeLists.txt",
    )
    const status = (to: string) =>
      graph.edges.find((edge) => edge.to === to + "/CMakeLists.txt")?.status
    assert.equal(status("lib"), "on")
    assert.equal(status("off"), "off")
    assert.equal(status("u"), "unknown")
    assert.equal(status("e"), "unknown")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("比较字面量、数字和逻辑运算遵循 CMake 语义", async () => {
  await initCmakeSyntax()
  for (const [expr, want] of [
    ["GCC STREQUAL Clang", false],
    ["PORT STREQUAL TEMPLATE", true],
    ["TRUE OR FALSE AND FALSE", false],
    ['"abc"', false],
    ["2", true],
    ["(TRUE OR FALSE) AND FALSE", false],
  ] as const) {
    const node = parseCmakeSyntax("if(" + expr + ")\nendif()\n").nodes[0]
    assert.ok(node.kind === "if")
    assert.equal(
      evaluateCondition(node.args, new Map([["PORT", "TEMPLATE"]])),
      want,
      expr,
    )
  }
})
test("局部编辑保护条件、别名、接口、注释及旧式链接", async () => {
  const edit = { op: "addLink" as const, target: "app", value: "m" }
  await assert.rejects(
    applyLocalEdit("if(X)\nadd_library(app STATIC a.c)\nendif()\n", edit),
  )
  await assert.rejects(applyLocalEdit("add_library(app ALIAS vendor)\n", edit))
  assert.equal(
    await applyLocalEdit("add_library(app INTERFACE) # header\r\n", edit),
    "add_library(app INTERFACE) # header\r\ntarget_link_libraries(app INTERFACE m)\r\n",
  )
  assert.match(
    await applyLocalEdit(
      "add_executable(app a.c)\ntarget_link_libraries(app dl)\n",
      edit,
    ),
    /target_link_libraries\(app m\)/,
  )
})

test("未知分支合并与不同入口的共享目录", async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), "graph-roles-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const dir of ["app", "lib", "tests", "other", "app/build"]) {
    await fs.mkdir(join(root, dir), { recursive: true })
    await fs.writeFile(join(root, dir, "CMakeLists.txt"), "")
  }
  await fs.writeFile(
    join(root, "app", "CMakeLists.txt"),
    [
      "project(app)",
      "if(EXISTS x)",
      "set(A ON)",
      "set(B ON)",
      "elseif(FALSE)",
      "set(A OFF)",
      "else()",
      "set(A ON)",
      "endif()",
      "if(A)",
      "add_subdirectory(../lib lib)",
      "endif()",
      "if(B)",
      "add_subdirectory(../other other)",
      "endif()",
    ].join("\n") + "\n",
  )
  await fs.writeFile(
    join(root, "tests", "CMakeLists.txt"),
    "project(tests)\nadd_subdirectory(../lib lib)\n",
  )
  const graph = await scanCmakeGraph(
    root,
    { directory: "app/build" } as any,
    { test: "tests/CMakeLists.txt" },
    "app/CMakeLists.txt",
  )
  assert.equal(graph.files.length, 4)
  const lib = graph.nodes.filter((n) => n.path === "lib/CMakeLists.txt")
  assert.equal(lib.length, 1)
  assert.equal(lib[0].build, "on")
  assert.equal(lib[0].test, "on")
  assert.equal(
    graph.nodes.find((n) => n.path === "other/CMakeLists.txt")?.build,
    "unknown",
  )
})
test("源文件和头文件路径局部修改后可回滚，拒绝写入过期版本", async (t) => {
  const { commit, restore } = await import("../src/io")
  const root = await fs.mkdtemp(join(tmpdir(), "graph-edit-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = "CMakeLists.txt",
    snapshot = join(root, "snapshot.json")
  const before = "# 项目 🛠\r\nadd_library(core STATIC a.c) # note\r\n"
  await fs.writeFile(join(root, file), before)
  const src = await applyLocalEdit(before, {
    op: "addSource",
    target: "core",
    value: "lib/b.c",
  })
  const after = await applyLocalEdit(src, {
    op: "addInclude",
    target: "core",
    value: "include dir",
  })
  assert.ok(
    after.includes(
      'a.c "lib/b.c") # note\r\ntarget_include_directories(core PRIVATE "include dir")',
    ),
  )
  assert.equal(
    await applyLocalEdit(after, {
      op: "removeInclude",
      target: "core",
      value: "include dir",
    }),
    src,
  )
  const changes = [{ file, before, after }]
  await commit(root, changes, snapshot)
  await assert.rejects(commit(root, changes, snapshot))
  await restore(root, snapshot)
  assert.equal(await fs.readFile(join(root, file), "utf8"), before)
})
