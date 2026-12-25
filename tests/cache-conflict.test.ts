import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { CacheConflictError, preflight } from "../src/engine"
import { defaults, type Project } from "../src/model"

test("缓存属于其他工程时先报冲突，确认覆盖后清理缓存并继续", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-cache-"))
  try {
    const build = join(root, "build")
    await fs.mkdir(join(build, "CMakeFiles"), { recursive: true })
    await fs.writeFile(
      join(build, "CMakeCache.txt"),
      [
        "CMAKE_HOME_DIRECTORY:INTERNAL=/other/project",
        "CMAKE_GENERATOR:INTERNAL=Ninja",
        "",
      ].join("\n"),
    )
    const o = {
      ...defaults,
      mode: "CMake" as const,
      preset: false,
      directory: "build",
      generator: "Ninja",
    }
    const p = {
      root,
      options: o,
      existing: true,
      cmakeGraph: {
        files: [{ path: "CMakeLists.txt", hasProject: true }],
        selected: { build: "CMakeLists.txt" },
      },
    } as unknown as Project
    await assert.rejects(
      preflight(p, o),
      (error: unknown) =>
        error instanceof CacheConflictError &&
        error.dir === build &&
        error.actualHome === "/other/project",
    )
    assert.ok(await fs.stat(join(build, "CMakeCache.txt")))
    assert.ok(await fs.stat(join(build, "CMakeFiles")))

    await preflight(p, o, false, true)
    await assert.rejects(fs.stat(join(build, "CMakeCache.txt")))
    await assert.rejects(fs.stat(join(build, "CMakeFiles")))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("覆盖缓存前才执行授权复核；复核失败时不删除任何缓存", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-cache-auth-"))
  try {
    const build = join(root, "build")
    await fs.mkdir(join(build, "CMakeFiles"), { recursive: true })
    const cacheFile = join(build, "CMakeCache.txt")
    await fs.writeFile(
      cacheFile,
      [
        "CMAKE_HOME_DIRECTORY:INTERNAL=/other/project",
        "CMAKE_GENERATOR:INTERNAL=Ninja",
        "",
      ].join("\n"),
    )
    const o = {
      ...defaults,
      mode: "CMake" as const,
      directory: "build",
      generator: "Ninja",
    }
    const p = {
      root,
      options: o,
      existing: true,
      cmakeGraph: {
        files: [{ path: "CMakeLists.txt", hasProject: true }],
        selected: { build: "CMakeLists.txt" },
      },
    } as unknown as Project
    let authorized = 0
    await assert.rejects(
      preflight(p, o, false, true, undefined, undefined, async () => {
        authorized++
        assert.ok(await fs.stat(cacheFile), "复核时缓存仍应存在")
        assert.ok(await fs.stat(join(build, "CMakeFiles")))
        throw Error("workspace revoked")
      }),
      /workspace revoked/,
    )
    assert.equal(authorized, 1)
    assert.ok(await fs.stat(cacheFile))
    assert.ok(await fs.stat(join(build, "CMakeFiles")))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
