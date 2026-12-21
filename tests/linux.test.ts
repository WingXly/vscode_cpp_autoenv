import {bindDependency, editLinks} from "../src/linking"
import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { discover, probeCompilers, probeVcpkg } from "../src/inspect"
import { planFor, previewCmakeModel } from "../src/generate"
import { restore, read, json, exists, run } from "../src/io"
import { applyConfig, formatCmake, preflight, verify } from "../src/engine"
import { search, aptCommand, aptPreview } from "../src/packages"
import { Options, defaults, pack } from "../src/model"
import { addPkgConfigDependency, setPackageTargets } from "../src/deps"
import { libraryLists } from "../src/catalog"
import { CMAKE_MARKER } from "../src/cmake"
const linux = process.platform === "linux"
test(
  "vcpkg 状态检测区分未安装、待初始化、无权限、超时、失败及就绪",
  { skip: !linux },
  async (t) => {
    const root = await fixture({})
    t.after(() => fs.rm(root, { force: true, recursive: true }))
    const bin = join(root, "vcpkg")
    assert.equal((await probeVcpkg(root)).state, "missing")
    await fs.writeFile(join(root, "bootstrap-vcpkg.sh"), "")
    assert.equal((await probeVcpkg(root)).state, "bootstrap")
    await fs.writeFile(bin, "#!/bin/sh\nexec sleep 4\n", { mode: 0o644 })
    assert.equal((await probeVcpkg(root)).state, "permission")
    await fs.chmod(bin, 0o755)
    assert.equal((await probeVcpkg(root, 100)).state, "timeout")
    await fs.writeFile(bin, "#!/bin/sh\nexit 4\n")
    assert.equal((await probeVcpkg(root)).state, "error")
    await fs.writeFile(
      bin,
      "#!/bin/sh\necho 'vcpkg package management program version 2026-11-30-hash'\n",
    )
    assert.equal((await probeVcpkg(root)).version, "2026-11-30")
  },
)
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
  const o = { ...p.options, preset: true, ...config }
  const plan = await planFor(p, o)
  assert.ok(!(await exists(snapshot(root))))
  assert.ok(plan.changes.length)
  await applyConfig(p, o, snapshot(root), log)
  const project = await discover(root, o)
  return validated(project)
}
async function validated(project: Awaited<ReturnType<typeof discover>>) {
  const { root, options, cmakeRevision } = project
  await verify(project, options, log)
  return discover(root, options, [root], cmakeRevision)
}
async function validateFormatted(root: string) {
  assert.equal((await discover(root)).managed, false)
  const pending = await discover(root, { preset: true })
  await applyConfig(pending, pending.options, snapshot(root), log)
  return validated(await discover(root, pending.options))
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
    await fs.appendFile(join(root, ".vscode/settings.json"), "\n")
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
  assert.deepEqual(
    multi.cmake?.targets.map((x) => x.name),
    ["a", "b"],
  )
})
test("已有 CMake 目标和输出路径、保留原文", { skip: !linux }, async () => {
  const old =
    'cmake_minimum_required(VERSION 3.20)\nproject(origin)\nadd_executable(myexe a.cpp)\nset_target_properties(myexe PROPERTIES RUNTIME_OUTPUT_DIRECTORY "nested" OUTPUT_NAME "diff")\n'
  const root = await fixture({ "CMakeLists.txt": old, "a.cpp": starter })
  const p = await setup(root)
  assert.equal(p.targets[0].program, "build/nested/diff")
  assert.equal(await read(join(root, "CMakeLists.txt")), old)
  assert.equal(p.managed, false)
  assert.equal(p.cmake?.targets[0].name, "myexe")
  assert.equal(await exists(join(root, ".vscode/launch.json")), false)
})
test(
  "未托管工程生成格式化文件、保留备份并在受管后编辑",
  { skip: !linux },
  async () => {
    const original =
      'cmake_minimum_required(VERSION 3.20)\nproject(demo LANGUAGES CXX)\nadd_executable(demo main.cpp)\n'
    const root = await fixture({
      "CMakeLists.txt": original,
      "main.cpp": starter,
    })
    const before = await discover(root)
    assert.equal(before.existing, true)
    assert.equal(before.managed, false)
    assert.equal(before.cmake?.targets[0].name, "demo")
    assert.equal(
      (await planFor(before, before.options)).changes.some(
        (c) => c.file === "CMakeLists.txt",
      ),
      false,
    )
    await formatCmake(
      before,
      snapshot(root),
      log,
      "CMakeLists.txt.bak",
    )
    assert.equal(await read(join(root, "CMakeLists.txt.bak")), original)
    assert.ok(
      (await read(join(root, "CMakeLists.txt")))!.startsWith(
        CMAKE_MARKER + "\n",
      ),
    )
    const managed = await validateFormatted(root)
    assert.equal(managed.managed, true)
    assert.equal(managed.cmake?.targets[0].name, "demo")
    const edited = structuredClone(managed.cmake!)
    edited.targets[0].includes.push({
      scope: "PRIVATE",
      value: "include",
    })
    edited.targets[0].links.push({ scope: "PRIVATE", value: "m" })
    await fs.mkdir(join(root, "include"), { recursive: true })
    await applyConfig(managed, managed.options, snapshot(root), log, {
      cmake: edited,
    })
    const text = (await read(join(root, "CMakeLists.txt")))!
    assert.match(text, /target_include_directories\(demo PRIVATE\s+include/)
    assert.match(text, /target_link_libraries\(demo PRIVATE\s+m/)
    assert.equal(await read(join(root, "CMakeLists.txt.bak")), original)
    await restore(root, snapshot(root))
    const restored = (await read(join(root, "CMakeLists.txt")))!
    assert.ok(restored.startsWith(CMAKE_MARKER + "\n"))
    assert.doesNotMatch(restored, /target_link_libraries\(demo PRIVATE\s+m/)
  },
)
test("库工程", { skip: !linux }, async () => {
  const p = await setup(
    await fixture({ "lib.cpp": "int value(){return 42;}\n" }),
  )
  assert.equal(p.targets[0].type, "STATIC_LIBRARY")
})
test("未构建的 EXCLUDE_FROM_ALL 目标不导致验证失败", { skip: !linux }, async () => {
  const root = await fixture({
    "CMakeLists.txt": [
      "cmake_minimum_required(VERSION 3.20)",
      "project(demo LANGUAGES CXX)",
      "add_executable(optional EXCLUDE_FROM_ALL broken.cpp)",
      "add_executable(app main.cpp)",
      "",
    ].join("\n"),
    "main.cpp": starter,
    "broken.cpp": "int main() { return missing; }\n",
  })
  const p = await setup(root)
  assert.ok(p.targets.some((t) => t.name === "optional"))
  assert.equal(await exists(join(root, "build/optional")), false)
})
test(
  "自定义预设使用源码树外的实际数据库并能回滚设置",
  { skip: !linux },
  async () => {
    const root = await fixture({
      "CMakeLists.txt":
        "cmake_minimum_required(VERSION 3.20)\nproject(app CXX)\nadd_executable(app main.cpp)\n",
      "main.cpp": starter,
      "CMakePresets.json": JSON.stringify({
        version: 3,
        configurePresets: [{ name: "dev", generator: "Unix Makefiles" }],
      }),
    })
    const out = await fixture({ ".cmake/api/v1/query/codemodel-v2": "" })
    const p = await discover(root)
    const o = { ...p.options, generator: "Ninja" }
    assert.equal(o.preset, false)
    const hooks = {
      configure: async () => {
        await run(root, "cmake", [
          "--preset",
          "dev",
          "-B",
          out,
          "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON",
        ])
        return out
      },
      build: async () => {
        await run(root, "cmake", ["--build", out])
      },
    }
    await applyConfig(p, o, snapshot(root), log, {}, hooks)
    assert.ok(p.targets.some((t) => t.name === "app"))
    const settings = join(root, ".vscode/settings.json")
    const data = json(await read(settings))
    assert.equal(
      data["C_Cpp.default.compileCommands"],
      join(out, "compile_commands.json"),
    )
    assert.ok(
      data["clangd.arguments"].includes("--compile-commands-dir=" + out),
    )
    assert.equal(data["cmake.generator"], undefined)
    assert.equal(data["cmake.buildDirectory"], undefined)
    await preflight(p, o)
    assert.ok(
      !(await planFor(p, o)).changes.some(
        (c) => c.file === ".vscode/settings.json",
      ),
    )
    await verify(p, o, log, hooks)
    await restore(root, snapshot(root))
    assert.equal(await read(settings), null)
  },
)
test("手工修改受管文件引入不可无损表达的语义时降级为未托管", { skip: !linux }, async () => {
  const root = await fixture({
    "CMakeLists.txt": [
      CMAKE_MARKER,
      "cmake_minimum_required(VERSION 3.20)",
      "project(app LANGUAGES CXX)",
      "set(CMAKE_CXX_STANDARD 23)",
      "add_executable(app main.cpp)",
      "",
    ].join("\n"),
    "main.cpp": starter,
  })
  const p = await discover(root)
  assert.equal(p.managed, false)
  assert.ok(
    p.cmake?.unsupported.some((u) =>
      /CMAKE_CXX_STANDARD/.test(u.reason ?? ""),
    ),
  )
})
test("格式化保留静态库循环依赖所需的链接顺序与重复项", { skip: !linux }, async () => {
  const root = await fixture({
    "CMakeLists.txt": [
      "cmake_minimum_required(VERSION 3.20)",
      "project(link_order LANGUAGES CXX)",
      "add_library(A STATIC a1.cpp a2.cpp)",
      "add_library(B STATIC b.cpp)",
      "add_executable(app main.cpp)",
      "target_link_libraries(app PRIVATE A B A)",
      "",
    ].join("\n"),
    "a1.cpp": 'extern "C" int b2();\nextern "C" int a1() { return b2(); }\n',
    "a2.cpp": 'extern "C" int a2() { return 2; }\n',
    "b.cpp": 'extern "C" int a2();\nextern "C" int b2() { return a2(); }\n',
    "main.cpp":
      'extern "C" int a1();\nint main() { return a1() == 2 ? 0 : 1; }\n',
  })
  const before = await discover(root)
  assert.deepEqual(
    before.cmake?.targets.find((t) => t.name === "app")?.links.map((x) => x.value),
    ["A", "B", "A"],
  )
  await formatCmake(before, snapshot(root), log)
  const text = (await read(join(root, "CMakeLists.txt")))!
  assert.match(
    text,
    /target_link_libraries\(app PRIVATE\n    A\n    B\n    A\n\)/,
  )
  const managed = await validateFormatted(root)
  assert.equal(managed.managed, true)
  await run(root, "./build/app", [])
})
test(
  "Linux/ELF 交叉编译使用目标编译器并跳过本机 GDB 检查",
  { skip: !linux },
  async (t) => {
    if (!(await run(tmpdir(), "which", ["arm-linux-gnueabihf-g++"]).catch(() => ""))) {
      t.skip("未安装 arm-linux-gnueabihf-g++")
      return
    }
    const root = await fixture({ "main.cpp": starter })
    const p = await setup(root, {
      targetEnv: "cross",
      targetTriple: "arm-linux-gnueabihf",
      compiler: "GCC",
      directory: "build-arm",
    })
    const db = (await read(join(root, "build-arm/compile_commands.json")))!
    assert.match(db, /arm-linux-gnueabihf-g\+\+/)
    const preset = (await read(join(root, "CMakePresets.json")))!
    assert.match(preset, /"CMAKE_SYSTEM_NAME": "Linux"/)
    assert.match(preset, /"CMAKE_SYSTEM_PROCESSOR": "arm"/)
    const settings = json(await read(join(root, ".vscode/settings.json")))
    assert.ok(
      settings["clangd.arguments"].some(
        (x: string) =>
          x.startsWith("--query-driver=/") && x.includes("arm-linux-gnueabihf"),
      ),
    )
    assert.ok(p.versions["arm-linux-gnueabihf-g++"])
    await assert.rejects(
      preflight(p, { ...p.options, targetEnv: "native" }),
      /编译器或工具链已变更/,
    )
  },
)
test(
  "自定义 CMake Toolchain 文件负责选择编译器",
  { skip: !linux },
  async (t) => {
    if (!(await run(tmpdir(), "which", ["arm-linux-gnueabihf-g++"]).catch(() => ""))) {
      t.skip("未安装 arm-linux-gnueabihf-g++")
      return
    }
    const root = await fixture({
      "main.cpp": starter,
      "toolchain.cmake": [
        "set(CMAKE_SYSTEM_NAME Linux)",
        "set(CMAKE_SYSTEM_PROCESSOR arm)",
        "set(CMAKE_C_COMPILER arm-linux-gnueabihf-gcc)",
        "set(CMAKE_CXX_COMPILER arm-linux-gnueabihf-g++)",
        "",
      ].join("\n"),
    })
    const p = await setup(root, {
      targetEnv: "toolchain",
      toolchainFile: "toolchain.cmake",
      directory: "build-toolchain",
    })
    const cache = (await read(join(root, "build-toolchain/CMakeCache.txt")))!
    assert.match(cache, /CMAKE_TOOLCHAIN_FILE:[^=]+=.+toolchain\.cmake/)
    const db = (await read(join(root, "build-toolchain/compile_commands.json")))!
    assert.match(db, /arm-linux-gnueabihf-g\+\+/)
    const settings = json(await read(join(root, ".vscode/settings.json")))
    assert.ok(
      settings["clangd.arguments"].some(
        (x: string) =>
          x.startsWith("--query-driver=/") && x.includes("arm-linux-gnueabihf"),
      ),
    )
    assert.equal(p.options.targetEnv, "toolchain")
  },
)
test(
  "旧构建目录新增交叉目标或 Toolchain 会被缓存检查拒绝",
  { skip: !linux },
  async (t) => {
    if (
      !(await run(tmpdir(), "which", ["arm-linux-gnueabihf-g++"]).catch(
        () => "",
      ))
    ) {
      t.skip("未安装 arm-linux-gnueabihf-g++")
      return
    }
    const root = await fixture({ "main.cpp": starter })
    const host = await setup(root)
    await assert.rejects(
      preflight(host, {
        ...host.options,
        targetEnv: "cross",
        targetTriple: "arm-linux-gnueabihf",
      }),
      /编译器或工具链已变更.*build-arm-linux-gnueabihf/s,
    )
    await fs.writeFile(
      join(root, "toolchain.cmake"),
      "set(CMAKE_SYSTEM_NAME Linux)\nset(CMAKE_C_COMPILER arm-linux-gnueabihf-gcc)\n",
    )
    await assert.rejects(
      preflight(host, {
        ...host.options,
        targetEnv: "toolchain",
        toolchainFile: "toolchain.cmake",
      }),
      /编译器或工具链已变更/,
    )
  },
)
test(
  "交叉编译验证拒绝错误架构的实际产物",
  { skip: !linux },
  async (t) => {
    if (process.arch !== "x64") {
      t.skip("本机不是 x86-64，无法复现错误架构产物")
      return
    }
    const root = await fixture({ "main.cpp": starter })
    const p = await discover(root)
    const o = {
      ...p.options,
      targetEnv: "cross",
      targetTriple: "arm-linux-gnueabihf",
      compiler: "Custom",
      cc: "gcc",
      cxx: "g++",
      directory: "build-wrong-arch",
    }
    await applyConfig(p, o, snapshot(root), log)
    const built = await discover(root, o)
    await assert.rejects(
      verify(built, o, log),
      /目标架构不匹配：预期 ARM，实际 x86-64/,
    )
  },
)
test(
  "标准探测按编译器角色区分带版本号的 C++ 编译器",
  { skip: !linux },
  async (t) => {
    if (
      !(await run(tmpdir(), "which", ["arm-linux-gnueabihf-g++-13"]).catch(
        () => "",
      ))
    ) {
      t.skip("未安装 arm-linux-gnueabihf-g++-13")
      return
    }
    const o = {
      ...defaults,
      mode: "CMake",
      targetEnv: "cross",
      targetTriple: "arm-linux-gnueabihf",
      compiler: "Custom",
      cc: "arm-linux-gnueabihf-gcc",
      cxx: "arm-linux-gnueabihf-g++-13",
    }
    const { standards } = await probeCompilers(tmpdir(), o)
    assert.ok(standards["arm-linux-gnueabihf-g++-13"].includes("20"))
    assert.ok(!standards["arm-linux-gnueabihf-gcc"].includes("20"))
  },
)
test("受管工程从包管理添加 pkg-config 依赖并构建", { skip: !linux }, async () => {
  const root = await fixture({})
  const p = await setup(root)
  assert.equal(p.managed, true)
  const doc = addPkgConfigDependency(p.cmake!, "zlib", "")
  await applyConfig(p, { ...p.options, system: ["zlib"] }, snapshot(root), log, {
    cmake: doc,
  })
  const text = (await read(join(root, "CMakeLists.txt")))!
  assert.match(text, /find_package\(PkgConfig REQUIRED\)/)
  assert.match(
    text,
    /pkg_check_modules\(CPPPLUS_0 REQUIRED IMPORTED_TARGET zlib\)/,
  )
  assert.match(
    text,
    /target_link_libraries\([\w.-]+ PRIVATE\s+PkgConfig::CPPPLUS_0/,
  )
  const after = await discover(root)
  assert.deepEqual(after.options.system, ["zlib"])
  await verify(after, after.options, log)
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
test("APT 的 fmt 复用系统模块，不创建项目 vcpkg 清单", { skip: !linux }, async (t) => {
  const root = await fixture({
    "main.cpp": '#include <fmt/core.h>\nint main(){fmt::print("system fmt");}\n',
  })
  const p = await discover(root)
  const pkg = (await search(root, p.options, "APT", "libfmt-dev")).find(x=>x.name==="libfmt-dev")
  if(!pkg?.installed) return t.skip("未安装 libfmt-dev")
  assert.ok(pkg.modules?.includes("fmt"))
  const hit=(await search(root,p.options,"自动","fmt"))[0]
  assert.equal(hit.provider,"pkg-config")
  assert.equal(hit.owner,"libfmt-dev")
  const built=await setup(root,{system:[hit.name]})
  assert.equal(await run(root,"./"+built.targets[0].program,[]),"system fmt")
  assert.equal(await read(join(root,"vcpkg.json")),null)
})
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
  "项目环境从空清单创建，移除最后一项后可继续同步",
  { skip: !linux || !process.env.VCPKG_ROOT },
  async (t) => {
    const root = await fixture({ "main.cpp": starter })
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const p = await setup(root, { useVcpkg: true, systemBinaries: true })
    assert.equal(p.dependencies?.exists, true)
    const o = { ...p.options, ports: ["vcpkg-cmake"] }
    await applyConfig(p, o, snapshot(root), log)
    const latest = await discover(root, o)
    assert.ok(
      latest.dependencies?.installed.some((x) => x.name === "vcpkg-cmake"),
    )
    await applyConfig(latest, { ...o, ports: [] }, snapshot(root), log)
    assert.deepEqual((await discover(root)).dependencies?.installed, [])
  },
)
test(
  "项目环境为 C 和 C++ 共享依赖，删除目录后从清单恢复",
  { skip: !linux || !process.env.VCPKG_ROOT },
  async (t) => {
    const root = await fixture({
      "main.cpp":
        '#include <localmath.h>\nextern "C" int from_c(void);\nint main(){return from_c()-ANSWER;}\n',
      "part.c": "#include <localmath.h>\nint from_c(void){return ANSWER;}\n",
      "vcpkg-configuration.json": JSON.stringify({
        "overlay-ports": ["./ports"],
      }),
      "ports/localmath/vcpkg.json": JSON.stringify({
        name: "localmath",
        version: "1.0.0",
      }),
      "ports/localmath/portfile.cmake": [
        'file(WRITE "${CURRENT_PACKAGES_DIR}/include/localmath.h" "#define ANSWER 42\\n")',
        'file(WRITE "${CURRENT_PACKAGES_DIR}/share/localmath/copyright" "Test fixture")',
        'file(WRITE "${CURRENT_PACKAGES_DIR}/share/localmath/localmathConfig.cmake" [=[',
        "add_library(localmath::localmath INTERFACE IMPORTED)",
        'set_target_properties(localmath::localmath PROPERTIES INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_CURRENT_LIST_DIR}/../../include")',
        "]=])",
      ].join("\n"),
    })
    t.after(() => fs.rm(root, { force: true, recursive: true }))
    const p = await setup(root, {
      ports: ["localmath"],
      links: { localmath: "localmath localmath::localmath" },
      systemBinaries: true,
    })
    assert.equal(
      p.dependencies?.installed.find((x) => x.name === "localmath")?.version,
      "1.0.0",
    )
    await run(root, "./" + p.targets[0].program, [])
    const mapping = "localmath localmath::localmath"
    const unlinked = editLinks(p, p.options, p.cmake!, p.cmake!.targets[0].name, [])
    // An installed but unlinked port no longer contributes include directories.
    const main = join(root, "main.cpp"), part = join(root, "part.c")
    const sources = await Promise.all([fs.readFile(main), fs.readFile(part)])
    await fs.writeFile(main, starter)
    await fs.writeFile(part, "int from_c(void){return 0;}\n")
    await applyConfig(p, unlinked.options, snapshot(root), log, { cmake: unlinked.model })
    const stillInstalled = await validated(await discover(root, unlinked.options))
    assert.deepEqual(stillInstalled.options.ports, ["localmath"])
    assert.ok(
      stillInstalled.dependencies?.installed.some(
        (x) => x.name === "localmath",
      ),
    )
    assert.deepEqual(stillInstalled.cmake!.targets[0].links, [])
    const rows = libraryLists(stillInstalled, stillInstalled.options, stillInstalled.cmake!)
    assert.deepEqual(rows.project, [])
    assert.ok(rows.installed.some(x => x.name === "localmath" && !x.targets.length))
    const relinked = setPackageTargets(stillInstalled.cmake!, "", mapping, [
      { target: p.cmake!.targets[0].name, scope: "PRIVATE" },
    ])
    await fs.writeFile(main, sources[0])
    await fs.writeFile(part, sources[1])
    await applyConfig(stillInstalled, p.options, snapshot(root), log, {
      cmake: relinked,
    })
    await verify(stillInstalled, p.options, log)
    await fs.rename(join(root, ".venv_cxx"), join(root, ".previous"))
    const empty = await discover(root, p.options)
    assert.equal(empty.dependencies?.exists, false)
    await applyConfig(
      empty,
      { ...empty.options, systemBinaries: true },
      snapshot(root),
      log,
    )
    const restored = await discover(root, p.options)
    assert.ok(
      restored.dependencies?.installed.some((x) => x.name === "localmath"),
    )
    if (
      process.arch === "x64" &&
      (await run(root, "which", ["arm-linux-gnueabihf-g++"]).catch(() => ""))
    ) {
      const cross = {
        ...restored.options,
        targetEnv: "cross",
        targetTriple: "arm-linux-gnueabihf",
        vcpkgTriplet: "arm-linux",
        directory: "build-arm",
        systemBinaries: true,
      }
      await applyConfig(restored, cross, snapshot(root), log)
      await verify(restored, cross, log)
      const env = (await discover(root)).dependencies!
      assert.deepEqual(
        env.installed
          .filter((x) => x.name === "localmath")
          .map((x) => x.triplet)
          .sort(),
        ["arm-linux", "x64-linux"],
      )
    }
  },
)
test(
  "手写工程自动追加链接、构建、解除并恢复原文",
  { skip: !linux },
  async () => {
    const source =
      "cmake_minimum_required(VERSION 3.20)\nproject(untouched CXX)\n# preserve\nadd_executable(sample main.cpp)\n"
    const root = await fixture({
      "CMakeLists.txt": source,
      "main.cpp":
        "#include <zlib.h>\nint main(){return zlibVersion()==nullptr;}\n",
    })
    const p = await discover(root)
    assert.ok(p.linkBase)
    const edit = editLinks(p, p.options, p.cmake!, "sample", [
      { value: "zlib", scope: "PRIVATE" },
    ])
    assert.deepEqual(edit.options.system, ["zlib"])
    await applyConfig(p, edit.options, snapshot(root), log, {
      cmake: edit.model,
    })
    const linked = await discover(root, edit.options)
    assert.ok(linked.linkBase)
    assert.ok(linked.cmakeSource!.startsWith(source))
    await verify(linked, linked.options, log)
    const cleared = editLinks(
      linked,
      linked.options,
      linked.cmake!,
      "sample",
      [],
    )
    await applyConfig(linked, cleared.options, snapshot(root), log, {
      cmake: cleared.model,
    })
    assert.equal(await read(join(root, "CMakeLists.txt")), source)
    await restore(root, snapshot(root))
    assert.equal(await read(join(root, "CMakeLists.txt")), linked.cmakeSource)
  },
)
test(
  "未托管工程向已有条件清单追加依赖，保留手写构建文件",
  {
    skip: !linux || !process.env.VCPKG_ROOT,
  },
  async () => {
    const source =
      "cmake_minimum_required(VERSION 3.20)\nproject(raw CXX)\nadd_executable(raw main.cpp)\n"
    const existing = [{ name: "zlib", platform: "windows" }]
    const root = await fixture({
      "CMakeLists.txt": source,
      "main.cpp": starter,
      "vcpkg.json": JSON.stringify({ dependencies: existing }),
    })
    const p = await setup(root, {
      ports: ["zlib", "fmt"],
      assetMirror: process.env.TEST_ASSET_MIRROR || "",
    })
    assert.equal(await read(join(root, "CMakeLists.txt")), source)
    assert.deepEqual(json(p.manifestSource!).dependencies, [...existing, "fmt"])
    assert.ok(p.dependencies?.installed.some((x) => x.name === "fmt"))
    const edit = bindDependency(
      p,
      { model: p.cmake!, options: p.options },
      false,
      "fmt",
      "fmt fmt::fmt",
      [{ target: "raw", scope: "PRIVATE" }],
    )
    await applyConfig(p, edit.options, snapshot(root), log, {
      cmake: edit.model,
    })
    const linked = await discover(root, edit.options)
    assert.ok(linked.linkBase)
    assert.match(
      linked.cmakeSource!,
      /target_link_libraries\(raw PRIVATE fmt::fmt\)/,
    )
    await verify(linked, edit.options, log)
    await restore(root, snapshot(root))
    // Reuse a real cache without asking vcpkg to fix the missing dependency.
    await fs.writeFile(
      join(root, "vcpkg.json"),
      JSON.stringify({
        dependencies: [{ name: "zlib", platform: "linux" }, "fmt"],
      }),
    )
    const changed = await discover(root, p.options)
    await assert.rejects(
      applyConfig(
        changed,
        changed.options,
        snapshot(root),
        log,
        {},
        {
          configure: async () => join(root, changed.options.directory),
        },
      ),
      /zlib:.*linux/,
    )
  },
)
test(
  "vcpkg fmt 安装和自动链接",
  { skip: !linux || !process.env.VCPKG_ROOT },
  async () => {
    const root = await fixture({
      "main.cpp":
        '#include <fmt/core.h>\nint main(){fmt::print("Hello fmt");}\n',
    })
    const fresh = await discover(root)
    // Exercise a missing port even on systems with a global fmt.pc.
    fresh.availableModules = []
    const edit = editLinks(
      fresh,
      fresh.options,
      previewCmakeModel(fresh, fresh.options),
      fresh.options.name,
      [{ value: "fmt", scope: "PRIVATE" }],
    )
    const p = await setup(root, {
      ...edit.options,
      assetMirror: process.env.TEST_ASSET_MIRROR || "",
    })
    assert.equal((await search(root, p.options, "vcpkg", "fmt"))[0].name, "fmt")
    assert.equal(await run(root, "./" + p.targets[0].program, []), "Hello fmt")
    await restore(root, snapshot(root))
    assert.equal(await read(join(root, "vcpkg.json")), null)
  },
)
