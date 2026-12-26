import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkAdditions } from "../src/dependencyCheck"
import { parseCmakeText } from "../src/cmake"
import { Plan } from "../src/io"
import { defaults, envFolder, type Options, type Project } from "../src/model"
import type { ProcessRunner } from "../src/host/process"

test("新增依赖的独立验证继承注入的宿主信息和进程执行器", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-dep-host-"))
  try {
    const p = {
      root,
      source: ["main.cpp"],
      entries: ["main.cpp"],
      existing: true,
      managed: true,
      options: { ...defaults, mode: "CMake", useVcpkg: true, vcpkg: join(root, "vcpkg") },
      cmake: parseCmakeText("project(sample CXX)\nadd_executable(app main.cpp)"),
      versions: {},
      standards: {},
      folders: [],
      snap: false,
      env: "",
      targets: [],
    } as unknown as Project
    const o: Options = { ...p.options, ports: ["fmt"] }
    const doc = parseCmakeText("project(sample CXX)\nadd_executable(app main.cpp)")
    const plan = new Plan(root)
    plan.changes.push({
      file: "vcpkg.json",
      before: null,
      after:
        JSON.stringify({ name: "sample", dependencies: ["fmt"] }) + "\n",
    })
    // 模拟 ARM64 宿主，与当前进程架构（默认 x64）明显不同。
    const host = {
      arch: "arm64",
      defaultTriplet: "arm64-linux",
      hostTriplet: "x64-linux",
    }
    const calls: { cwd: string; file: string; args: string[] }[] = []
    const process: ProcessRunner = async (cwd, file, args) => {
      calls.push({ cwd, file, args })
      const installedArg = args.find((arg) =>
        arg.startsWith("-DVCPKG_INSTALLED_DIR="),
      )
      if (installedArg) {
        const dir = installedArg.slice("-DVCPKG_INSTALLED_DIR=".length)
        await fs.mkdir(join(dir, "vcpkg"), { recursive: true })
        await fs.writeFile(
          join(dir, "vcpkg/status"),
          [
            "Package: fmt",
            "Architecture: arm64-linux",
            "Version: 1.0.0",
            "Status: install ok installed",
            "",
            "",
          ].join("\n"),
        )
      }
      return ""
    }
    // Revoke access while the temporary build is running. Neither creating
    // a live environment nor moving the previous one aside is allowed.
    const live = join(root, envFolder, host.defaultTriplet)
    const previous = join(live, "keep.txt")
    for (const existing of [false, true]) {
      if (existing) {
        await fs.mkdir(live, { recursive: true })
        await fs.writeFile(previous, "original")
      }
      let saved = false
      await assert.rejects(
        checkAdditions(p, o, doc, plan, () => {}, async () => {
          saved = true
        }, host, process, async () => {
          if (!calls.length) return
          if (existing) assert.equal(await fs.readFile(previous, "utf8"), "original")
          else await assert.rejects(fs.stat(join(root, envFolder)), { code: "ENOENT" })
          throw Error("workspace revoked")
        }),
        /workspace revoked/,
      )
      assert.equal(saved, false)
      assert.equal(calls.length, 2)
      await assert.rejects(fs.stat(join(live, "vcpkg/status")), { code: "ENOENT" })
      if (existing) assert.equal(await fs.readFile(previous, "utf8"), "original")
      calls.length = 0
    }
    await checkAdditions(p, o, doc, plan, () => {}, async () => {}, host, process)

    assert.equal(calls.length, 2, "独立验证只应执行 configure 与 build")
    const configure = calls[0]
    assert.equal(configure.file, "cmake")
    assert.ok(configure.args.includes("-DVCPKG_TARGET_TRIPLET=arm64-linux"))
    const installedArg = configure.args.find((arg) =>
      arg.startsWith("-DVCPKG_INSTALLED_DIR="),
    )
    assert.ok(installedArg)
    assert.match(
      installedArg,
      new RegExp(envFolder.replace(".", "\\.") + "[\\\\/]arm64-linux$"),
      "依赖验证应使用注入宿主的 arm64-linux 环境目录，而不是 x64-linux",
    )
    assert.ok(!configure.args.some((arg) => arg.includes("x64-linux")))
    assert.deepEqual(calls[1].args.slice(0, 5), [
      "--build",
      "build",
      "--target",
      "check_dependency",
      "--config",
    ])
    const installed = await fs.readFile(
      join(root, envFolder, "arm64-linux", "vcpkg/status"),
      "utf8",
    )
    assert.match(installed, /Package: fmt/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
