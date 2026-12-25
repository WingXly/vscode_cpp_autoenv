import { test } from "node:test"
import assert from "node:assert/strict"
import {
  applyProject,
  recoverApplyFailure,
  type ApplyProjectDeps,
} from "../src/application/applyProject"
import { CacheConflictError, type ApplyIntent, type EngineHooks } from "../src/engine"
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
      hooks.beforeCommit?.(["CMakeLists.txt"])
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
    hooks.beforeCommit?.(["CMakeLists.txt"])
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
    hooks.beforeCommit?.(["CMakeLists.txt"])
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
