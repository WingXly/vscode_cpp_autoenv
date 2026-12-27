import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { discover } from "../src/inspect"
import { applyConfig, preflight, verify } from "../src/engine"
import { targetFacts } from "../src/target/facts"
import { workspaceName, targetTree } from "../src/tree"
import { decodeOutput, execRaw } from "../src/host/process"
import { WindowsProgramLocator, hostPrograms } from "../src/host/programs"
import { peArchitecture, windowsTriplet } from "../src/host/windows"
import { testRegistration } from "../src/ctest"
import { cmakeVars, planFor, previewCmakeModel } from "../src/generate"
import { safe, run, json, read } from "../src/io"
import { sameHostPath } from "../src/host/paths"
import { windowsToolInstaller } from "../src/host/tools"
import { windowsShell } from "../src/host/terminal"

test("Windows 区分 MinGW 和 MSVC 的目标 ABI", () => {
  assert.equal(windowsTriplet("i686-w64-mingw32"), "x86-mingw-dynamic")
  assert.equal(windowsTriplet("x86_64-w64-windows-gnu"), "x64-mingw-dynamic")
  assert.equal(windowsTriplet("aarch64-pc-windows-msvc"), "arm64-windows")
  assert.equal(windowsTriplet("aarch64-linux-gnu"), undefined)
  assert.equal(windowsTriplet("x64-pc-windows-msvc"), "x64-windows")
})

test("Windows 安装适配器只使用受支持的包并保留 PowerShell 字面量", () => {
  assert.deepEqual(windowsToolInstaller.installCommand("cmake"), [
    "winget.exe",
    "install",
    "--exact",
    "--id",
    "Kitware.CMake",
  ])
  assert.equal(windowsToolInstaller.installCommand("bear"), undefined)
  assert.equal(windowsShell(["git", "a'b $x"]).shellArgs[1], "-EncodedCommand")
  assert.equal(
    decodeOutput(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), true),
    "中文",
  )
})

test("工作区名称只对 Windows 路径拆分反斜杠", () => {
  assert.equal(workspaceName("/tmp/a\\b"), "a\\b")
  assert.equal(targetTree("/tmp/a\\b", []).tree.name, "a\\b")
  assert.equal(workspaceName("C:\\code\\app"), "app")
})

test("ARM64EC 和 ARM64X 的 PE 头保留各自架构", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "cpp pe-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = join(dir, "header")
  const data = Buffer.alloc(70)
  data.writeUInt16LE(0x5a4d)
  data.writeUInt32LE(64, 60)
  data.writeUInt32LE(0x4550, 64)
  for (const [code, expected] of [
    [0xa641, "arm64ec"],
    [0xa64e, "arm64x"],
  ] as const) {
    data.writeUInt16LE(code, 68)
    await fs.writeFile(file, data)
    assert.equal(await peArchitecture(file), expected)
  }
})

const win = process.platform === "win32"

test(
  "Windows PowerShell 5.1 保留空参数、双引号、中文和尾反斜杠",
  { skip: !win },
  async () => {
    const args = [
      "",
      "C:\\Program Files\\My App\\",
      'foo"bar',
      "中文' $x",
      'a\\"b',
    ]
    const shell = windowsShell(
      [
        process.execPath,
        "-e",
        "console.log(JSON.stringify(process.argv.slice(1)))",
        ...args,
      ],
      true,
    )
    const result = await execRaw(shell.shellPath, shell.shellArgs, {
      timeout: 15000,
    })
    assert.ifError(result.error)
    assert.deepEqual(JSON.parse(result.stdout), args)
  },
)

