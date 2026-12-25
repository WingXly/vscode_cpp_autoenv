import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WhichProgramLocator } from "../src/host/programs"
import { compilerDrivers, cmakeVars } from "../src/generate"
import { preflight } from "../src/engine"
import { defaults, type Options, type Project } from "../src/model"

test("宿主程序定位器用 which 查询，取去空白后的首行，并保留含空格路径", async () => {
  const calls: unknown[][] = []
  const locator = new WhichProgramLocator(async (...args) => {
    calls.push(args)
    return "  /opt/tool chain/bin/cc\n/usr/bin/cc\n"
  })
  assert.equal(await locator.locate("cc", "/work with space"), "/opt/tool chain/bin/cc")
  assert.deepEqual(calls, [["/work with space", "which", ["cc"]]])
})

test("宿主程序定位器把查询失败、空输出和纯空白都视为未找到", async () => {
  assert.equal(
    await new WhichProgramLocator(async () => {
      throw Error("which exited 1")
    }).locate("absent-cc", "/work"),
    "",
  )
  assert.equal(await new WhichProgramLocator(async () => "").locate("absent-cc", "/work"), "")
  assert.equal(
    await new WhichProgramLocator(async () => " \r\n\t\n").locate("absent-cc", "/work"),
    "",
  )
})

test("compilerDrivers 通过注入的定位器解析相对命令，保留绝对路径与工程根相对路径", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-locate-"))
  try {
    const calls: { name: string; cwd: string }[] = []
    const locate = {
      async locate(name: string, cwd: string) {
        calls.push({ name, cwd })
        return name === "cc" ? "/tool chain/bin/cc" : name === "c++" ? "/usr/bin/c++" : ""
      },
    }
    const o: Options = {
      ...defaults,
      mode: "CMake",
      compiler: "Custom",
      targetEnv: "native",
      cc: "cc",
      cxx: "relative/bin/cxx",
      directory: "build",
    }
    const p = { root, options: o } as Project
    assert.deepEqual(await compilerDrivers(root, o, o.directory, locate), [
      "/tool chain/bin/cc",
      join(root, "relative/bin/cxx"),
    ])
    assert.deepEqual(calls, [{ name: "cc", cwd: root }])

    calls.length = 0
    const missing: Options = { ...o, cc: "missing-cc", cxx: "c++" }
    assert.deepEqual(await compilerDrivers(root, missing, missing.directory, locate), [
      "/usr/bin/c++",
    ])
    assert.deepEqual(calls.map((call) => call.name), ["missing-cc", "c++"])

    const build = join(root, "build")
    await fs.mkdir(build)
    await fs.writeFile(
      join(build, "CMakeCache.txt"),
      [
        "CMAKE_C_COMPILER:FILEPATH=/configured/cc",
        "CMAKE_CXX_COMPILER:FILEPATH=/configured/c++",
      ].join("\n"),
    )
    calls.length = 0
    assert.deepEqual(
      await compilerDrivers(root, o, o.directory, locate),
      ["/configured/cc", "/configured/c++"],
    )
    assert.equal(calls.length, 0, "已配置的编译器优先，不再查询 PATH")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("preflight 用定位器解析缓存编译器，realpath 比较含空格路径与符号链接", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-preflight-"))
  try {
    const o: Options = {
      ...defaults,
      mode: "CMake",
      compiler: "Custom",
      targetEnv: "native",
      cc: "cc",
      cxx: "c++",
      directory: "build",
      generator: "Unix Makefiles",
    }
    const p = {
      root,
      options: o,
      existing: true,
      managed: true,
      formatted: true,
      cmake: { targets: [] },
    } as unknown as Project
    const vars = cmakeVars(p, o)
    const build = join(root, o.directory)
    await fs.mkdir(build)
    const bin = join(root, "bin dir")
    await fs.mkdir(bin)
    const real = join(bin, "real cc")
    await fs.writeFile(real, "")
    let link = real
    try {
      const candidate = join(bin, "linked cc")
      await fs.symlink(real, candidate)
      link = candidate
    } catch (e: any) {
      // Windows without Developer Mode cannot create file symlinks. The
      // path-with-spaces case still runs there; Linux CI exercises the link.
      if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(e.code))
        throw e
    }
    const writeCache = async (compiler: string) => {
      await fs.writeFile(
        join(build, "CMakeCache.txt"),
        [
          `CMAKE_HOME_DIRECTORY:INTERNAL=${root}`,
          `CMAKE_GENERATOR:INTERNAL=${o.generator}`,
          ...Object.entries(vars).map(
            ([key, value]) =>
              `${key}:${key === "CMAKE_C_COMPILER" || key === "CMAKE_CXX_COMPILER" ? "FILEPATH" : "STRING"}=${
                key === "CMAKE_C_COMPILER" ? compiler : value
              }`,
          ),
          "",
        ].join("\n"),
      )
    }
    let calls = 0
    const locate = {
      async locate(name: string) {
        calls++
        return name === "cc" ? link : real
      },
    }
    await writeCache(link)
    await preflight(p, o, false, false, locate)
    assert.ok(calls >= 1)

    await writeCache(join(bin, "other cc"))
    await fs.writeFile(join(bin, "other cc"), "")
    await assert.rejects(
      preflight(p, o, false, false, locate),
      /编译.*已变更|CMAKE_C_COMPILER/u,
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
