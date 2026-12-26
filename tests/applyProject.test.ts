import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  applyProject,
  recoverApplyFailure,
  type ApplyProjectDeps,
} from "../src/application/applyProject"
import {
  applyConfig,
  CacheConflictError,
  syncBuildDirectory,
  type ApplyIntent,
  type EngineHooks,
} from "../src/engine"
import { ProjectStateRepository, type StateStore } from "../src/state/projectState"
import { parseCmakeText } from "../src/cmake"
import { defaults, type Options, type Project } from "../src/model"
import { ConfigurationFailed } from "../src/presets"

class FakeStore implements StateStore {
  data: Record<string, any> = {}
  writes: { key: string; value: any }[] = []
  get<T>(key: string): T | undefined {
    return key in this.data ? (JSON.parse(JSON.stringify(this.data[key])) as T) : undefined
  }
  update(key: string, value: unknown): Promise<void> {
    this.writes.push({ key, value })
    if (value === undefined) delete this.data[key]
    else this.data[key] = JSON.parse(JSON.stringify(value))
    return Promise.resolve()
  }
}

function project(options: Partial<Options> = {}): Project {
  return {
    root: "/work/sample",
    source: ["main.cpp"],
    entries: ["main.cpp"],
    existing: true,
    managed: false,
    formatted: false,
    options: { ...defaults, ...options },
    make: false,
    cmake: parseCmakeText("project(sample CXX)\nadd_executable(app main.cpp)"),
    versions: {},
    standards: {},
    folders: [],
    snap: false,
    env: "",
    targets: [],
  }
}

function fixture() {
  const store = new FakeStore()
  const state = new ProjectStateRepository(store, "/storage")
  const events: string[] = []
  let scanArgs: unknown[] = []
  let dialogResult = true
  let verifyFails = false
  let scanResult: Project | undefined
  const applyCalls: { overwrite?: boolean; scope?: string }[] = []
  let verifyCalls = 0
  let dialogCalls = 0
  const deps: ApplyProjectDeps = {
    checkEditors: (root, files) => events.push("check:" + (files?.length ?? "all")),
    workspaceRoots: () => ["/work/sample"],
    isTrusted: () => true,
    state,
    snapshot: () => "/storage/snap.json",
    dialog: async () => {
      dialogCalls++
      return dialogResult
    },
    log: () => {},
    host: { arch: "x64", defaultTriplet: "x64-linux", hostTriplet: "x64-linux" },
    hooks: {},
    applyConfig: (async (
      p: Project,
      o: Options,
      snapshot: string,
      log: unknown,
      intent: ApplyIntent,
      hooks: EngineHooks,
      host: unknown,
    ) => {
      applyCalls.push({ overwrite: !!intent.overwriteCache, scope: intent.scope })
      events.push("apply:" + intent.scope + (intent.overwriteCache ? ":overwrite" : ""))
      await hooks.beforeCommit?.(["CMakeLists.txt"])
      await hooks.onCommitted?.()
      return [{ file: "CMakeLists.txt", before: "old", after: "new" }]
    }) as unknown as ApplyProjectDeps["applyConfig"],
    verify: (async () => {
      verifyCalls++
      events.push("verify")
      if (verifyFails) throw Error("verify failed")
    }) as unknown as ApplyProjectDeps["verify"],
    scan: async (...args) => {
      scanArgs = args
      events.push("scan")
      return (
        scanResult ?? {
          ...project(),
          options: (state.options("/work/sample") ?? defaults) as Options,
        }
      )
    },
    notifyLanguageSwitch: () => events.push("notify"),
  }
  return {
    store,
    state,
    deps,
    events,
    applyCalls,
    verifyCalls: () => verifyCalls,
    scanArgs: () => scanArgs,
    dialogCalls: () => dialogCalls,
    setDialog: (value: boolean) => (dialogResult = value),
    setVerifyFails: (value: boolean) => (verifyFails = value),
    setScanResult: (value: Project) => (scanResult = value),
  }
}

test("仅 settings 的应用只提交设置并写状态，不配置、不验证、不重扫", async () => {
  const f = fixture()
  const p = project()
  const o = { ...p.options, tidy: false }
  await f.state.setOptions("/work/sample", p.options)
  const latest = await applyProject(p, o, "settings", { cmake: p.cmake }, f.deps)
  assert.deepEqual(f.events, ["apply:settings", "check:1"])
  assert.equal(f.applyCalls.length, 1)
  assert.equal(f.verifyCalls(), 0)
  assert.equal(f.scanArgs().length, 0)
  assert.equal(f.state.options("/work/sample")?.tidy, false)
  assert.equal(f.state.needsConfigure("/work/sample"), false)
  assert.equal(latest.options.tidy, false)
})

