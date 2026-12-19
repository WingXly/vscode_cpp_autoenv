import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import {
  CMAKE_MARKER,
  cmakeSemanticIssues,
  emptyCmakeModel,
  isDynamic,
  isManagedCmake,
  parseCmakeProject,
  parseCmakeText,
  renderCmake,
} from "../src/cmake"
import type {
  CmakeModel,
  CmakeScope,
  CmakeScopedValue,
  CmakeTarget,
  CmakeTargetType,
  CmakeValue,
} from "../src/cmake"

const sv = (scope: CmakeScope, ...values: string[]): CmakeScopedValue[] =>
  values.map((value) => ({ value, scope }))
const dv = (scope: CmakeScope, ...values: string[]): CmakeScopedValue[] =>
  values.map((value) => ({ value, scope, dynamic: true }))
const pv = (...values: string[]): CmakeValue[] => values.map((value) => ({ value }))

function target(model: CmakeModel, name: string): CmakeTarget {
  const t = model.targets.find((x) => x.name === name)
  assert.ok(t, `target ${name} should exist`)
  return t
}

function baseTarget(name: string, type: CmakeTargetType): CmakeTarget {
  return {
    name,
    type,
    sources: [],
    includes: [],
    compileFeatures: [],
    defines: [],
    compileOptions: [],
    linkOptions: [],
    links: [],
  }
}

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cpp-plus-cmake-"))
  for (const [name, content] of Object.entries(files)) {
    const full = join(root, name)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, content)
  }
  return root
}

test("受管标记判断与动态表达式检测", () => {
  assert.equal(CMAKE_MARKER, "# cpp-plus-format: 1")
  assert.equal(isManagedCmake(CMAKE_MARKER + "\nproject(app)\n"), true)
  assert.equal(isManagedCmake("\uFEFF" + CMAKE_MARKER + "\r\nproject(app)\r\n"), true)
  assert.equal(isManagedCmake("  " + CMAKE_MARKER + "  \nproject(app)\n"), true)
  assert.equal(isManagedCmake(CMAKE_MARKER + "\rproject(app)\r"), true)
  assert.equal(isManagedCmake("\n" + CMAKE_MARKER + "\nproject(app)\n"), false)
  assert.equal(isManagedCmake("cmake_minimum_required(VERSION 3.20)\n" + CMAKE_MARKER + "\n"), false)
  assert.equal(isManagedCmake("# cpp-plus-format: 2\n"), false)
  assert.equal(isManagedCmake(CMAKE_MARKER + " extra\n"), false)
  assert.equal(isManagedCmake(""), false)

  for (const value of [
    "${VAR}",
    "prefix/${VAR}/x",
    "$<TARGET_FILE:app>",
    "$ENV{HOME}",
    "$CACHE{FOO}",
  ]) {
    assert.equal(isDynamic(value), true, value)
  }
  for (const value of ["src/main.cpp", "plain", "$", "$VAR", "a$b", ""]) {
    assert.equal(isDynamic(value), false, value)
  }
})

test("emptyCmakeModel 默认值与空模型 render 幂等", () => {
  const empty = emptyCmakeModel("")
  assert.deepEqual(empty, {
    format: 1,
    project: "app",
    languages: [],
    minimum: "3.20",
    targets: [],
    packages: [],
    pkgConfig: [],
    unsupported: [],
    files: [],
  })
  assert.equal(emptyCmakeModel("demo").project, "demo")

  const text = renderCmake(empty)
  assert.equal(
    text,
    [CMAKE_MARKER, "cmake_minimum_required(VERSION 3.20)", "project(app)", ""].join("\n"),
  )
  // A canonical file without LANGUAGES means "no languages"; unmanaged text defaults to C/CXX.
  const back = parseCmakeText(text)
  assert.deepEqual(back.languages, [])
  assert.equal(renderCmake(back), text)
})