test(
  "Windows 扫描排除工程内同名程序、相对 PATH 和反斜杠构建目录",
  { skip: !win },
  async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), "cpp scan-"))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    if (!(await hostPrograms.locate("gcc", root))) return t.skip("缺少 gcc")
    await fs.writeFile(
      join(root, "marker.c"),
      '#include <stdio.h>\nint main(){fclose(fopen("unexpected","w"));return 0;}\n',
    )
    await run(root, "gcc", ["marker.c", "-o", "shadow.exe"])
    for (const name of [
      "gcc",
      "g++",
      "cmake",
      "clang",
      "clangd",
      "pkg-config",
      "mingw32-make",
      "gdb",
      "powershell",
      "vcpkg",
    ])
      await fs.copyFile(join(root, "shadow.exe"), join(root, name + ".exe"))
    const local = new WindowsProgramLocator(".;..;" + root)
    assert.equal(await local.locate("gcc", root), "")
    assert.equal(await local.locate("../gcc", root), "")
    assert.equal(await local.locate("D:gcc", root), "")
    await assert.rejects(run(root, "shadow", []), /PATH/)
    await fs.mkdir(join(root, "genfiles/sub"), { recursive: true })
    await fs.writeFile(join(root, "genfiles/sub/ignored.cpp"), "")
    const project = await discover(root, { directory: "genfiles\\sub" })
    assert.deepEqual(project.source, ["marker.c"])
    assert.equal(await read(join(root, "unexpected")), null)
    assert.ok(project.versions.gcc)
    assert.ok(project.windows?.paths.gcc)
    const opts = {
      ...project.options,
      compiler: "Custom",
      cc: project.windows!.paths.gcc,
      cxx: project.windows!.paths["g++"],
    }
    await planFor(project, opts)
    const facts = targetFacts(
      opts,
      { os: "windows", arch: "x64", defaultTriplet: "x64-windows" },
      project.dependencies,
    )
    assert.equal(
      facts.vcpkgTriplet,
      project.dependencies?.compilerTriplets?.gcc,
    )
    assert.ok(facts.vcpkgTriplet?.includes("mingw"))
    assert.throws(
      () =>
        cmakeVars(project, {
          ...opts,
          targetEnv: "cross",
          targetTriple: "i686-w64-mingw32",
        }),
      /Toolchain/,
    )
    project.windows!.paths.clang = process.execPath
    project.windows!.paths["clang++"] = process.execPath
    project.dependencies!.compilerTriplets!.clang = "x64-windows"
    for (const mode of ["CMake", "Direct", "Active"] as const) {
      const clangPlan = await planFor(project, {
        ...opts,
        mode,
        compiler: "Clang",
      })
      const file =
        mode === "CMake" ? ".vscode/settings.json" : ".vscode/launch.json"
      const debug = clangPlan.changes.find((x) => x.file === file)?.after ?? ""
      assert.match(debug, /cppvsdbg/)
      assert.doesNotMatch(debug, /miDebuggerPath|MIMode/)
    }
    for (const warnings of ["-Wall,-Wextra", "-Wall,-Wextra,-Werror"]) {
      const model = previewCmakeModel(project, {
        ...opts,
        compiler: "MSVC",
        warnings,
        sanitize: "address",
      })
      assert.doesNotMatch(JSON.stringify(model), /-Wextra|-Werror|-fsanitize/)
      assert.match(JSON.stringify(model), /\/W4/)
    }
  },
)

test(
  "自定义 Toolchain 构建 Windows PE，按实际架构验证",
  { skip: !win },
  async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), "cpp toolchain-"))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    if (
      !(await hostPrograms.locate("gcc", root)) ||
      !(await hostPrograms.locate("cmake", root))
    )
      return t.skip("缺少 gcc 或 cmake")
    await fs.writeFile(join(root, "main.c"), "int main(void){return 0;}\n")
    await fs.writeFile(
      join(root, "toolchain.cmake"),
      "set(CMAKE_SYSTEM_NAME Windows)\nset(CMAKE_C_COMPILER gcc)\n",
    )
    const project = await discover(root, {
      targetEnv: "toolchain",
      toolchainFile: "toolchain.cmake",
      clangd: false,
    })
    if (!project.versions.make && !project.versions.ninja)
      return t.skip("缺少生成器")
    const lines: string[] = []
    const log = (line: string) => {
      lines.push(line)
    }
    await applyConfig(project, project.options, join(root, ".snapshot"), log)
    await verify(project, project.options, log)
    assert.match(lines.join("\n"), /Windows PE/)
    await fs.rm(join(root, project.targets[0].program))
    await assert.rejects(
      verify(project, project.options, log, { build: async () => {} }),
      /未找到调试程序/,
    )
  },
)

test("WinGet App Execution Alias 和 PATHEXT", { skip: !win }, async (t) => {
  const folder = join(process.env.LOCALAPPDATA!, "Microsoft/WindowsApps")
  if (!(await fs.lstat(join(folder, "winget.exe")).catch(() => null)))
    return t.skip("未安装 WinGet")
  const located = await new WindowsProgramLocator(folder, ".BAT;.EXE").locate(
    "winget",
  )
  assert.ok(sameHostPath(located, join(folder, "winget.exe")))
  assert.match(await run(tmpdir(), located, ["--version"]), /v?\d+\./)
})

test(
  "CTest 注册匹配盘符大小写，兼容缺少来源注释的旧文件",
  { skip: !win },
  async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), "cpp ctest-"))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const source = root[0].toLowerCase() + root.slice(1)
    const home = root[0].toUpperCase() + root.slice(1).replace(/\\/g, "/")
    await fs.writeFile(
      join(root, "CMakeCache.txt"),
      "CMAKE_HOME_DIRECTORY:INTERNAL=" + home + "\n",
    )
    for (const text of ["# Source directory: " + home, "# CTest"]) {
      await fs.writeFile(join(root, "CTestTestfile.cmake"), text)
      assert.ok(
        sameHostPath((await testRegistration(source, [root])).dir, root),
      )
    }
  },
)
test(
  "Windows 工作区相对路径检查混合分隔符和目录联接",
  { skip: !win },
  async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), "cpp safety-"))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    assert.ok(sameHostPath("d:/cpp/App", "D:\\cpp\\App"))
    await fs.mkdir(join(root, "real"))
    await fs.symlink(join(root, "real"), join(root, "link"), "junction")
    await assert.rejects(safe(root, "link/settings.json"), /符号链接/)
    await assert.rejects(safe(root, "d:settings.json"), /相对路径/)
  },
)