test("缓存冲突拒绝时保留缓存与状态；确认后只增加一次带覆盖标记的重试", async () => {
  const f = fixture()
  let calls = 0
  f.deps.applyConfig = (async (
    p: Project,
    o: Options,
    snap: string,
    log: unknown,
    intent: ApplyIntent,
    hooks: EngineHooks,
    host: unknown,
  ) => {
    calls++
    f.applyCalls.push({ overwrite: !!intent.overwriteCache, scope: intent.scope })
    if (calls <= 2)
      throw new CacheConflictError(
        "/work/sample/build",
        "/other",
        "Ninja",
        "/work/sample",
        "Unix Makefiles",
      )
    await hooks.onCommitted?.()
    return [{ file: "CMakeLists.txt", before: "old", after: "new" }]
  }) as unknown as ApplyProjectDeps["applyConfig"]
  const p = project()
  const o = { ...p.options, cpp: "23" }
  await f.state.setOptions("/work/sample", p.options)
  f.store.writes.length = 0

  f.setDialog(false)
  await assert.rejects(
    applyProject(p, o, "configure", {}, f.deps),
    /已保留原缓存/,
  )
  assert.equal(calls, 1)
  assert.equal(f.dialogCalls(), 1)
  assert.equal(f.state.options("/work/sample")?.cpp, p.options.cpp)
  assert.equal(f.state.failedWrite("/work/sample"), false)
  assert.ok(!f.store.writes.some((w) => w.key.endsWith(".before")))
  assert.ok(!f.store.writes.some((w) => w.value === o))

  f.setDialog(true)
  const latest = await applyProject(p, o, "configure", {}, f.deps)
  assert.equal(calls, 3, "拒绝时 1 次、确认后 2 次，无其他自动重试")
  assert.deepEqual(f.applyCalls.map((c) => c.overwrite), [false, false, true])
  assert.equal(f.state.options("/work/sample")?.cpp, "23")
  assert.equal(f.state.needsConfigure("/work/sample"), false)
  assert.equal(f.state.failedWrite("/work/sample"), false)
  assert.equal(latest.options.cpp, "23")
})

test("full 应用在 verify 失败后保留已写 options、清 verified、保留 failedWrite 且不写 builtEntry", async () => {
  const f = fixture()
  f.setVerifyFails(true)
  const p = project()
  const o = { ...p.options, cpp: "23" }
  await f.state.setOptions("/work/sample", p.options)
  await f.state.markVerified("/work/sample", "old-rev")
  f.store.writes.length = 0
  await assert.rejects(applyProject(p, o, "full", {}, f.deps), /verify failed/)
  assert.equal(f.verifyCalls(), 1)
  assert.equal(f.state.options("/work/sample")?.cpp, "23")
  assert.equal(f.state.verified("/work/sample"), undefined)
  assert.equal(f.state.failedWrite("/work/sample"), true)
  assert.equal(f.state.builtEntry("/work/sample"), undefined)
  assert.equal(f.state.needsConfigure("/work/sample"), false)
  assert.deepEqual(
    f.events.filter((e) => e === "apply:full" || e === "verify" || e === "scan"),
    ["apply:full", "scan", "verify"],
  )
  assert.equal(f.scanArgs()[1], false)
})

test("失败恢复仅对 ConfigurationFailed 写回 options，并按阶段决定 afterFailure 重扫", async () => {
  const { state } = fixture()
  const p = project()
  const o = { ...p.options, cpp: "23" }
  await state.setOptions("/work/sample", p.options)
  const calls: unknown[][] = []
  const scan = async (...args: unknown[]) => {
    calls.push(args)
    return p
  }
  await recoverApplyFailure("/work/sample", o, "full", Error("plain"), {
    state,
    scan: scan as never,
  })
  assert.equal(state.options("/work/sample")?.cpp, p.options.cpp)
  assert.deepEqual(calls, [["/work/sample", false]])

  calls.length = 0
  await recoverApplyFailure(
    "/work/sample",
    o,
    "configure",
    new ConfigurationFailed(Error("cancelled")),
    { state, scan: scan as never },
  )
  assert.equal(state.options("/work/sample")?.cpp, "23")
  assert.deepEqual(calls, [["/work/sample", true]])

  calls.length = 0
  await recoverApplyFailure("/work/sample", o, "dependencies", Error("dep"), {
    state,
    scan: scan as never,
  })
  assert.deepEqual(calls, [["/work/sample", true]])
})

