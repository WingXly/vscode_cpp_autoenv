import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { discover } from "../src/inspect"
import { cmakeVars } from "../src/generate"
import { defaults, type Project } from "../src/model"

test("已有构建缓存与 cpp-plus Preset 的生成器优先于 UI 默认值", async () => {
  const generator = process.platform === "win32" ? "MinGW Makefiles" : "Unix Makefiles"
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-generator-"))
  try {
    await fs.writeFile(
      join(root, "CMakeLists.txt"),
      "cmake_minimum_required(VERSION 3.20)\nproject(app LANGUAGES CXX)\nadd_executable(app main.cpp)\n",
    )
    await fs.mkdir(join(root, "build-vcpkg"), { recursive: true })
    await fs.writeFile(
      join(root, "build-vcpkg", "CMakeCache.txt"),
      "CMAKE_HOME_DIRECTORY:INTERNAL=" + root + "\nCMAKE_GENERATOR:INTERNAL=" + generator + "\n",
    )
    const fromCache = await discover(root, {
      generator: "Ninja",
      directory: "build-vcpkg",
    })
    assert.equal(fromCache.options.generator, generator)

    await fs.writeFile(
      join(root, "CMakePresets.json"),
      JSON.stringify({
        version: 2,
        configurePresets: [
          { name: "cpp-plus", generator, binaryDir: "${sourceDir}/build-vcpkg" },
        ],
      }),
    )
    const fromPreset = await discover(root, {
      generator: "Ninja",
      directory: "build-vcpkg",
    })
    assert.equal(fromPreset.options.generator, generator)

    await fs.writeFile(
      join(root, "CMakePresets.json"),
      JSON.stringify({
        version: 2,
        configurePresets: [
          { name: "cpp-plus", generator: "Ninja", binaryDir: "${sourceDir}/build-vcpkg" },
        ],
      }),
    )
    const presetBehindCache = await discover(root, {
      generator: "Ninja",
      directory: "build-vcpkg",
    })
    assert.equal(presetBehindCache.options.generator, generator)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("依赖清单已全部安装时关闭 VCPKG_MANIFEST_INSTALL，新增依赖时重新开启", () => {
  const o = {
    ...defaults,
    mode: "CMake" as const,
    useVcpkg: true,
    ports: ["boost-system"],
    generator: "Ninja",
  }
  const p = {
    root: "/tmp/demo",
    options: o,
    existing: true,
    dependencies: {
      platforms: ["x64-linux"],
      exists: true,
      native: "x64-linux",
      installed: [{ name: "boost-system", triplet: "x64-linux", version: "1.92.0" }],
      installedByTarget: {
        "x64-linux": [{ name: "boost-system", triplet: "x64-linux", version: "1.92.0" }],
      },
    },
  } as unknown as Project
  assert.equal(cmakeVars(p, o).VCPKG_MANIFEST_INSTALL, "OFF")
  assert.equal(
    cmakeVars(p, { ...o, ports: ["boost-system", "fmt"] }).VCPKG_MANIFEST_INSTALL,
    "ON",
  )
})