test("常见混合 CMakeLists：目标、属性、多 scope、包与 pkg-config", () => {
  const text = [
    "# mixed project",
    "cmake_minimum_required(VERSION 3.20)",
    "project(mixed LANGUAGES C CXX)",
    "find_package(fmt REQUIRED)",
    "find_package(Boost 1.82 COMPONENTS system thread)",
    "pkg_check_modules(CPPPLUS_0 REQUIRED IMPORTED_TARGET zlib)",
    "add_executable(app",
    "  src/main.cpp",
    "  src/util.cpp",
    ")",
    "target_sources(app PRIVATE",
    "  src/extra.cpp # trailing comment",
    ")",
    "target_include_directories(app",
    "  PRIVATE include",
    "  PUBLIC src/api",
    "  INTERFACE third_party/iface",
    ")",
    "target_compile_features(app PRIVATE cxx_std_20)",
    "target_compile_definitions(app PRIVATE APP_VERSION=2 -DDEBUG=1)",
    "target_compile_options(app PRIVATE -Wall -Wextra)",
    "target_link_options(app PRIVATE -Wl,--as-needed)",
    "target_link_libraries(app PRIVATE fmt::fmt PUBLIC zlib INTERFACE Threads::Threads)",
    "add_library(core STATIC core/lib.cpp)",
    "add_library(shared SHARED shared.cpp)",
    "add_library(mod MODULE mod.cpp)",
    "add_library(obj OBJECT obj.cpp)",
    "add_library(plain plain.cpp)",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.equal(model.format, 1)
  assert.equal(model.project, "mixed")
  assert.deepEqual(model.languages, ["C", "CXX"])
  assert.equal(model.minimum, "3.20")
  assert.deepEqual(model.files, ["CMakeLists.txt"])
  assert.deepEqual(model.unsupported, [])
  assert.deepEqual(model.packages, [
    { name: "fmt", args: ["REQUIRED"], required: true },
    { name: "Boost", args: ["1.82", "COMPONENTS", "system", "thread"], required: false },
  ])
  assert.deepEqual(model.pkgConfig, [{ prefix: "CPPPLUS_0", modules: pv("zlib") }])

  const app = target(model, "app")
  assert.equal(app.type, "EXECUTABLE")
  assert.deepEqual(app.sources, sv("PRIVATE", "src/main.cpp", "src/util.cpp", "src/extra.cpp"))
  assert.deepEqual(app.includes, [
    ...sv("PRIVATE", "include"),
    ...sv("PUBLIC", "src/api"),
    ...sv("INTERFACE", "third_party/iface"),
  ])
  assert.deepEqual(app.compileFeatures, sv("PRIVATE", "cxx_std_20"))
  assert.deepEqual(app.defines, sv("PRIVATE", "APP_VERSION=2", "DEBUG=1"))
  assert.deepEqual(app.compileOptions, sv("PRIVATE", "-Wall", "-Wextra"))
  assert.deepEqual(app.linkOptions, sv("PRIVATE", "-Wl,--as-needed"))
  assert.deepEqual(app.links, [
    ...sv("PRIVATE", "fmt::fmt"),
    ...sv("PUBLIC", "zlib"),
    ...sv("INTERFACE", "Threads::Threads"),
  ])
  assert.deepEqual(model.targets.map((t) => [t.name, t.type]), [
    ["app", "EXECUTABLE"],
    ["core", "STATIC"],
    ["shared", "SHARED"],
    ["mod", "MODULE"],
    ["obj", "OBJECT"],
    ["plain", "DEFAULT"],
  ])
  assert.deepEqual(target(model, "core").sources, sv("PRIVATE", "core/lib.cpp"))
  assert.deepEqual(model.targets[4].sources, sv("PRIVATE", "obj.cpp"))
  assert.deepEqual(model.targets[5].sources, sv("PRIVATE", "plain.cpp"))

  const rendered = renderCmake(model)
  assert.equal(rendered.split("\n")[0], CMAKE_MARKER)
  assert.ok(!rendered.includes("\r"))
  assert.ok(rendered.endsWith("\n") && !rendered.endsWith("\n\n"))
  assert.ok(rendered.includes("cmake_minimum_required(VERSION 3.20)\nproject(mixed LANGUAGES C CXX)\n"))
  assert.ok(rendered.includes("find_package(fmt REQUIRED)\nfind_package(Boost 1.82 COMPONENTS system thread)\n"))
  assert.ok(rendered.includes("pkg_check_modules(CPPPLUS_0 REQUIRED IMPORTED_TARGET zlib)\n\n"))
  assert.ok(
    rendered.includes(
      [
        "add_executable(app)",
        "target_sources(app PRIVATE",
        "    src/main.cpp",
        "    src/util.cpp",
        "    src/extra.cpp",
        ")",
        "",
        "target_include_directories(app PRIVATE",
        "    include",
        ")",
        "",
        "target_include_directories(app PUBLIC",
        "    src/api",
        ")",
        "",
        "target_include_directories(app INTERFACE",
        "    third_party/iface",
        ")",
        "",
        "target_compile_features(app PRIVATE",
        "    cxx_std_20",
        ")",
        "",
        "target_compile_definitions(app PRIVATE",
        "    APP_VERSION=2",
        "    DEBUG=1",
        ")",
        "",
        "target_compile_options(app PRIVATE",
        "    -Wall",
        "    -Wextra",
        ")",
        "",
        "target_link_options(app PRIVATE",
        "    -Wl,--as-needed",
        ")",
        "",
        "target_link_libraries(app PRIVATE",
        "    fmt::fmt",
        ")",
        "",
        "target_link_libraries(app PUBLIC",
        "    zlib",
        ")",
        "",
        "target_link_libraries(app INTERFACE",
        "    Threads::Threads",
        ")",
        "",
        "add_library(core STATIC)",
      ].join("\n"),
    ),
  )
  assert.ok(rendered.includes("add_library(shared SHARED)\n"))
  assert.ok(rendered.includes("add_library(mod MODULE)\n"))
  assert.ok(rendered.includes("add_library(obj OBJECT)\n"))
  assert.ok(rendered.includes("add_library(plain)\n"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})

test("注释、引号、bracket 参数、转义与动态值保留/过滤", () => {
  const text = [
    "# leading comment with add_executable(fake fake.cpp)",
    "#[=[ bracket comment",
    "add_executable(also_fake fake.cpp)",
    "]=]",
    "add_executable(app # trailing comment",
    '  "src/hello world.cpp"',
    "  [[src/bracket arg.cpp]]",
    "  [=[src/eq bracket.cpp]=]",
    "  src/plain.cpp",
    ")",
    "#[[ another",
    "   add_library(ghost STATIC ghost.cpp)",
    "]]",
    "target_sources(app PRIVATE",
    '  "src/quote\\"name.cpp"',
    ")",
    "target_include_directories(app PRIVATE",
    '  "${EXTRA_INCLUDE}"',
    "  ${CMAKE_CURRENT_SOURCE_DIR}/gen",
    "  src/static",
    ")",
    "target_compile_options(app PRIVATE",
    "  -O2",
    '  "$<$<CONFIG:Debug>:-g>"',
    "  $ENV{EXTRA_FLAGS}",
    '  "C:\\\\tools\\\\inc"',
    ")",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.deepEqual(model.unsupported, [])
  assert.deepEqual(model.targets.map((t) => t.name), ["app"])
  const app = model.targets[0]
  assert.deepEqual(app.sources, [
    ...sv("PRIVATE", "src/hello world.cpp"),
    ...sv("PRIVATE", "src/bracket arg.cpp"),
    ...sv("PRIVATE", "src/eq bracket.cpp"),
    ...sv("PRIVATE", "src/plain.cpp"),
    ...sv("PRIVATE", 'src/quote"name.cpp'),
  ])
  assert.deepEqual(app.includes, [
    { value: "${EXTRA_INCLUDE}", scope: "PRIVATE", dynamic: true },
    ...sv("PRIVATE", "gen", "src/static"),
  ])
  assert.deepEqual(app.compileOptions, [
    ...sv("PRIVATE", "-O2"),
    { value: "$<$<CONFIG:Debug>:-g>", scope: "PRIVATE", dynamic: true },
    { value: "$ENV{EXTRA_FLAGS}", scope: "PRIVATE", dynamic: true },
    ...sv("PRIVATE", "C:\\tools\\inc"),
  ])

  const rendered = renderCmake(model)
  assert.ok(!rendered.includes("${EXTRA_INCLUDE}"))
  assert.ok(!rendered.includes("$<"))
  assert.ok(!rendered.includes("$ENV"))
  assert.ok(!rendered.includes("add_executable(fake"))
  assert.ok(!rendered.includes("ghost"))
  assert.ok(rendered.includes('    "C:\\\\tools\\\\inc"\n'))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
  const back = parseCmakeText(rendered)
  for (const list of [
    back.targets[0].sources,
    back.targets[0].includes,
    back.targets[0].compileOptions,
  ]) {
    assert.ok(list.every((v) => !v.dynamic && !isDynamic(v.value)))
  }
  assert.deepEqual(
    back.targets[0].compileOptions.map((v) => v.value),
    ["-O2", "C:\\tools\\inc"],
  )
})

test("嵌套括号、行注释与多行命令不影响后续命令识别", () => {
  const text = [
    "if(NOT (A AND (B OR C)))",
    "  add_executable(nested_hidden hidden.cpp)",
    "endif()",
    'message(STATUS (nested (deep (parens))) "still ) inside quotes" # ) comment',
    ")",
    "add_executable(app main.cpp)",
    "",
  ].join("\n")
  const model = parseCmakeText(text, "nested/CMakeLists.txt")
  assert.deepEqual(model.targets.map((t) => t.name), ["app"])
  assert.deepEqual(target(model, "app").sources, sv("PRIVATE", "main.cpp"))
  assert.deepEqual(
    model.unsupported.map((u) => [u.file, u.line, u.command]),
    [
      ["nested/CMakeLists.txt", 1, "if"],
      ["nested/CMakeLists.txt", 4, "message"],
    ],
  )
  assert.match(model.unsupported[0].reason ?? "", /if/)
  assert.match(model.unsupported[1].reason ?? "", /unsupported/)
})

test("scope 缺失默认 PRIVATE、非链接去重，链接保留重复与顺序", () => {
  const text = [
    "add_executable(app)",
    'target_sources(app a.cpp a.cpp "" ./a.cpp PRIVATE b.cpp PRIVATE b.cpp PUBLIC a.cpp)',
    "target_compile_options(app -O2 -O2)",
    "target_compile_definitions(app PRIVATE -DFOO -DFOO=1 FOO)",
    "target_link_libraries(app fmt fmt PRIVATE bar)",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.deepEqual(model.unsupported, [])
  const app = target(model, "app")
  assert.deepEqual(app.sources, [...sv("PRIVATE", "a.cpp", "b.cpp"), ...sv("PUBLIC", "a.cpp")])
  assert.deepEqual(app.compileOptions, sv("PRIVATE", "-O2"))
  assert.deepEqual(app.defines, sv("PRIVATE", "FOO", "FOO=1"))
  assert.deepEqual(app.links, sv("PRIVATE", "fmt", "fmt", "bar"))
  const rendered = renderCmake(model)
  const back = parseCmakeText(rendered)
  assert.deepEqual(back.targets, model.targets)
  assert.equal(renderCmake(back), rendered)
})

test("不支持的命令、IMPORTED/ALIAS/INTERFACE 目标与复杂 target_* 写法", () => {
  const text = [
    'option(ENABLE_TESTS "build tests" ON)',
    "include(CTest)",
    "add_executable(app main.cpp)",
    "add_library(imp STATIC IMPORTED)",
    "add_library(alias ALIAS app)",
    "add_library(iface INTERFACE)",
    "add_executable(imp_exe IMPORTED)",
    "target_sources(app PRIVATE FILE_SET HEADERS TYPE HEADERS BASE_DIRS include FILES include/a.h)",
    "target_sources(app PRIVATE extra.cpp)",
    "target_include_directories(app SYSTEM PUBLIC /usr/include)",
    "target_include_directories(app BEFORE PRIVATE vendor)",
    "target_include_directories(app PRIVATE generated AFTER include2)",
    "target_link_libraries(app PRIVATE debug fmt)",
    "target_link_libraries(app PRIVATE optimized fmt)",
    "target_link_libraries(app PRIVATE general fmt)",
    "target_link_libraries(app PRIVATE LINK_PUBLIC fmt)",
    "target_link_libraries(app PRIVATE normal)",
    "target_sources(ghost PRIVATE x.cpp)",
    "target_sources(${UNKNOWN_TARGET} PRIVATE y.cpp)",
    "",
  ].join("\n")
  const model = parseCmakeText(text, "sub/CMakeLists.txt", "sub")
  assert.deepEqual(model.targets.map((t) => t.name), ["app"])
  const app = model.targets[0]
  assert.deepEqual(app.sources, sv("PRIVATE", "sub/main.cpp", "sub/extra.cpp"))
  assert.deepEqual(app.includes, [])
  assert.deepEqual(app.links, sv("PRIVATE", "normal"))

  const commands = model.unsupported.map((u) => u.command)
  assert.deepEqual(
    commands.filter((c) => c === "add_library").length,
    3,
  )
  assert.deepEqual(
    commands.filter((c) => c === "add_executable").length,
    1,
  )
  assert.deepEqual(
    commands.filter((c) => c === "target_sources").length,
    3,
  )
  assert.deepEqual(
    commands.filter((c) => c === "target_include_directories").length,
    3,
  )
  assert.deepEqual(
    commands.filter((c) => c === "target_link_libraries").length,
    4,
  )
  assert.ok(model.unsupported.every((u) => u.file === "sub/CMakeLists.txt"))
  assert.deepEqual(
    model.unsupported
      .filter((u) => ["option", "include"].includes(u.command))
      .map((u) => [u.line, u.command]),
    [
      [1, "option"],
      [2, "include"],
    ],
  )
  const reasonFor = (command: string, keyword: string) => {
    const hit = model.unsupported.find((u) => u.command === command && (u.reason ?? "").includes(keyword))
    assert.ok(hit, `warning for ${command} ${keyword}`)
    return hit
  }
  assert.match(reasonFor("target_sources", "FILE_SET").reason ?? "", /skipped/)
  assert.match(reasonFor("target_include_directories", "SYSTEM").reason ?? "", /skipped/)
  assert.match(reasonFor("target_include_directories", "BEFORE").reason ?? "", /skipped/)
  assert.match(reasonFor("target_include_directories", "AFTER").reason ?? "", /skipped/)
  for (const key of ["debug", "optimized", "general", "LINK_PUBLIC"]) {
    assert.match(reasonFor("target_link_libraries", key).reason ?? "", /skipped/)
  }
  assert.match(reasonFor("target_sources", "unknown target").reason ?? "", /ghost/)
  assert.match(reasonFor("target_sources", "dynamic target").reason ?? "", /UNKNOWN_TARGET/)
  assert.match(reasonFor("add_library", "IMPORTED").reason ?? "", /IMPORTED/)
  assert.match(reasonFor("add_library", "ALIAS").reason ?? "", /ALIAS/)
  assert.match(reasonFor("add_library", "INTERFACE").reason ?? "", /INTERFACE/)
  assert.match(reasonFor("add_executable", "IMPORTED").reason ?? "", /IMPORTED/)

  const rendered = renderCmake(model)
  assert.ok(!rendered.includes("FILE_SET"))
  assert.ok(!rendered.includes("ghost"))
  assert.ok(!rendered.includes("HEADERS"))
  // Changing target_sources for an unknown target must not invent one.
  assert.deepEqual(parseCmakeText(rendered).targets.map((t) => t.name), ["app"])
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})

test("控制块（if/foreach/while/function/macro）跳过并正确匹配嵌套，块外命令照常识别", () => {
  const text = [
    "add_executable(before before.cpp)",
    "if(WIN32)",
    "  add_executable(win_app win.cpp)",
    "  foreach(item a b)",
    "    add_library(loop_${item} STATIC x.cpp)",
    "  endforeach()",
    "  while(cond)",
    "    add_executable(while_app w.cpp)",
    "  endwhile()",
    "else()",
    "  add_executable(other_app other.cpp)",
    "endif()",
    "function(helper)",
    "  add_executable(in_function x.cpp)",
    "  if(TRUE)",
    "    add_library(deep STATIC y.cpp)",
    "  endif()",
    "endfunction()",
    "macro(M)",
    "  add_library(in_macro STATIC z.cpp)",
    "endmacro()",
    "ADD_EXECUTABLE(after after.cpp)",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.deepEqual(model.targets.map((t) => t.name), ["before", "after"])
  assert.deepEqual(
    model.unsupported.map((u) => [u.line, u.command]),
    [
      [2, "if"],
      [13, "function"],
      [19, "macro"],
    ],
  )
  assert.match(model.unsupported[0].reason ?? "", /if\/endif/)
  assert.match(model.unsupported[1].reason ?? "", /function\/endfunction/)
  assert.match(model.unsupported[2].reason ?? "", /macro\/endmacro/)

  const unterminated = parseCmakeText("if(OPEN)\n  add_executable(hidden h.cpp)\n")
  assert.deepEqual(unterminated.targets, [])
  assert.equal(unterminated.unsupported.length, 1)
  assert.equal(unterminated.unsupported[0].command, "if")
  assert.equal(unterminated.unsupported[0].line, 1)
  assert.match(unterminated.unsupported[0].reason ?? "", /unterminated/)

  const stray = parseCmakeText("endif()\nelse()\nadd_executable(app main.cpp)\n")
  assert.deepEqual(stray.targets.map((t) => t.name), ["app"])
  assert.deepEqual(stray.unsupported.map((u) => u.command), ["endif", "else"])
})

test("renderCmake 规范格式、转义、-D 归一化与幂等（复杂模型）", () => {
  const model = emptyCmakeModel("demo")
  model.minimum = "3.20...3.28"
  model.languages = ["C", "CXX"]
  model.packages = [
    { name: "fmt", args: ["REQUIRED"], required: true },
    { name: "Boost", args: ["1.82", "REQUIRED", "COMPONENTS", "system"], required: true },
    { name: "${DYN_PACKAGE}", args: ["REQUIRED"], required: true },
    { name: "dropped", args: ["${DYN_ARG}"], required: false },
  ]
  model.pkgConfig = [
    {
      prefix: "CPPPLUS_0",
      modules: [
        { value: "zlib" },
        { value: "${PKG_EXTRA}", dynamic: true },
        { value: "openssl" },
        { value: "zlib" },
      ],
    },
    { prefix: "${DYN_PREFIX}", modules: [{ value: "x" }] },
    { prefix: "ONLY_DYNAMIC", modules: [{ value: "${MOD}", dynamic: true }] },
  ]
  const app = baseTarget("app", "EXECUTABLE")
  app.sources = [
    ...sv("PUBLIC", "src/public.cpp"),
    ...sv("PRIVATE", "src/main.cpp", "src/util.cpp", "src/main.cpp"),
    ...dv("PRIVATE", "${GEN_SRC}"),
    ...sv("PRIVATE", ""),
  ]
  app.includes = [
    ...sv("PRIVATE", "include"),
    ...sv("PUBLIC", "include"),
    { value: "${EXTRA_INCLUDE}", scope: "PRIVATE", dynamic: true },
  ]
  app.compileFeatures = sv("PRIVATE", "cxx_std_20")
  app.defines = [
    ...sv("PRIVATE", "APP=1", "-DRAW"),
    { value: "-D${DEF}", scope: "PRIVATE", dynamic: true },
  ]
  app.compileOptions = sv(
    "PRIVATE",
    "-Wall",
    "has space",
    "hash#tag",
    "semi;colon",
    "paren(x)",
    'quote"x',
    "back\\slash",
    "dollar$x",
    "plain_token-1.2+3=4@5%6",
    "",
  )
  app.links = [
    ...sv("PRIVATE", "fmt::fmt"),
    { value: "${LINK_VAR}", scope: "PUBLIC", dynamic: true },
    ...sv("PUBLIC", "zlib"),
  ]
  const core = baseTarget("core", "STATIC")
  core.sources = sv("PRIVATE", "core/core.cpp")
  core.links = sv("PUBLIC", "zlib")
  const plain = baseTarget("plain", "DEFAULT")
  const duplicate = baseTarget("app", "SHARED")
  duplicate.sources = sv("PRIVATE", "should/not/appear.cpp")
  const badName = baseTarget("${BAD_TARGET}", "STATIC")
  model.targets = [app, core, plain, duplicate, badName]

  const expected = [
    CMAKE_MARKER,
    "cmake_minimum_required(VERSION 3.20...3.28)",
    "project(demo LANGUAGES C CXX)",
    "find_package(fmt REQUIRED)",
    "find_package(Boost 1.82 REQUIRED COMPONENTS system)",
    "pkg_check_modules(CPPPLUS_0 REQUIRED IMPORTED_TARGET zlib openssl)",
    "",
    "add_executable(app)",
    "target_sources(app PUBLIC",
    "    src/public.cpp",
    ")",
    "",
    "target_sources(app PRIVATE",
    "    src/main.cpp",
    "    src/util.cpp",
    ")",
    "",
    "target_include_directories(app PRIVATE",
    "    include",
    ")",
    "",
    "target_include_directories(app PUBLIC",
    "    include",
    ")",
    "",
    "target_compile_features(app PRIVATE",
    "    cxx_std_20",
    ")",
    "",
    "target_compile_definitions(app PRIVATE",
    "    APP=1",
    "    RAW",
    ")",
    "",
    "target_compile_options(app PRIVATE",
    "    -Wall",
    '    "has space"',
    '    "hash#tag"',
    '    "semi;colon"',
    '    "paren(x)"',
    '    "quote\\"x"',
    '    "back\\\\slash"',
    '    "dollar$x"',
    "    plain_token-1.2+3=4@5%6",
    ")",
    "",
    "target_link_libraries(app PRIVATE",
    "    fmt::fmt",
    ")",
    "",
    "target_link_libraries(app PUBLIC",
    "    zlib",
    ")",
    "",
    "add_library(core STATIC)",
    "target_sources(core PRIVATE",
    "    core/core.cpp",
    ")",
    "",
    "target_link_libraries(core PUBLIC",
    "    zlib",
    ")",
    "",
    "add_library(plain)",
    "",
  ].join("\n")
  const rendered = renderCmake(model)
  assert.equal(rendered, expected)
  assert.equal(rendered.split("\n")[0], CMAKE_MARKER)
  assert.ok(!rendered.includes("${"))
  assert.ok(!rendered.includes("-D"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)

  const back = parseCmakeText(rendered)
  assert.equal(back.minimum, "3.20...3.28")
  assert.deepEqual(back.languages, ["C", "CXX"])
  assert.deepEqual(back.packages, model.packages.slice(0, 2))
  assert.deepEqual(back.pkgConfig, [{ prefix: "CPPPLUS_0", modules: pv("zlib", "openssl") }])
  assert.deepEqual(back.targets.map((t) => [t.name, t.type]), [
    ["app", "EXECUTABLE"],
    ["core", "STATIC"],
    ["plain", "DEFAULT"],
  ])
  const backApp = back.targets[0]
  assert.deepEqual(backApp.compileOptions.map((v) => v.value), [
    "-Wall",
    "has space",
    "hash#tag",
    "semi;colon",
    "paren(x)",
    'quote"x',
    "back\\slash",
    "dollar$x",
    "plain_token-1.2+3=4@5%6",
  ])
  assert.deepEqual(backApp.defines, sv("PRIVATE", "APP=1", "RAW"))
  assert.deepEqual(backApp.sources, [
    ...sv("PUBLIC", "src/public.cpp"),
    ...sv("PRIVATE", "src/main.cpp", "src/util.cpp"),
  ])
  assert.deepEqual(backApp.links, [...sv("PRIVATE", "fmt::fmt"), ...sv("PUBLIC", "zlib")])

  // CRLF in values is normalized so the output is always LF-only.
  const crlf = emptyCmakeModel("crlf")
  crlf.languages = ["C"]
  const t = baseTarget("app", "EXECUTABLE")
  t.compileOptions = sv("PRIVATE", "line1\r\nline2")
  crlf.targets = [t]
  const text = renderCmake(crlf)
  assert.ok(!text.includes("\r"))
  assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"))
  const first = parseCmakeText(text)
  assert.deepEqual(first.targets[0].compileOptions, sv("PRIVATE", "line1\nline2"))
  assert.equal(renderCmake(first), text)
})

test("parseCmakeText 路径归一化：相对 baseDir、绝对路径、root 内绝对路径与去重", () => {
  const text = [
    "add_library(util STATIC",
    "  ./src/main.cpp",
    "  src/../src/util.cpp",
    "  src/util.cpp",
    "  /opt/vendor/prebuilt.cpp",
    '  "${CMAKE_SOURCE_DIR}/src/generated.cpp"',
    '  "${UNKNOWN_ROOT}/gen.cpp"',
    ")",
    "target_include_directories(util PUBLIC",
    "  ./include",
    "  ../shared/include",
    "  /opt/vendor/include",
    '  "${CMAKE_CURRENT_SOURCE_DIR}"',
    ")",
    "",
  ].join("\n")
  const model = parseCmakeText(text, "lib/CMakeLists.txt", "lib")
  assert.deepEqual(model.files, ["lib/CMakeLists.txt"])
  assert.deepEqual(model.unsupported, [])
  const lib = target(model, "util")
  assert.deepEqual(lib.sources, [
    ...sv("PRIVATE", "lib/src/main.cpp", "lib/src/util.cpp"),
    ...sv("PRIVATE", "/opt/vendor/prebuilt.cpp"),
    ...sv("PRIVATE", "src/generated.cpp"),
    { value: "${UNKNOWN_ROOT}/gen.cpp", scope: "PRIVATE", dynamic: true },
  ])
  assert.deepEqual(lib.includes, [
    { value: "lib/include", scope: "PUBLIC" },
    { value: "shared/include", scope: "PUBLIC" },
    { value: "/opt/vendor/include", scope: "PUBLIC" },
    { value: "lib", scope: "PUBLIC" },
  ])

  // Defaults: file "CMakeLists.txt", baseDir "".
  const rootModel = parseCmakeText(text)
  assert.deepEqual(rootModel.files, ["CMakeLists.txt"])
  assert.deepEqual(target(rootModel, "util").sources, [
    ...sv("PRIVATE", "src/main.cpp", "src/util.cpp"),
    ...sv("PRIVATE", "/opt/vendor/prebuilt.cpp"),
    ...sv("PRIVATE", "src/generated.cpp"),
    { value: "${UNKNOWN_ROOT}/gen.cpp", scope: "PRIVATE", dynamic: true },
  ])
  assert.deepEqual(
    target(rootModel, "util").includes,
    sv("PUBLIC", "include", "../shared/include", "/opt/vendor/include", "."),
  )

  const rendered = renderCmake(model)
  assert.ok(!rendered.includes("${UNKNOWN_ROOT}"))
  assert.ok(rendered.includes("    /opt/vendor/prebuilt.cpp\n"))
  assert.ok(rendered.includes("    /opt/vendor/include\n"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})

test("顶层 set/list 变量替换、内置路径变量与项目名变量更新", () => {
  const text = [
    "set(CMAKE_PROJECT_NAME radar_host_linux)",
    "cmake_minimum_required(VERSION 3.20...3.28)",
    "project(${CMAKE_PROJECT_NAME} LANGUAGES CXX)",
    "set(APP_SOURCES main.cpp util.cpp)",
    'list(APPEND APP_SOURCES "${CMAKE_CURRENT_SOURCE_DIR}/extra.cpp" util2.cpp)',
    "add_executable(${CMAKE_PROJECT_NAME})",
    "target_sources(${CMAKE_PROJECT_NAME} PRIVATE ${APP_SOURCES})",
    "target_include_directories(${CMAKE_PROJECT_NAME} PUBLIC",
    '  "${CMAKE_CURRENT_SOURCE_DIR}/include"',
    '  "${PROJECT_SOURCE_DIR}/third_party"',
    '  "${CMAKE_SOURCE_DIR}"',
    '  "${CMAKE_CURRENT_LIST_DIR}/generated"',
    ")",
    "target_compile_features(${CMAKE_PROJECT_NAME} PRIVATE cxx_std_20)",
    'target_compile_definitions(${CMAKE_PROJECT_NAME} PRIVATE "APP_ROOT=${PROJECT_NAME}")',
    "target_link_libraries(${CMAKE_PROJECT_NAME} PRIVATE fmt::fmt)",
    "",
  ].join("\n")
  const model = parseCmakeText(text, "src/CMakeLists.txt", "src")
  assert.equal(model.project, "radar_host_linux")
  assert.deepEqual(model.languages, ["CXX"])
  assert.equal(model.minimum, "3.20...3.28")
  assert.deepEqual(model.unsupported, [])
  assert.deepEqual(model.targets.map((t) => t.name), ["radar_host_linux"])
  const app = model.targets[0]
  assert.deepEqual(
    app.sources,
    sv("PRIVATE", "src/main.cpp", "src/util.cpp", "src/extra.cpp", "src/util2.cpp"),
  )
  assert.deepEqual(
    app.includes,
    sv("PUBLIC", "src/include", "third_party", ".", "src/generated"),
  )
  assert.deepEqual(app.compileFeatures, sv("PRIVATE", "cxx_std_20"))
  assert.deepEqual(app.defines, sv("PRIVATE", "APP_ROOT=radar_host_linux"))
  assert.deepEqual(app.links, sv("PRIVATE", "fmt::fmt"))

  const rendered = renderCmake(model)
  assert.ok(!rendered.includes("${"))
  assert.match(rendered, /^# cpp-plus-format: 1\ncmake_minimum_required\(VERSION 3\.20\.\.\.3\.28\)\nproject\(radar_host_linux LANGUAGES CXX\)\n/)
  assert.ok(rendered.includes("add_executable(radar_host_linux)\n"))
  assert.ok(rendered.includes("    third_party\n"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
  const back = parseCmakeText(rendered)
  assert.deepEqual(back.targets, model.targets)
  assert.equal(back.project, model.project)
  assert.deepEqual(back.languages, model.languages)
  assert.equal(back.minimum, model.minimum)
})

test("未解析变量保持 dynamic，复杂 set/unset/list 不展开", () => {
  const text = [
    "set(KNOWN src/known.cpp)",
    'set(DERIVED "${KNOWN}.in")',
    "set(LIST_SRCS src/a.cpp src/b.cpp)",
    "list(APPEND LIST_SRCS src/c.cpp)",
    "set(LATE_SRC \"${LATER}.cpp\")",
    "set(LATER src/later)",
    "set(FLAGS -Wall)",
    'set(FLAGS -O2 CACHE STRING "flags")',
    "set(TEMP src/temp.cpp)",
    "unset(TEMP)",
    "set(ENV{MY_ENV} value)",
    "set(PARENT_VAR src/parent.cpp)",
    "set(PARENT_VAR src/other.cpp PARENT_SCOPE)",
    "set(DUP_SRC a.cpp a.cpp)",
    "list(REMOVE_DUPLICATES DUP_SRC)",
    "add_executable(app main.cpp)",
    'target_sources(app PRIVATE ${DERIVED} ${LIST_SRCS} ${LATE_SRC} ${DUP_SRC} ${FLAGS} ${TEMP} ${PARENT_VAR} "${UNKNOWN}/x.cpp" src/plain.cpp)',
    'target_include_directories(app PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/gen")',
    'target_include_directories(app PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../outside")',
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  const app = target(model, "app")
  assert.deepEqual(app.sources, [
    ...sv("PRIVATE", "main.cpp", "src/known.cpp.in", "src/a.cpp", "src/b.cpp", "src/c.cpp"),
    ...dv(
      "PRIVATE",
      "${LATER}.cpp",
      "${DUP_SRC}",
      "${FLAGS}",
      "${TEMP}",
      "${PARENT_VAR}",
      "${UNKNOWN}/x.cpp",
    ),
    ...sv("PRIVATE", "src/plain.cpp"),
  ])
  assert.equal(app.includes.length, 2)
  assert.deepEqual(app.includes[0], { value: "gen", scope: "PRIVATE" })
  assert.equal(app.includes[1].scope, "PRIVATE")
  assert.equal(app.includes[1].dynamic, true)

  assert.deepEqual(
    model.unsupported.map((u) => [u.line, u.command]),
    [
      [8, "set"],
      [10, "unset"],
      [11, "set"],
      [13, "set"],
      [15, "list"],
    ],
  )
  assert.match(model.unsupported[0].reason ?? "", /CACHE/)
  assert.match(model.unsupported[1].reason ?? "", /unset/)
  assert.match(model.unsupported[2].reason ?? "", /set\(\)/)
  assert.match(model.unsupported[3].reason ?? "", /PARENT_SCOPE/)
  assert.match(model.unsupported[4].reason ?? "", /list\(REMOVE_DUPLICATES/)

  const rendered = renderCmake(model)
  for (const value of [
    "${LATER}",
    "${DUP_SRC}",
    "${FLAGS}",
    "${TEMP}",
    "${PARENT_VAR}",
    "${UNKNOWN}",
    "${CMAKE_CURRENT_SOURCE_DIR}",
    "../outside",
  ]) {
    assert.ok(!rendered.includes(value), `rendered output must not contain ${value}`)
  }
  assert.ok(rendered.includes("    src/known.cpp.in\n"))
  assert.ok(rendered.includes("    src/a.cpp\n    src/b.cpp\n    src/c.cpp\n"))
  assert.ok(rendered.includes("    src/plain.cpp\n"))
  assert.ok(rendered.includes("target_include_directories(app PRIVATE\n    gen\n)"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})

test("跳过控制块时 set/list 不生效，块外后续命令仍可解析", () => {
  const text = [
    "project(scoped LANGUAGES CXX)",
    "add_executable(app main.cpp)",
    "if(ENABLE_EXTRA)",
    "  set(EXTRA_SRC src/extra.cpp)",
    "  target_sources(app PRIVATE src/hidden.cpp)",
    "endif()",
    "set(VISIBLE src/visible.cpp)",
    "target_sources(app PRIVATE ${EXTRA_SRC} ${VISIBLE})",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.deepEqual(model.unsupported.map((u) => [u.line, u.command]), [[3, "if"]])
  const app = target(model, "app")
  assert.deepEqual(app.sources, [
    ...sv("PRIVATE", "main.cpp"),
    { value: "${EXTRA_SRC}", scope: "PRIVATE", dynamic: true },
    ...sv("PRIVATE", "src/visible.cpp"),
  ])
  const rendered = renderCmake(model)
  assert.ok(!rendered.includes("hidden.cpp"))
  assert.ok(!rendered.includes("${EXTRA_SRC}"))
  assert.ok(rendered.includes("    src/visible.cpp\n"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})

test("parseCmakeProject：真实风格工程（set + 内置变量 + Boost + if 块 + 子目录）", async (t) => {
  const rootText = [
    "set(CMAKE_PROJECT_NAME radar_host_linux)",
    "cmake_minimum_required(VERSION 3.20...3.28)",
    "project(${CMAKE_PROJECT_NAME} LANGUAGES CXX)",
    "set(APP_SOURCES src/main.cpp)",
    "find_package(Boost REQUIRED COMPONENTS system thread)",
    "add_executable(${CMAKE_PROJECT_NAME})",
    "target_sources(${CMAKE_PROJECT_NAME} PRIVATE",
    "  ${APP_SOURCES}",
    '  "${CMAKE_CURRENT_SOURCE_DIR}/src/app.cpp"',
    ")",
    "target_include_directories(${CMAKE_PROJECT_NAME} PUBLIC",
    '  "${CMAKE_CURRENT_SOURCE_DIR}/src"',
    '  "${PROJECT_SOURCE_DIR}/include"',
    ")",
    "target_compile_features(${CMAKE_PROJECT_NAME} PRIVATE cxx_std_20)",
    "target_compile_definitions(${CMAKE_PROJECT_NAME} PRIVATE BOOST_ALL_NO_LIB)",
    "target_link_libraries(${CMAKE_PROJECT_NAME} PRIVATE Boost::system Boost::thread)",
    "if(WIN32)",
    "  add_executable(win_only WIN32 win.cpp)",
    '  target_sources(${CMAKE_PROJECT_NAME} PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src/win_only.cpp")',
    "endif()",
    "include(CTest)",
    'add_subdirectory("${CMAKE_CURRENT_SOURCE_DIR}/src/App")',
    "",
  ].join("\n")
  const subText = [
    "add_library(app_core STATIC",
    '  "${PROJECT_SOURCE_DIR}/src/App/processor.cpp"',
    '  "${CMAKE_CURRENT_SOURCE_DIR}/cpu.cpp"',
    ")",
    "target_include_directories(app_core PUBLIC",
    '  "${CMAKE_CURRENT_SOURCE_DIR}/include"',
    '  "${CMAKE_CURRENT_LIST_DIR}/../common"',
    ")",
    'target_sources(${CMAKE_PROJECT_NAME} PRIVATE "${CMAKE_SOURCE_DIR}/src/extra.cpp")',
    "target_link_libraries(app_core PUBLIC Boost::system)",
    "",
  ].join("\n")
  const root = await fixture({
    "CMakeLists.txt": rootText,
    "src/App/CMakeLists.txt": subText,
  })
  t.after(() => rm(root, { recursive: true, force: true }))

  const parsed = await parseCmakeProject(root)
  const { model } = parsed
  assert.equal(parsed.text, rootText)
  assert.equal(parsed.managed, false)
  assert.equal(model.project, "radar_host_linux")
  assert.deepEqual(model.languages, ["CXX"])
  assert.equal(model.minimum, "3.20...3.28")
  assert.deepEqual(model.files, ["CMakeLists.txt", "src/App/CMakeLists.txt"])
  assert.deepEqual(model.packages, [
    { name: "Boost", args: ["REQUIRED", "COMPONENTS", "system", "thread"], required: true },
  ])
  assert.deepEqual(model.pkgConfig, [])
  assert.deepEqual(model.targets.map((x) => [x.name, x.type]), [
    ["radar_host_linux", "EXECUTABLE"],
    ["app_core", "STATIC"],
  ])
  const host = target(model, "radar_host_linux")
  assert.deepEqual(host.sources, sv("PRIVATE", "src/main.cpp", "src/app.cpp", "src/extra.cpp"))
  assert.deepEqual(host.includes, sv("PUBLIC", "src", "include"))
  assert.deepEqual(host.compileFeatures, sv("PRIVATE", "cxx_std_20"))
  assert.deepEqual(host.defines, sv("PRIVATE", "BOOST_ALL_NO_LIB"))
  assert.deepEqual(host.links, sv("PRIVATE", "Boost::system", "Boost::thread"))

  const core = target(model, "app_core")
  assert.deepEqual(core.sources, sv("PRIVATE", "src/App/processor.cpp", "src/App/cpu.cpp"))
  assert.deepEqual(core.includes, sv("PUBLIC", "src/App/include", "src/common"))
  assert.deepEqual(core.links, sv("PUBLIC", "Boost::system"))

  assert.deepEqual(
    model.unsupported.map((u) => [u.file, u.line, u.command]),
    [
      ["CMakeLists.txt", 18, "if"],
      ["CMakeLists.txt", 22, "include"],
    ],
  )
  assert.match(model.unsupported[1].reason ?? "", /unsupported/)

  const rendered = renderCmake(model)
  assert.equal(rendered.split("\n")[0], CMAKE_MARKER)
  assert.ok(!rendered.includes("${"))
  assert.ok(!rendered.includes("win_only"))
  assert.ok(!rendered.includes("if("))
  assert.ok(!rendered.includes("include(CTest)"))
  assert.ok(!rendered.includes("include("))
  assert.ok(rendered.includes("cmake_minimum_required(VERSION 3.20...3.28)\n"))
  assert.ok(rendered.includes("project(radar_host_linux LANGUAGES CXX)\n"))
  assert.ok(rendered.includes("find_package(Boost REQUIRED COMPONENTS system thread)\n"))
  assert.ok(rendered.includes("add_executable(radar_host_linux)\n"))
  assert.ok(rendered.includes("add_library(app_core STATIC)\n"))
  assert.ok(rendered.includes("target_sources(app_core PRIVATE\n    src/App/processor.cpp\n    src/App/cpu.cpp\n)"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)

  const back = parseCmakeText(rendered)
  assert.equal(back.project, model.project)
  assert.deepEqual(back.languages, model.languages)
  assert.equal(back.minimum, model.minimum)
  assert.deepEqual(back.packages, model.packages)
  assert.deepEqual(back.targets, model.targets)
  assert.deepEqual(back.unsupported, [])
})

test("parseCmakeProject：绝对路径相对化、root 外路径保留、BOM 与受管标记、自定义 entry", async (t) => {
  const root = await fixture({
    "CMakeLists.txt": [
      "project(paths LANGUAGES CXX)",
      "add_executable(app main.cpp)",
      'target_sources(app PRIVATE "${CMAKE_SOURCE_DIR}/src/abs.cpp" "${CMAKE_SOURCE_DIR}/src/../src/fold.cpp")',
      'target_include_directories(app PRIVATE "${CMAKE_SOURCE_DIR}" "${CMAKE_SOURCE_DIR}/../vendor" "${CMAKE_CURRENT_LIST_DIR}/include" "/opt/vendor/include")',
      "",
    ].join("\n"),
    "managed/CMakeLists.txt": "\uFEFF" + CMAKE_MARKER + "\nproject(managed LANGUAGES CXX)\nadd_executable(app main.cpp)\n",
    "sub/CMakeLists.txt": "project(entry LANGUAGES C)\nadd_executable(entryapp main.cpp)\n",
  })
  t.after(() => rm(root, { recursive: true, force: true }))
  const rootPosix = resolve(root).replace(/\\/g, "/")

  const paths = await parseCmakeProject(root)
  assert.equal(paths.managed, false)
  const app = target(paths.model, "app")
  assert.deepEqual(app.sources, sv("PRIVATE", "main.cpp", "src/abs.cpp", "src/fold.cpp"))
  assert.deepEqual(
    app.includes,
    sv(
      "PRIVATE",
      ".",
      rootPosix + "/../vendor",
      "include",
      "/opt/vendor/include",
    ),
  )
  assert.equal(paths.model.unsupported.length, 0)
  const renderedPaths = renderCmake(paths.model)
  assert.ok(renderedPaths.includes("    .\n"))
  assert.ok(renderedPaths.includes("    /opt/vendor/include\n"))
  assert.equal(renderCmake(parseCmakeText(renderedPaths)), renderedPaths)
  // The external absolute path is not folded while parsing the real project.
  assert.ok(target(parseCmakeText(renderedPaths), "app").includes.some((v) => v.value === rootPosix + "/../vendor"))

  const managed = await parseCmakeProject(root, "managed/CMakeLists.txt")
  assert.equal(managed.managed, true)
  assert.equal(managed.text, "\uFEFF" + CMAKE_MARKER + "\nproject(managed LANGUAGES CXX)\nadd_executable(app main.cpp)\n")
  assert.equal(managed.model.project, "managed")
  assert.deepEqual(managed.model.languages, ["CXX"])
  assert.deepEqual(managed.model.files, ["managed/CMakeLists.txt"])
  assert.deepEqual(managed.model.unsupported, [])
  assert.deepEqual(target(managed.model, "app").sources, sv("PRIVATE", "managed/main.cpp"))

  const custom = await parseCmakeProject(root, "sub/CMakeLists.txt")
  assert.equal(custom.managed, false)
  assert.equal(custom.model.project, "entry")
  assert.deepEqual(custom.model.files, ["sub/CMakeLists.txt"])
  assert.deepEqual(custom.model.targets.map((x) => x.name), ["entryapp"])
  assert.deepEqual(target(custom.model, "entryapp").sources, sv("PRIVATE", "sub/main.cpp"))
  assert.equal(custom.text, "project(entry LANGUAGES C)\nadd_executable(entryapp main.cpp)\n")

  // Missing root/entry file rejects with a clear, exported behavior.
  await assert.rejects(parseCmakeProject(root, "nope/CMakeLists.txt"), /CMake file not found/)
  await assert.rejects(
    parseCmakeProject(join(root, "does-not-exist")),
    (err: unknown) => err instanceof Error && /CMake file not found/.test(err.message),
  )
})

test("parseCmakeProject：子目录循环/重复跳过、缺失目录与动态路径记录 unsupported", async (t) => {
  const rootText = [
    "\uFEFFcmake_minimum_required(VERSION 3.20)",
    "project(tree LANGUAGES C)",
    "add_executable(app main.cpp)",
    "add_subdirectory(lib)",
    "add_subdirectory(lib)",
    "add_subdirectory(missing)",
    'add_subdirectory("${UNKNOWN_DIR}")',
    "add_subdirectory(lib/..)",
    "add_subdirectory(../outside)",
    "",
  ].join("\n")
  const root = await fixture({
    "CMakeLists.txt": rootText,
    "lib/CMakeLists.txt": [
      "add_library(lib STATIC lib.cpp)",
      'target_include_directories(lib PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include" ../include "${PROJECT_SOURCE_DIR}/shared")',
      "add_subdirectory(.)",
      "add_subdirectory(..)",
      "add_subdirectory(sub)",
      "",
    ].join("\n"),
    "lib/sub/CMakeLists.txt": [
      "add_executable(subapp sub_main.cpp)",
      "target_link_libraries(subapp PRIVATE lib)",
      "add_subdirectory(../..)",
      "",
    ].join("\n"),
  })
  t.after(() => rm(root, { recursive: true, force: true }))

  const { model } = await parseCmakeProject(root)
  assert.equal(model.project, "tree")
  assert.deepEqual(model.languages, ["C"])
  assert.deepEqual(model.files, ["CMakeLists.txt", "lib/CMakeLists.txt", "lib/sub/CMakeLists.txt"])
  assert.deepEqual(model.targets.map((x) => [x.name, x.type]), [
    ["app", "EXECUTABLE"],
    ["lib", "STATIC"],
    ["subapp", "EXECUTABLE"],
  ])
  const lib = target(model, "lib")
  assert.deepEqual(lib.sources, sv("PRIVATE", "lib/lib.cpp"))
  assert.deepEqual(lib.includes, sv("PUBLIC", "lib/include", "include", "shared"))
  const subapp = target(model, "subapp")
  assert.deepEqual(subapp.sources, sv("PRIVATE", "lib/sub/sub_main.cpp"))
  assert.deepEqual(subapp.links, sv("PRIVATE", "lib"))

  assert.deepEqual(
    model.unsupported.map((u) => [u.file, u.line, u.command]),
    [
      ["CMakeLists.txt", 6, "add_subdirectory"],
      ["CMakeLists.txt", 7, "add_subdirectory"],
      ["CMakeLists.txt", 9, "add_subdirectory"],
    ],
  )
  assert.match(model.unsupported[0].reason ?? "", /not found/)
  assert.match(model.unsupported[1].reason ?? "", /dynamic/)
  assert.match(model.unsupported[2].reason ?? "", /outside the project root/)
  assert.equal(renderCmake(parseCmakeText(renderCmake(model))), renderCmake(model))

  // An explicitly managed file re-parsed from disk keeps its flag.
  const managed = await fixture({
    "CMakeLists.txt": CMAKE_MARKER + "\ncmake_minimum_required(VERSION 3.20)\nproject(app)\n",
  })
  t.after(() => rm(managed, { recursive: true, force: true }))
  const m = await parseCmakeProject(managed)
  assert.equal(m.managed, true)
  assert.equal(m.model.project, "app")
  assert.deepEqual(m.model.languages, [])
})

test("pkg_check_modules 只接受插件形式，动态模块保留但渲染时过滤", () => {
  const text = [
    "add_executable(app main.cpp)",
    "pkg_check_modules(GOOD REQUIRED IMPORTED_TARGET zlib libpng)",
    "pkg_check_modules(OLD zlib)",
    "pkg_check_modules(NO_IMPORTED REQUIRED zlib)",
    "pkg_check_modules(QUIET_FORM QUIET REQUIRED IMPORTED_TARGET zlib)",
    "pkg_check_modules(EXTRA REQUIRED IMPORTED_TARGET QUIET zlib)",
    'pkg_check_modules(DYN REQUIRED IMPORTED_TARGET "${DYN_MOD}")',
    "pkg_check_modules(MIX REQUIRED IMPORTED_TARGET zlib ${EXTRA_MOD} ssl)",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.deepEqual(model.pkgConfig, [
    { prefix: "GOOD", modules: pv("zlib", "libpng") },
    { prefix: "DYN", modules: [{ value: "${DYN_MOD}", dynamic: true }] },
    { prefix: "MIX", modules: [{ value: "zlib" }, { value: "${EXTRA_MOD}", dynamic: true }, { value: "ssl" }] },
  ])
  assert.deepEqual(
    model.unsupported.map((u) => [u.line, u.command]),
    [
      [3, "pkg_check_modules"],
      [4, "pkg_check_modules"],
      [5, "pkg_check_modules"],
      [6, "pkg_check_modules"],
    ],
  )
  const rendered = renderCmake(model)
  assert.ok(rendered.includes("pkg_check_modules(GOOD REQUIRED IMPORTED_TARGET zlib libpng)\n"))
  assert.ok(rendered.includes("pkg_check_modules(MIX REQUIRED IMPORTED_TARGET zlib ssl)\n"))
  assert.ok(!rendered.includes("DYN"))
  assert.ok(!rendered.includes("${"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})

test("命令名与关键字大小写、find_package 参数与 required 派生", () => {
  const text = [
    "CMAKE_MINIMUM_REQUIRED(VERSION 3.24 FATAL_ERROR)",
    "PROJECT(CaseSensitive LANGUAGES C)",
    "Add_Executable(app main.cpp)",
    "TARGET_SOURCES(app PRIVATE extra.cpp)",
    "Target_Compile_Definitions(app PRIVATE DEF)",
    "find_package(fmt 9.1 CONFIG REQUIRED COMPONENTS core)",
    "find_package(zlib REQUIRED)",
    "find_package(Threads)",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.equal(model.project, "CaseSensitive")
  assert.deepEqual(model.languages, ["C"])
  assert.equal(model.minimum, "3.24")
  assert.deepEqual(model.packages, [
    { name: "fmt", args: ["9.1", "CONFIG", "REQUIRED", "COMPONENTS", "core"], required: true },
    { name: "zlib", args: ["REQUIRED"], required: true },
    { name: "Threads", args: [], required: false },
  ])
  assert.deepEqual(model.unsupported, [])
  const app = target(model, "app")
  assert.deepEqual(app.sources, sv("PRIVATE", "main.cpp", "extra.cpp"))
  assert.deepEqual(app.defines, sv("PRIVATE", "DEF"))
  const rendered = renderCmake(model)
  assert.ok(rendered.includes("find_package(fmt 9.1 CONFIG REQUIRED COMPONENTS core)\n"))
  assert.ok(rendered.includes("find_package(Threads)\n"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})

test("project 的 LANGUAGES 默认值、范围版本与缺失 VERSION 的 unsupported", () => {
  const plain = parseCmakeText("project(demo)\n")
  assert.equal(plain.project, "demo")
  assert.deepEqual(plain.languages, ["C", "CXX"])
  assert.equal(plain.minimum, "")

  const listed = parseCmakeText("project(demo VERSION 1.2 LANGUAGES C CXX CUDA C)\n")
  assert.deepEqual(listed.languages, ["C", "CXX", "CUDA"])
  assert.equal(listed.project, "demo")

  const missingVersion = parseCmakeText("cmake_minimum_required()\nproject(demo)\n")
  assert.equal(missingVersion.minimum, "")
  assert.deepEqual(missingVersion.unsupported.map((u) => [u.line, u.command]), [[1, "cmake_minimum_required"]])
  const rendered = renderCmake(plain)
  assert.ok(rendered.includes("cmake_minimum_required(VERSION 3.20)\n"))
  assert.ok(rendered.includes("project(demo LANGUAGES C CXX)\n"))
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})

test("目标名重复时保留首次声明并警告", () => {
  const model = parseCmakeText(
    [
      "add_executable(app first.cpp)",
      "add_executable(app second.cpp)",
      "add_library(app SHARED third.cpp)",
      "add_library(core STATIC a.cpp)",
      "add_library(core SHARED b.cpp)",
      "",
    ].join("\n"),
  )
  assert.deepEqual(model.targets.map((x) => [x.name, x.type]), [
    ["app", "EXECUTABLE"],
    ["core", "STATIC"],
  ])
  assert.deepEqual(target(model, "app").sources, sv("PRIVATE", "first.cpp"))
  assert.deepEqual(target(model, "core").sources, sv("PRIVATE", "a.cpp"))
  assert.deepEqual(model.unsupported.map((u) => [u.line, u.command]), [
    [2, "add_executable"],
    [3, "add_library"],
    [5, "add_library"],
  ])
  assert.ok(model.unsupported.every((u) => /duplicate/.test(u.reason ?? "")))
  const rendered = renderCmake(model)
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})

test("空串与含特殊字符的参数在 render 时引号转义，\r\n 归一化为 LF", () => {
  const model = emptyCmakeModel("weird")
  model.languages = ["C CXX", "${DYN_LANG}", "C"]
  model.packages = [{ name: "my package", args: ["COMPONENTS", "a;b", "c#d", "REQUIRED"], required: true }]
  const app = baseTarget("my app", "STATIC")
  app.links = sv("PRIVATE", "plain", "has space", "a#b", "a;b", "a(b)", 'a"b', "a\\b", "a$b", "")
  model.targets = [app]
  const rendered = renderCmake(model)
  assert.ok(!rendered.includes("${DYN_LANG}"))
  assert.ok(rendered.includes('project(weird LANGUAGES "C CXX" C)\n'))
  assert.ok(rendered.includes('find_package("my package" COMPONENTS "a;b" "c#d" REQUIRED)\n'))
  assert.ok(rendered.includes('add_library("my app" STATIC)\n'))
  assert.ok(rendered.includes('    "has space"\n    "a#b"\n    "a;b"\n    "a(b)"\n    "a\\"b"\n'))
  assert.ok(rendered.includes('    "a\\\\b"\n    "a$b"\n'))
  const back = parseCmakeText(rendered)
  assert.equal(back.project, "weird")
  assert.deepEqual(back.languages, ["C CXX", "C"])
  assert.equal(back.targets[0].name, "my app")
  assert.deepEqual(back.targets[0].links.map((v) => v.value), [
    "plain",
    "has space",
    "a#b",
    "a;b",
    "a(b)",
    'a"b',
    "a\\b",
    "a$b",
  ])
  assert.equal(renderCmake(back), rendered)
})

test("parseCmakeText 不递归子目录但校验 add_subdirectory 字面量/动态路径", () => {
  const text = [
    "add_subdirectory(lib)",
    'add_subdirectory("nested dir")',
    "add_subdirectory()",
    'add_subdirectory("${DYN_DIR}")',
    "add_subdirectory(/opt/outside)",
    "add_subdirectory(../outside)",
    "add_executable(app main.cpp)",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.deepEqual(model.files, ["CMakeLists.txt"])
  assert.deepEqual(model.targets.map((x) => x.name), ["app"])
  assert.deepEqual(
    model.unsupported.map((u) => [u.line, u.command]),
    [
      [3, "add_subdirectory"],
      [4, "add_subdirectory"],
      [5, "add_subdirectory"],
      [6, "add_subdirectory"],
    ],
  )
  assert.match(model.unsupported[0].reason ?? "", /literal directory path/)
  assert.match(model.unsupported[1].reason ?? "", /dynamic/)
  assert.match(model.unsupported[2].reason ?? "", /outside the project root/)
  assert.match(model.unsupported[3].reason ?? "", /outside the project root/)
})

test("保留不同作用域交错的头文件查找顺序", () => {
  const model = parseCmakeText(
    "project(app CXX)\nadd_library(lib STATIC a.cpp)\ntarget_include_directories(lib PUBLIC first PRIVATE second PUBLIC third)\n",
  )
  const rendered = renderCmake(model)
  assert.deepEqual(cmakeSemanticIssues(model), [])
  assert.deepEqual(
    parseCmakeText(rendered).targets[0].includes.map((x) => x.value),
    ["first", "second", "third"],
  )
  assert.equal(renderCmake(parseCmakeText(rendered)), rendered)
})
test("project 简写和无作用域的传递链接可往返", () => {
  const model = parseCmakeText(
    "project(demo CXX)\nadd_library(lib STATIC a.cpp)\ntarget_link_libraries(lib a b a)\n",
  )
  assert.deepEqual(model.languages, ["CXX"])
  assert.deepEqual(model.targets[0].links, sv("PUBLIC", "a", "b", "a"))
  assert.match(renderCmake(model), /project\(demo LANGUAGES CXX\)/)
  assert.deepEqual(cmakeSemanticIssues(model), [])
})
test("保留 project 元数据、EXCLUDE_FROM_ALL 与链接顺序和重复项", () => {
  const text = [
    "cmake_minimum_required(VERSION 3.22)",
    "project(example VERSION 1.2 LANGUAGES CXX)",
    "add_executable(optional EXCLUDE_FROM_ALL broken.cpp)",
    "add_executable(app main.cpp)",
    "target_link_libraries(app PRIVATE A B A)",
    "target_link_libraries(app PUBLIC C)",
    "target_link_libraries(app PRIVATE D)",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.deepEqual(model.unsupported, [])
  assert.deepEqual(model.projectArgs, ["VERSION", "1.2"])
  assert.deepEqual(target(model, "optional").flags, ["EXCLUDE_FROM_ALL"])
  assert.deepEqual(target(model, "app").links, [
    ...sv("PRIVATE", "A", "B", "A"),
    ...sv("PUBLIC", "C"),
    ...sv("PRIVATE", "D"),
  ])
  assert.deepEqual(cmakeSemanticIssues(model), [])
  const rendered = renderCmake(model)
  assert.match(rendered, /project\(example VERSION 1\.2 LANGUAGES CXX\)/)
  assert.match(rendered, /add_executable\(optional EXCLUDE_FROM_ALL\)/)
  assert.match(
    rendered,
    /target_link_libraries\(app PRIVATE\n    A\n    B\n    A\n\)/,
  )
  const back = parseCmakeText(rendered)
  assert.deepEqual(target(back, "app").links, target(model, "app").links)
  assert.deepEqual(back.projectArgs, ["VERSION", "1.2"])
  assert.deepEqual(renderCmake(back), rendered)
})

test("影响构建语义的变量赋值必须显式标记为不可无损保留", () => {
  const text = [
    "cmake_minimum_required(VERSION 3.20)",
    "project(example LANGUAGES CXX)",
    "set(CMAKE_CXX_STANDARD 23)",
    "set(BUILD_SHARED_LIBS ON)",
    "set(UNUSED_FLAG ON)",
    "add_library(foo foo.cpp)",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  const reasons = model.unsupported.map((x) => x.reason ?? "").join("\n")
  assert.match(reasons, /CMAKE_CXX_STANDARD/)
  assert.match(reasons, /BUILD_SHARED_LIBS/)
  assert.match(reasons, /UNUSED_FLAG/)
  assert.equal(model.unsupported.length, 3)
})

test("简单变量被模型化参数使用时不算丢失，往返校验通过", () => {
  const text = [
    "cmake_minimum_required(VERSION 3.20)",
    "project(example LANGUAGES CXX)",
    "set(EXTRA main.cpp)",
    "add_executable(app ${EXTRA})",
    "",
  ].join("\n")
  const model = parseCmakeText(text)
  assert.deepEqual(model.unsupported, [])
  assert.deepEqual(target(model, "app").sources, sv("PRIVATE", "main.cpp"))
  assert.deepEqual(cmakeSemanticIssues(model), [])
})

test("往返校验会报告被过滤的动态条目", () => {
  const model = parseCmakeText(
    "add_executable(app)\ntarget_sources(app PRIVATE ${SOURCES})\n",
  )
  assert.equal(model.unsupported.length, 0)
  assert.ok(target(model, "app").sources.some((x) => x.dynamic))
  assert.ok(cmakeSemanticIssues(model).length > 0)
})