test("缓存覆盖确认后工作区被移除或撤销信任：拒绝覆盖且不进入删除缓存的执行", async () => {
  for (const revoke of ["workspace", "trust"] as const) {
    const f = fixture()
    let calls = 0
    let deleted = false
    f.deps.applyConfig = (async (
      p: Project,
      o: Options,
      snap: string,
      log: unknown,
      intent: ApplyIntent,
      hooks: EngineHooks,
    ) => {
      calls++
      if (!intent.overwriteCache)
        throw new CacheConflictError(
          "/work/sample/build",
          "/other",
          "Ninja",
          "/work/sample",
          "Unix Makefiles",
        )
      await hooks.authorizeCacheOverwrite?.()
      deleted = true
      await hooks.onCommitted?.()
      return []
    }) as unknown as ApplyProjectDeps["applyConfig"]
    f.deps.dialog = async () => {
      if (revoke === "workspace") f.deps.workspaceRoots = () => []
      else f.deps.isTrusted = () => false
      return true
    }
    const p = project()
    await f.state.setOptions("/work/sample", p.options)
    await assert.rejects(
      applyProject(p, { ...p.options, cpp: "23" }, "configure", {}, f.deps),
      /工作区或信任状态已变化，已取消覆盖缓存/,
      revoke,
    )
    assert.equal(calls, 1, revoke + " 不应再次进入 applyConfig")
    assert.equal(deleted, false, revoke + " 不应删除缓存")
    assert.equal(f.state.options("/work/sample")?.cpp, p.options.cpp)
  }
})

test("提交文件前工作区被移除或撤销信任：拒绝写入且不记录 before/failedWrite", async () => {
  const f = fixture()
  let trusted = true
  f.deps.isTrusted = () => trusted
  f.deps.applyConfig = (async (
    p: Project,
    o: Options,
    snap: string,
    log: unknown,
    intent: ApplyIntent,
    hooks: EngineHooks,
  ) => {
    trusted = false
    await hooks.beforeCommit?.(["CMakeLists.txt"])
    await hooks.onCommitted?.()
    return [{ file: "CMakeLists.txt", before: "old", after: "new" }]
  }) as unknown as ApplyProjectDeps["applyConfig"]
  const p = project()
  await f.state.setOptions("/work/sample", p.options)
  f.store.writes.length = 0
  await assert.rejects(
    applyProject(p, { ...p.options, cpp: "23" }, "configure", {}, f.deps),
    /工作区或信任状态已变化，已取消操作/,
  )
  assert.ok(!f.store.writes.some((w) => w.key.endsWith(".before")))
  assert.ok(!f.store.writes.some((w) => w.key.endsWith(".failedWrite")))
  assert.equal(f.state.options("/work/sample")?.cpp, p.options.cpp)
})

test("依赖提交前撤销文件授权：拒绝 CMakeLists 写入并保留原状态", async () => {
  const f = fixture()
  const p = project()
  p.dependencyFiles = [
    { file: "CMakeLists.txt", targets: ["app"] },
  ] as unknown as Project["dependencyFiles"]
  await f.state.setOptions("/work/sample", p.options)
  await f.state.setOwnedFiles("/work/sample", ["CMakeLists.txt"])
  f.deps.applyConfig = (async (
    p: Project,
    o: Options,
    snap: string,
    log: unknown,
    intent: ApplyIntent,
    hooks: EngineHooks,
  ) => {
    await f.state.setOwnedFiles("/work/sample", [])
    await hooks.beforeCommit?.(["CMakeLists.txt"])
    await hooks.onCommitted?.()
    return [{ file: "CMakeLists.txt", before: "old", after: "new" }]
  }) as unknown as ApplyProjectDeps["applyConfig"]
  await assert.rejects(
    applyProject(p, { ...p.options, cpp: "23" }, "configure", {}, f.deps),
    /编辑权限已变化/,
  )
  assert.equal(f.state.ownedFiles("/work/sample").length, 0)
  assert.equal(f.state.failedWrite("/work/sample"), false)
  assert.equal(f.state.options("/work/sample")?.cpp, p.options.cpp)
})

