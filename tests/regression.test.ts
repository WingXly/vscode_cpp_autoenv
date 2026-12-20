import { test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import {
  configureOnce,
  selectPreset,
  ConfigurationFailed,
  ConfigureResult,
} from "../src/presets"
import { planFor, previewCmakeModel } from "../src/generate"
import { defaults, Project } from "../src/model"
import { platformMatches, portRequirements } from "../src/platform"
import { combinedResults } from "../src/providers"
import { removeVcpkgDependency, setPackageTargets } from "../src/deps"
import { json } from "../src/io"
import { discover } from "../src/inspect"

const quiet = () => {}
const busy = { exitCode: -1, resultType: 2 }
for (const mode of [
  "race",
  "async",
  "message",
  "cancel",
  "fail",
  "timeout",
  "build",
  "forced",
]) {
  test("CMake 已有任务只监听一次且释放监听器 · " + mode, async () => {
    let calls = 0,
      disposed = 0,
      fire!: (r: ConfigureResult) => void
    const operation = configureOnce(
      {
        onConfigureResult(cb) {
          fire = cb
          return {
            dispose() {
              disposed++
            },
          }
        },
        async configure() {
          assert.fail("不能通过旧接口重试")
        },
        async configureWithResult() {
          calls++
          if (mode === "build") return { exitCode: -1, resultType: 3 }
          if (mode === "forced")
            return { exitCode: -1, resultType: 1, stderr: "already running" }
          fire(busy)
          if (mode === "race") fire({ exitCode: 0 })
          else if (mode !== "timeout")
            setImmediate(() =>
              fire(
                mode === "cancel"
                  ? { exitCode: -1, resultType: 1 }
                  : { exitCode: mode === "fail" ? 1 : 0 },
              ),
            )
          if (mode === "message") throw Error("配置已在进行中")
          return busy
        },
      },
      quiet,
      mode === "timeout" ? 10 : 2000,
    )
    if (["race", "async", "message"].includes(mode)) await operation
    else await assert.rejects(operation, ConfigurationFailed)
    assert.equal(calls, 1)
    assert.equal(disposed, 1)
  })
}
test("同名预设改动后重新选择并确认镜像已刷新", async () => {
  const project = {
    configurePreset: {
      name: "cpp-plus",
      environment: { X_VCPKG_ASSET_SOURCES: "old" },
    },
  }
  let calls = 0
  await selectPreset(
    "cpp-plus",
    "root",
    project,
    quiet,
    () => true,
    async () => {
      if (++calls === 2)
        project.configurePreset.environment.X_VCPKG_ASSET_SOURCES = "new"
    },
    { environment: { X_VCPKG_ASSET_SOURCES: "new" }, previousKeys: [] },
  )
  assert.equal(calls, 2)
})
const opts = {
  ...defaults,
  ports: ["fmt"],
  links: { fmt: "fmt fmt::fmt" },
  linkChoices: { fmt: [{ target: "app", scope: "PUBLIC" as const }] },
}
const project: Project = {
  root: "",
  source: ["one.cpp", "two.cpp"],
  entries: ["one.cpp", "two.cpp"],
  targets: [],
  existing: false,
  make: false,
  options: opts,
  versions: {},
  standards: {},
  folders: [],
  snap: false,
  env: "",
}
test("新入口不继承失效目标的链接，保留有效选择", () => {
  const model = previewCmakeModel(project, opts)
  assert.deepEqual(model.packages, [])
  const doc = previewCmakeModel(project, {
    ...opts,
    linkChoices: {
      fmt: [...opts.linkChoices.fmt, { target: "one", scope: "PRIVATE" }],
    },
  })
  assert.deepEqual(
    doc.targets.map((t) => t.links.length),
    [1, 0],
  )
})
test("更换包名但沿用导入目标，只清理已经不用的声明", () => {
  const first = previewCmakeModel({ ...project, entries: ["one.cpp"] }, opts)
  const renamed = setPackageTargets(
    first,
    "fmt fmt::fmt",
    "fmt_vendor fmt::fmt",
    opts.linkChoices.fmt,
  )
  assert.deepEqual(
    renamed.packages.map((x) => x.name),
    ["fmt_vendor"],
  )
  assert.deepEqual(renamed.targets[0].links, first.targets[0].links)
  first.targets[0].links.push({
    value: "fmt::fmt-header-only",
    scope: "PUBLIC",
  })
  assert.equal(
    setPackageTargets(
      first,
      "fmt fmt::fmt",
      "fmt_vendor fmt::fmt",
      opts.linkChoices.fmt,
    ).packages.length,
    2,
  )
})
test("手动删掉最后一个链接后卸载，保留复杂声明", () => {
  const doc = previewCmakeModel({ ...project, entries: ["one.cpp"] }, opts)
  doc.targets[0].links = []
  assert.deepEqual(
    removeVcpkgDependency(doc, "fmt fmt::fmt", true).packages,
    [],
  )
  doc.packages[0].args = ["CONFIG", "REQUIRED"]
  assert.equal(
    removeVcpkgDependency(doc, "fmt fmt::fmt", true).packages.length,
    1,
  )
})
test("自动搜索按项目、系统、其他来源排序", () => {
  const pkg = (name: string) => ({
    name,
    description: "",
    installed: true,
    version: "",
  })
  assert.deepEqual(
    combinedResults(
      [pkg("libressl"), pkg("myssl")],
      [pkg("openssl")],
      ["myssl"],
      "ssl",
    ).map((p) => p.name),
    ["myssl", "openssl", "libressl"],
  )
})
test("平台条件跟随目标 triplet，主机依赖独立校验", () => {
  assert.equal(
    platformMatches("linux and (not arm, x86)", "x64-linux", "x64-linux"),
    true,
  )
  const host = "x64-linux",
    cross = "arm64-linux"
  assert.equal(
    platformMatches("linux & (x64 | arm64) & !windows", cross, host),
    true,
  )
  assert.equal(platformMatches("linux & native", cross, host), false)
  assert.equal(platformMatches("linux & custom", cross, host), undefined)
  const p = {
    portRules: [
      { name: "fmt", platform: "linux" },
      { name: "tool", host: true },
      { name: "win", platform: "windows" },
    ],
  }
  assert.deepEqual(portRequirements(p, "fmt", cross, host).required, [cross])
  assert.deepEqual(portRequirements(p, "tool", cross, host).required, [host])
  assert.deepEqual(portRequirements(p, "win", cross, host).required, [])
})
test("自定义预设提前拦截，确认后保留手写文件和现有清单", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cpp-review-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dep = { name: "zlib", platform: "linux", features: ["test"] }
  await writeFile(
    join(root, "vcpkg.json"),
    JSON.stringify({ dependencies: [dep] }),
  )
  await writeFile(
    join(root, "CMakeLists.txt"),
    "project(example)\nadd_executable(app main.cpp)\n",
  )
  await writeFile(
    join(root, "CMakePresets.json"),
    JSON.stringify({ version: 3, configurePresets: [{ name: "custom" }] }),
  )
  const p = await discover(root)
  const options = { ...p.options, ports: ["zlib", "fmt"] }
  await assert.rejects(planFor(p, options), /生成受管 CMake Presets/)
  const plan = await planFor(p, { ...options, preset: true })
  assert.ok(!plan.changes.some((c) => c.file === "CMakeLists.txt"))
  const after = (file: string) =>
    json(plan.changes.find((c) => c.file === file)!.after)
  assert.deepEqual(after("vcpkg.json").dependencies, [dep, "fmt"])
  assert.equal(after("CMakePresets.json").configurePresets[0].name, "custom")
  assert.deepEqual(
    portRequirements(p, "zlib", "x64-linux", "x64-linux").required,
    ["x64-linux"],
  )
})