for (const mode of [
  "CMake",
  "Direct",
  "Active",
  "Make",
  "MSVC",
  "Clang",
] as const) {
  test(
    "Windows 实际构建、检查 PE 和编译数据库 · " + mode,
    { skip: !win },
    async (t) => {
      const root = await fs.mkdtemp(join(tmpdir(), "cpp windows-"))
      t.after(() => fs.rm(root, { recursive: true, force: true }))
      const msvc = mode === "MSVC" || mode === "Clang"
      const tools =
        mode === "Clang"
          ? ["clang", "clang++", "cmake", "ninja"]
          : msvc
            ? ["cl", "ninja", "cmake"]
            : ["gcc", "g++"]
      for (const tool of tools)
        if (!(await hostPrograms.locate(tool, root)))
          return t.skip("缺少 " + tool)
      if (
        mode === "Clang" &&
        !(await run(root, "clang", ["-dumpmachine"])).includes("windows-msvc")
      )
        return t.skip("仅测试 Clang 的 MSVC ABI")
      await fs.mkdir(join(root, "src"))
      await fs.writeFile(
        join(root, "src/main.cpp"),
        "#include <vector>\nint main(){return std::vector<int>{}.size();}\n",
      )
      if (mode === "CMake" || mode === "Direct")
        await fs.writeFile(
          join(root, "src/lib.c"),
          "int answer(void){return 42;}\n",
        )
      if (mode === "Make")
        await fs.writeFile(
          join(root, "Makefile"),
          "app.exe: src/main.cpp\n\t@echo built>>build.log\n\tg++ -g src/main.cpp -o app.exe\n",
        )
      const p = await discover(root, {
        mode: msvc ? "CMake" : mode,
        compiler: msvc ? mode : "GCC",
        ...(msvc ? { generator: "Ninja" } : {}),
      })
      const o = p.options
      if (
        mode === "CMake" &&
        (!p.versions.cmake || !(p.versions.ninja || p.versions.make))
      )
        return t.skip("缺少 CMake 或生成器")
      if (mode === "Make" && !p.versions.make) return t.skip("缺少 make")
      assert.deepEqual(
        p.source,
        mode === "CMake" || mode === "Direct"
          ? ["src/lib.c", "src/main.cpp"]
          : ["src/main.cpp"],
      )
      if (!p.versions.clangd) o.clangd = false
      const log: string[] = []
      const write = (line: string) => {
        log.push(line)
      }
      await applyConfig(
        p,
        o,
        join(root, ".snapshot"),
        write,
        {},
        {
          async configure() {
            const query = join(root, o.directory, ".cmake/api/v1/query")
            await fs.mkdir(query, { recursive: true })
            await fs.writeFile(join(query, "codemodel-v2"), "")
            await run(root, "cmake", ["--preset", "cpp-plus"], 120000)
            return join(root, o.directory)
          },
        },
      )
      if (mode === "Make")
        assert.equal(await read(join(root, "build.log")), null)
      const settings = json(await read(join(root, ".vscode/settings.json")))
      if (o.mode === "CMake") {
        if (msvc) assert.equal(settings["cmake.debugConfig"].type, "cppvsdbg")
        else assert.equal(settings["cmake.debugConfig"].MIMode, "gdb")
      } else {
        const launch = json(await read(join(root, ".vscode/launch.json")))
        assert.ok(
          launch.configurations.every((c: { program: string }) =>
            c.program.endsWith(".exe"),
          ),
        )
      }
      const project = await discover(root, o)
      await preflight(project, o)
      await verify(project, o, write)
      if (mode === "Make")
        assert.equal((await read(join(root, "build.log")))?.trim(), "built")
      const file =
        o.mode === "CMake"
          ? project.targets[0].program
          : mode === "Active"
            ? "src/main.exe"
            : mode === "Make"
              ? "app.exe"
              : "bin/" + o.name + ".exe"
      const arch = await peArchitecture(join(root, file))
      assert.ok(arch)
      const vars = cmakeVars(p, { ...o, useVcpkg: true })
      assert.equal(
        vars.VCPKG_TARGET_TRIPLET,
        arch + (msvc ? "-windows" : "-mingw-dynamic"),
      )
      if (!msvc && p.versions.gdb)
        assert.match(log.join("\n"), /✓ GDB 已读取符号/)
      if (mode !== "Make" && o.clangd)
        assert.match(log.join("\n"), /✓ clangd 编译参数/)
    },
  )
}
