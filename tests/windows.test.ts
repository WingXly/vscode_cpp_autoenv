import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { discover } from "../src/inspect"
import { applyConfig, preflight, verify } from "../src/engine"
import { hostPrograms } from "../src/host/programs"
import { peArchitecture, windowsTriplet } from "../src/host/windows"
import { cmakeVars } from "../src/generate"
import { safe, run, json, read } from "../src/io"
import { sameHostPath } from "../src/host/paths"
import { windowsToolInstaller } from "../src/host/tools"
import { windowsShell } from "../src/host/terminal"

test("Windows 区分 MinGW 和 MSVC 的目标 ABI", () => {
  assert.equal(windowsTriplet("i686-w64-mingw32"), "x86-mingw-dynamic")
  assert.equal(windowsTriplet("x86_64-w64-windows-gnu"), "x64-mingw-dynamic")
  assert.equal(windowsTriplet("aarch64-pc-windows-msvc"), "arm64-windows")
  assert.equal(windowsTriplet("aarch64-linux-gnu"), undefined)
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
  assert.ok(
    windowsShell(["git", "a'b $x"]).shellArgs.at(-1)?.includes("'a''b $x'"),
  )
})

const win = process.platform === "win32"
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

for (const mode of ["CMake", "Direct", "Active", "Make", "MSVC"] as const) {
  test(
    "Windows 实际构建、检查 PE 和编译数据库 · " + mode,
    { skip: !win },
    async (t) => {
      const root = await fs.mkdtemp(join(tmpdir(), "cpp windows-"))
      t.after(() => fs.rm(root, { recursive: true, force: true }))
      const msvc = mode === "MSVC"
      const tools = msvc ? ["cl", "ninja", "cmake"] : ["gcc", "g++"]
      for (const tool of tools)
        if (!(await hostPrograms.locate(tool, root)))
          return t.skip("缺少 " + tool)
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
          "app.exe: src/main.cpp\n\tg++ -g src/main.cpp -o app.exe\n",
        )
      const p = await discover(root, {
        mode: msvc ? "CMake" : mode,
        compiler: msvc ? "MSVC" : "GCC",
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
