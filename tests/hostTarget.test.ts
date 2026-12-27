import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  currentHost,
  defaultTripletFor,
  hostAllowsWorkspaceOperations,
  hostOs,
} from "../src/host/environment"
import {
  targetFacts,
  vcpkgHostTriplet,
  vcpkgTargetTriplet,
} from "../src/target/facts"
import { cmakeVars } from "../src/generate"
import { dependencyEnvironment } from "../src/packages"
import { defaults, type Options, type Project } from "../src/model"
import { portRequirements } from "../src/platform"
import { scanCmakeGraph } from "../src/cmakeGraph"
import { initCmakeSyntax } from "../src/cmakeSyntax"

const host = {
  arch: "x64",
  defaultTriplet: "x64-linux",
  hostTriplet: "arm64-linux",
}

test("宿主事实来自宿主，VCPKG_DEFAULT_HOST_TRIPLET 只覆盖 host triplet", async () => {
  const facts = currentHost("ssh-remote", { VCPKG_DEFAULT_HOST_TRIPLET: "arm64-linux" }, {
    os: "linux",
    arch: "x64",
    home: "/home/tester",
  })
  assert.equal(facts.os, "linux")
  assert.equal(facts.arch, "x64")
  assert.equal(facts.home, "/home/tester")
  assert.equal(facts.defaultTriplet, "x64-linux")
  assert.equal(facts.hostTriplet, "arm64-linux")
  assert.equal(hostAllowsWorkspaceOperations(facts), true)
  assert.equal(defaultTripletFor("ia32"), "x86-linux")

  const windows = currentHost(undefined, {}, { os: "windows", arch: "x64", home: "C:/Users/t" })
  assert.equal(hostOs("win32"), "windows")
  assert.equal(hostAllowsWorkspaceOperations(windows), true)
  assert.equal(windows.defaultTriplet, "x64-windows")
  assert.equal(targetFacts(undefined, windows).system, "Windows")
  assert.equal(hostAllowsWorkspaceOperations({ os: "macos" }), false)
  assert.equal(hostOs("darwin"), "macos")
  assert.equal(hostOs("freebsd"), "other")

  const root = await mkdtemp(join(tmpdir(), "cpp-plus-host-env-"))
  try {
    const environment = await dependencyEnvironment(root, facts)
    assert.equal(environment.native, "x64-linux")
    assert.equal(environment.host, "arm64-linux")
    assert.equal(environment.exists, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("目标事实区分本机、交叉与未知 Toolchain", () => {
  const native = targetFacts(
    { ...defaults, targetEnv: "native", compiler: "Clang" } as Options,
    host,
  )
  assert.deepEqual(native, {
    kind: "native",
    system: "Linux",
    arch: "x64",
    compilerId: "Clang",
    vcpkgTriplet: "x64-linux",
  })
  // 旧行为：非 Clang（含 Custom）在静态图中按 GNU 求值。
  assert.equal(
    targetFacts({ ...defaults, targetEnv: "native", compiler: "Custom" } as Options, host)
      .compilerId,
    "GNU",
  )

  const cross = targetFacts(
    {
      ...defaults,
      targetEnv: "cross",
      targetTriple: " arm-linux-gnueabihf ",
      compiler: "Clang",
      vcpkgTriplet: " arm-linux ",
    } as Options,
    host,
  )
  assert.deepEqual(cross, {
    kind: "cross",
    system: "Linux",
    arch: "arm",
    triple: "arm-linux-gnueabihf",
    compilerId: "Clang",
    vcpkgTriplet: "arm-linux",
  })

  const toolchain = targetFacts(
    {
      ...defaults,
      targetEnv: "toolchain",
      targetTriple: "arm-linux-gnueabihf",
      compiler: "Clang",
      vcpkgTriplet: " arm-linux ",
    } as Options,
    host,
  )
  assert.deepEqual(toolchain, { kind: "toolchain", vcpkgTriplet: "arm-linux" })
})

test("vcpkg 目标 triplet 不使用宿主覆盖，host triplet 按缓存、环境、宿主默认依次取值", () => {
  const native: Options = { ...defaults, targetEnv: "native" }
  assert.equal(vcpkgTargetTriplet(native), undefined)
  assert.equal(vcpkgTargetTriplet(native, undefined, host.defaultTriplet), "x64-linux")
  assert.equal(vcpkgTargetTriplet(native, { native: "arm64-linux" }), "arm64-linux")
  assert.equal(vcpkgHostTriplet("cache-host", { host: "deps-host" }, host), "cache-host")
  assert.equal(vcpkgHostTriplet(undefined, { host: "deps-host" }, host), "deps-host")
  assert.equal(vcpkgHostTriplet("", undefined, host), "x64-linux")

  const cross: Options = { ...defaults, targetEnv: "cross", vcpkgTriplet: " arm-linux " }
  assert.equal(vcpkgTargetTriplet(cross, { native: "x64-linux" }), "arm-linux")
})

test("vcpkg 平台条件按目标或宿主 triplet 求值，未知保持 unknown", () => {
  const p = {
    portRules: [
      { name: "tool", host: true },
      { name: "lib", platform: "linux" },
      { name: "mystery", platform: "custom", host: false },
    ],
  }
  assert.deepEqual(portRequirements(p, "tool", "arm-linux", "x64-linux"), {
    required: ["x64-linux"],
    unknown: [],
  })
  assert.deepEqual(portRequirements(p, "lib", "arm-linux", "x64-linux"), {
    required: ["arm-linux"],
    unknown: [],
  })
  assert.deepEqual(portRequirements(p, "mystery", "arm-linux", "x64-linux"), {
    required: [],
    unknown: ["arm-linux"],
  })
})

test("CMake 变量和 ELF 输入来自目标事实，宿主覆盖不污染 native 目标", () => {
  const root = "/tmp/cpp-target"
  const nativeOptions: Options = {
    ...defaults,
    targetEnv: "native",
    compiler: "Clang",
    useVcpkg: true,
    vcpkg: "/opt/vcpkg",
  }
  const nativeProject = {
    root,
    options: nativeOptions,
    existing: false,
  } as unknown as Project
  const native = cmakeVars(nativeProject, nativeOptions, host)
  assert.equal(native.CMAKE_C_COMPILER, "clang")
  assert.equal(native.VCPKG_TARGET_TRIPLET, "x64-linux")
  assert.equal(native.VCPKG_INSTALLED_DIR, "/tmp/cpp-target/.venv_cxx/x64-linux")
  assert.match(native.CMAKE_TOOLCHAIN_FILE, /vcpkg\.cmake$/)
  for (const key of [
    "CMAKE_SYSTEM_NAME",
    "CMAKE_SYSTEM_PROCESSOR",
    "CMAKE_CROSSCOMPILING",
    "CMAKE_C_COMPILER_TARGET",
  ])
    assert.ok(!(key in native), key + " 不应由宿主猜出")

  const crossOptions: Options = {
    ...defaults,
    targetEnv: "cross",
    targetTriple: "arm-linux-gnueabihf",
    compiler: "Clang",
  }
  const cross = cmakeVars(
    { root, options: crossOptions, existing: false } as unknown as Project,
    crossOptions,
    host,
  )
  assert.equal(cross.CMAKE_SYSTEM_NAME, "Linux")
  assert.equal(cross.CMAKE_SYSTEM_PROCESSOR, "arm")
  assert.equal(cross.CMAKE_C_COMPILER_TARGET, "arm-linux-gnueabihf")
  assert.equal(cross.CMAKE_CXX_COMPILER_TARGET, "arm-linux-gnueabihf")

  const toolchainOptions: Options = {
    ...defaults,
    targetEnv: "toolchain",
    targetTriple: "arm-linux-gnueabihf",
    toolchainFile: "tc.cmake",
    compiler: "Clang",
  }
  const toolchain = cmakeVars(
    { root, options: toolchainOptions, existing: true, managed: true } as unknown as Project,
    toolchainOptions,
    host,
  )
  // 该属性名含 CPPPLUS_ 前缀，用下标读取以避开本机 Node 对同名点读取的异常。
  assert.equal(toolchain["CPPPLUS_TARGET_ENV"], "toolchain")
  assert.equal(
    toolchain.CMAKE_TOOLCHAIN_FILE,
    resolve(root, "tc.cmake").replace(/\\/g, "/"),
  )
  for (const key of [
    "CMAKE_SYSTEM_NAME",
    "CMAKE_SYSTEM_PROCESSOR",
    "CMAKE_CROSSCOMPILING",
    "CMAKE_C_COMPILER",
    "CMAKE_CXX_COMPILER",
  ])
    assert.ok(!(key in toolchain), key + " 不应由宿主或目标猜出")
})

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cpp-target-graph-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test("静态图 DEFINED 区分未定义、已定义和待判定 ABI", async t=>{
  await initCmakeSyntax()
  const root=await fixture(t)
  const flags=["WIN32","UNIX","LINUX","MSVC","MINGW"]
  for(const flag of flags){
    await mkdir(join(root,flag))
    await writeFile(join(root,flag,"CMakeLists.txt"),"add_library("+flag+" INTERFACE)\n")
  }
  await writeFile(join(root,"CMakeLists.txt"),"project(demo CXX)\n"+flags.map(x=>
    "if(DEFINED "+x+")\n  add_subdirectory("+x+")\nendif()\n").join(""))
  const check=async(os:"linux"|"windows",triplet?:string,toolchain=false)=>{
    const graph=await scanCmakeGraph(root,{...defaults,compiler:"Clang",targetEnv:toolchain?"toolchain":"native"},{},"CMakeLists.txt",[],undefined,
      {...currentHost(undefined,{}, {os}),compilerTriplets: triplet ? {clang:triplet} : {}})
    return flags.map(x=>graph.edges.find(edge=>edge.to===x+"/CMakeLists.txt")?.status)
  }
  assert.deepEqual(await check("linux"),["off","on","on","off","off"])
  assert.deepEqual(await check("windows","x64-mingw-dynamic"),["on","off","off","off","on"])
  assert.deepEqual(await check("windows","x64-windows"),["on","off","off","on","off"])
  assert.deepEqual(await check("windows"),["on","off","off","unknown","unknown"])
  assert.deepEqual(await check("windows",undefined,true),flags.map(()=>"unknown"))
})

test("静态图按目标条件区分本机、交叉与 Toolchain 未知", async t => {
  await initCmakeSyntax()
  const root = await fixture(t)
  for (const dir of ["unix", "not-unix", "cross", "arm", "clang"])
    await mkdir(join(root, dir))
  for (const dir of ["unix", "not-unix", "cross", "arm", "clang"])
    await writeFile(join(root, dir, "CMakeLists.txt"), `add_library(${dir} INTERFACE)\n`)
  await writeFile(
    join(root, "CMakeLists.txt"),
    [
      "project(demo CXX)",
      "if(UNIX AND LINUX)",
      "  add_subdirectory(unix)",
      "else()",
      "  add_subdirectory(not-unix)",
      "endif()",
      "if(CMAKE_CROSSCOMPILING)",
      "  add_subdirectory(cross)",
      "endif()",
      'if(CMAKE_SYSTEM_PROCESSOR STREQUAL "arm")',
      "  add_subdirectory(arm)",
      "endif()",
      'if(CMAKE_CXX_COMPILER_ID STREQUAL "Clang")',
      "  add_subdirectory(clang)",
      "endif()",
      "",
    ].join("\n"),
  )
  const status = (graph: Awaited<ReturnType<typeof scanCmakeGraph>>, dir: string) =>
    graph.edges.find((edge) => edge.to === dir + "/CMakeLists.txt")?.status

  const win = await scanCmakeGraph(root, { ...defaults }, {}, "CMakeLists.txt", [], undefined,
    currentHost(undefined, {}, { os: "windows" }))
  assert.equal(status(win, "unix"), "off")
  assert.equal(status(win, "not-unix"), "on")
  const native = await scanCmakeGraph(
    root,
    { ...defaults, compiler: "GCC", targetEnv: "native" },
    {},
    "CMakeLists.txt",
    [], undefined, host,
  )
  assert.equal(status(native, "unix"), "on")
  assert.equal(status(native, "cross"), "off")
  // 旧行为：native 不在静态图设置 CMAKE_SYSTEM_PROCESSOR，该分支按未启用计。
  assert.equal(status(native, "arm"), "off")
  assert.equal(status(native, "clang"), "off")

  // 旧行为：从交叉切回 native/toolchain 后残留的 targetTriple 仍参与
  // CMAKE_SYSTEM_PROCESSOR 条件，不把它顺带修成未知或忽略。
  const residual = await scanCmakeGraph(
    root,
    {
      ...defaults,
      compiler: "GCC",
      targetEnv: "native",
      targetTriple: "arm-linux-gnueabihf",
    },
    {},
    "CMakeLists.txt",
    [], undefined, host,
  )
  assert.equal(status(residual, "unix"), "on")
  assert.equal(status(residual, "arm"), "on")
  assert.equal(status(residual, "cross"), "off")

  const cross = await scanCmakeGraph(
    root,
    {
      ...defaults,
      compiler: "Clang",
      targetEnv: "cross",
      targetTriple: "arm-linux-gnueabihf",
    },
    {},
    "CMakeLists.txt",
  )
  assert.equal(status(cross, "unix"), "on")
  assert.equal(status(cross, "cross"), "on")
  assert.equal(status(cross, "arm"), "on")
  assert.equal(status(cross, "clang"), "on")

  const toolchain = await scanCmakeGraph(
    root,
    { ...defaults, compiler: "Clang", targetEnv: "toolchain", toolchainFile: "tc.cmake" },
    {},
    "CMakeLists.txt",
  )
  assert.equal(status(toolchain, "unix"), "unknown")
  assert.equal(status(toolchain, "cross"), "unknown")
  // 未出现在静态变量表中的目标处理器不会被猜成宿主值，旧求值器按未启用计。
  assert.equal(status(toolchain, "arm"), "off")
  assert.notEqual(status(toolchain, "clang"), "on")
})