test("真实 applyProject→applyConfig→preflight：确认后复核失败时不删除缓存", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-apply-auth-"))
  try {
    const build = join(root, "build")
    await fs.mkdir(join(build, "CMakeFiles"), { recursive: true })
    const cache = join(build, "CMakeCache.txt")
    await fs.writeFile(
      cache,
      [
        "CMAKE_HOME_DIRECTORY:INTERNAL=/other/project",
        "CMAKE_GENERATOR:INTERNAL=Ninja",
        "",
      ].join("\n"),
    )
    const p = {
      ...project(),
      root,
      existing: false,
      managed: false,
      formatted: false,
      source: [],
      entries: [],
      cmake: undefined,
      options: { ...defaults, directory: "build", generator: "Ninja" },
    } as unknown as Project
    const o: Options = { ...p.options, cpp: "23" }
    const store = new FakeStore()
    const state = new ProjectStateRepository(store, "/storage")
    await state.setOptions(root, p.options)
    let trustCalls = 0
    const deps: ApplyProjectDeps = {
      checkEditors: () => {},
      workspaceRoots: () => [root],
      // 覆盖确认后的首次复核仍受信任；真正删除前由 preflight 回调再次复核时撤销。
      isTrusted: () => {
        trustCalls++
        return trustCalls === 1
      },
      state,
      snapshot: () => join(root, "snapshot.json"),
      dialog: async () => true,
      log: () => {},
      host: { arch: "x64", defaultTriplet: "x64-linux", hostTriplet: "x64-linux" },
      hooks: {},
      applyConfig,
      verify: (async () => {}) as unknown as ApplyProjectDeps["verify"],
      scan: async () => p,
      notifyLanguageSwitch: () => {},
    }
    await assert.rejects(
      applyProject(p, o, "configure", {}, deps),
      /工作区或信任状态已变化，已取消覆盖缓存/,
    )
    assert.equal(trustCalls, 2, "确认后复核一次、删除缓存前再次复核")
    assert.ok(await fs.stat(cache), "授权复核失败时原 CMakeCache 必须保留")
    assert.ok(await fs.stat(join(build, "CMakeFiles")))
    await assert.rejects(fs.stat(join(root, "CMakeLists.txt")))
    assert.equal(state.options(root)?.cpp, p.options.cpp)
    assert.equal(state.failedWrite(root), false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("批量配置允许父工作区内的非 CMake 子项目，CMake 仍须独立打开", async t => {
  const parent = await fs.mkdtemp(join(tmpdir(), "cpp-batch-"))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  for (const mode of ["Make", "Direct", "Active", "CMake"] as const) {
    const root = join(parent, mode)
    await fs.mkdir(root)
    await fs.writeFile(join(root, "main.cpp"), "int main() {}\n")
    if (mode === "Make") {
      await fs.writeFile(join(root, "Makefile"), "all:\n")
      await fs.writeFile(join(root, "compile_commands.json"), "[]")
    }
    const p = { ...project({ mode }), root, make: mode === "Make", existing: false }
    const deps: ApplyProjectDeps = {
      ...fixture().deps,
      batchParent: parent,
      workspaceRoots: () => [parent],
      applyConfig,
      snapshot: () => join(parent, mode + ".json"),
      scan: async () => p,
    }
    const apply = () => applyProject(p, p.options, "configure", {}, deps)
    const settings = join(root, ".vscode/settings.json")
    if (mode === "CMake") {
      await assert.rejects(apply(), /独立的工作区/)
      await assert.rejects(fs.stat(settings), { code: "ENOENT" })
    } else {
      await apply()
      assert.ok((await fs.stat(settings)).isFile())
    }
  }
})

test("批量配置提交前拒绝已移除的父工作区、越界目录和替换后的链接", async t => {
  const base = await fs.mkdtemp(join(tmpdir(), "cpp-batch-guard-"))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const parent = join(base, "workspace")
  const root = join(parent, "app")
  const outside = join(base, "workspace-other", "app")
  await fs.mkdir(root, { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  const f = fixture()
  const p = { ...project({ mode: "Direct" }), root }
  f.deps.batchParent = parent
  f.deps.workspaceRoots = () => []
  const apply = () => applyProject(p, p.options, "configure", {}, f.deps)
  await assert.rejects(apply(), /工作区或信任状态/)
  f.deps.workspaceRoots = () => [parent]
  p.root = outside
  await assert.rejects(apply(), /子项目已不属于/)
  p.root = root
  await fs.rename(root, join(parent, "original"))
  await fs.symlink(outside, root, process.platform === "win32" ? "junction" : "dir")
  await assert.rejects(apply(), /子项目已不属于/)
  assert.equal(f.store.writes.length, 0)
})

test("配置后同步构建目录的二次提交同样在写入前复核授权", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "cpp-plus-sync-auth-"))
  try {
    await fs.mkdir(join(root, ".vscode"))
    const settings = join(root, ".vscode/settings.json")
    const original = '{"clangd.arguments":["--log=verbose"]}\n'
    await fs.writeFile(settings, original)
    const o: Options = { ...defaults, mode: "CMake", directory: "build" }
    let checked = 0
    await assert.rejects(
      syncBuildDirectory(
        root,
        o,
        join(root, "snapshot.json"),
        () => {},
        [],
        join(root, "build"),
        async (files) => {
          checked++
          assert.deepEqual(files, [".vscode/settings.json"])
          throw Error("workspace revoked after configure")
        },
      ),
      /workspace revoked after configure/,
    )
    assert.equal(checked, 1)
    assert.equal(await fs.readFile(settings, "utf8"), original)
    await assert.rejects(fs.stat(join(root, "snapshot.json")))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
