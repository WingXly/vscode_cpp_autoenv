import { test } from "node:test"
import assert from "node:assert/strict"
import {
  internalCommand,
  isLinkEditSuccess,
  isTreeRequest,
  isWebviewMessage,
  type AptRequest,
  type EditLinksRequest,
  type HostDispatchMessage,
  type HostEventArg,
  type HostEventMap,
  type HostEventType,
  type InternalCommand,
  type LinkEditData,
  type RequestEnvelope,
  type SendArg,
  type SendData,
  type SendRequest,
  type SendType,
  type TreeRequest,
  type WebviewRequest,
  type WebviewToHost,
} from "../src/messages"
import type { CmakeGraph } from "../src/cmakeGraph"
import type { CmakeModel, CmakeScopedValue } from "../src/cmake"
import type { PackageCatalog } from "../src/catalog"
import type { Inventory } from "../src/installer"
import type { Navigation, Route } from "../src/navigation"
import type { ModeId } from "../src/build/modes"
import type { Options, Package, Project, VcpkgCheck } from "../src/model"

// ---------------------------------------------------------------------------
// Compile-time contract checks (validated by `npx tsc --noEmit`, erased at run
// time). They keep the wire union, the Webview send() payloads and the host
// send() event table in lockstep without importing extension/web bundles.
// ---------------------------------------------------------------------------

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <
  T,
>() => T extends B ? 1 : 2
  ? true
  : false
type Extends<A, B> = [A] extends [B] ? true : false
type Assert<T extends true> = T
type NoAny<T> = 0 extends 1 & T ? false : true

// Every type the Webview can post. The compile-time assertion pins this list to
// the union, and the runtime test drives `isWebviewMessage` with the same list,
// so the guard's accepted set cannot drift from the protocol unnoticed.
const webviewTypes = [
  "apply",
  "apt",
  "authorizeFile",
  "checkVcpkg",
  "copySnippet",
  "dashboard",
  "details",
  "diff",
  "discard",
  "editLinks",
  "install",
  "inventory",
  "localEdit",
  "model",
  "navigation",
  "notice",
  "openEnvironment",
  "openScript",
  "packageCatalog",
  "preview",
  "probe",
  "ready",
  "reload",
  "runTests",
  "scan",
  "search",
  "selectEntry",
  "selectMode",
  "tool",
  "treeFiles",
  "treeOpen",
  "validate",
] as const
type _AllWebviewTypes = Assert<
  Equal<(typeof webviewTypes)[number], WebviewToHost["type"]>
>

// Every event the host can send, matching HostEventMap.
const hostEventTypes = [
  "motion",
  "feedback",
  "project",
  "rescanned",
  "localResult",
  "failed",
  "preview",
  "navigate",
  "inventory",
  "linkEdit",
  "linkInstalled",
  "aptLinked",
  "refreshCatalog",
  "results",
  "vcpkgCheck",
  "probe",
  "treeFiles",
  "packageCatalog",
  "model",
  "busy",
  "error",
  "graphState",
  "entryChanged",
  "extensions",
  "tools",
  "dashboard",
] as const
type _AllHostEventTypes = Assert<
  Equal<(typeof hostEventTypes)[number], HostEventType>
>

// `send()` in web.tsx is the only producer of these request types.
const sendTypes = [
  "scan",
  "preview",
  "validate",
  "apply",
  "diff",
  "discard",
  "editLinks",
  "localEdit",
  "openScript",
  "runTests",
  "search",
  "openEnvironment",
  "apt",
  "tool",
  "probe",
  "checkVcpkg",
  "reload",
  "selectEntry",
] as const
type _AllSendTypes = Assert<Equal<(typeof sendTypes)[number], SendType>>
type _SendUnion = Assert<Equal<SendRequest["type"], SendType>>
type _TreeUnion = Assert<Equal<TreeRequest["type"], "treeFiles" | "treeOpen">>
type _ReadyIsHandshake = Assert<
  Equal<Extract<WebviewRequest, { type: "ready" }>, never>
>

// Internal commands never come from the Webview and are not accepted by the
// receive guard; they only enter `dispatch()` directly.
type _AllInternal = Assert<
  Equal<InternalCommand["type"], "verify" | "undo" | "batch">
>
type _InternalDispatch = Assert<
  Extends<WebviewRequest | InternalCommand, HostDispatchMessage>
>
type _ReadyNotDispatch = Assert<
  Equal<Extract<HostDispatchMessage, { type: "ready" }>, never>
>

// Payloads reuse the existing domain types instead of `any`.
type _NoAnyWebview = Assert<NoAny<WebviewToHost[keyof WebviewToHost]>>
type _NoAnySend = Assert<NoAny<SendData[keyof SendData]>>
type _NoAnyEvents = Assert<NoAny<HostEventMap[keyof HostEventMap]>>
type _ProjectEvents = [
  Assert<Equal<HostEventMap["project"], Project>>,
  Assert<Equal<HostEventMap["rescanned"], Project>>,
  Assert<Equal<HostEventMap["localResult"], Project>>,
  Assert<Equal<HostEventMap["failed"], Project>>,
  Assert<Equal<HostEventMap["entryChanged"], Project>>,
]
type _EventPayloads = [
  Assert<Equal<HostEventMap["navigate"], { route: Route; add: boolean }>>,
  Assert<Equal<HostEventMap["inventory"], Inventory>>,
  Assert<Equal<HostEventMap["results"], Package[]>>,
  Assert<Equal<HostEventMap["refreshCatalog"], string>>,
  Assert<Equal<HostEventMap["vcpkgCheck"], { workspace: string; check: VcpkgCheck }>>,
  Assert<
    Equal<
      HostEventMap["packageCatalog"],
      { root: string; request: number; catalog: PackageCatalog }
    >
  >,
  Assert<Equal<HostEventMap["model"], { root: string; model: CmakeModel }>>,
  Assert<Equal<HostEventMap["graphState"], { root: string; graph: CmakeGraph }>>,
  Assert<Equal<HostEventMap["busy"], boolean>>,
  Assert<Equal<HostEventMap["error"], string>>,
  Assert<Equal<HostEventMap["extensions"], undefined>>,
  Assert<Equal<HostEventMap["tools"], undefined>>,
  Assert<Equal<HostEventMap["dashboard"], undefined>>,
]
type _RequestPayloads = [
  Assert<Equal<Extract<SendRequest, { type: "apply" }>["options"], Options>>,
  Assert<
    Equal<Extract<WebviewToHost, { type: "model" }>["options"], Options>
  >,
  Assert<Equal<Extract<WebviewToHost, { type: "model" }>["root"], string>>,
  Assert<
    Equal<Extract<WebviewToHost, { type: "selectMode" }>["mode"], ModeId>
  >,
  Assert<
    Equal<Extract<WebviewToHost, { type: "authorizeFile" }>["authorized"], boolean>
  >,
  Assert<
    Equal<Extract<WebviewToHost, { type: "treeFiles" }>["request"], number>
  >,
  Assert<
    Equal<Extract<WebviewToHost, { type: "navigation" }>["nav"], Navigation>
  >,
  Assert<Equal<Extract<WebviewToHost, { type: "navigation" }>["route"], Route>>,
  Assert<
    Equal<Extract<WebviewToHost, { type: "localEdit" }>["edit"], import("../src/cmakeLocalEdit").LocalEdit>
  >,
  Assert<
    Equal<Extract<WebviewToHost, { type: "packageCatalog" }>["request"], number>
  >,
  Assert<
    Equal<Extract<WebviewToHost, { type: "packageCatalog" }>["vcpkg"], string>
  >,
]

// The envelope added by web.tsx's send(): every plain send type lines up with
// its wire variant, and the two draft-dependent types carry their extra rules.
type WireFromSend<K extends SendType> = K extends SendType
  ? { type: K } & RequestEnvelope & SendData[K]
  : never
type _PlainSendWires = Assert<
  Extends<
    WireFromSend<
      Exclude<SendType, "scan" | "validate" | "selectEntry" | "editLinks" | "apt">
    >,
    Extract<
      SendRequest,
      {
        type: Exclude<
          SendType,
          "scan" | "validate" | "selectEntry" | "editLinks" | "apt"
        >
      }
    >
  >
>
type _ValidateWire = Assert<Extends<WireFromSend<"validate">, SendRequest>>
type _ScanWire = Assert<Extends<WireFromSend<"scan">, SendRequest>>
type _SelectEntryWire = Assert<
  Extends<WireFromSend<"selectEntry">, SendRequest>
>
// `editLinks` and "安装并链接" are only reachable with a loaded CMake draft.
type _EditLinksWire = Assert<
  Extends<
    WireFromSend<"editLinks"> & { cmake: CmakeModel },
    EditLinksRequest
  >
>
type _EditLinksCmake = Assert<Equal<EditLinksRequest["cmake"], CmakeModel>>
type _EditLinksLinks = Assert<
  Equal<EditLinksRequest["links"], CmakeScopedValue[]>
>
type _AptLinkedCmake = Assert<
  Equal<Extract<AptRequest, { link: true }>["cmake"], CmakeModel>
>
type _AptPlainCmake = Assert<
  Equal<Extract<AptRequest, { link?: false }>["cmake"], CmakeModel | undefined>
>
type _AptWire = Assert<Extends<AptRequest, Extract<WebviewToHost, { type: "apt" }>>>

// `linkEdit` narrows on the same missing-error test the Webview used before.
type _LinkSuccess = Assert<
  Equal<
    Extract<LinkEditData, { model: CmakeModel }>["options"],
    Options
  >
>

// Host-side send(): every event call the extension makes must type-check, and
// wrong/unknown payloads must not.
function _hostSendChecks() {
  const send = (..._args: HostEventArg) => {}
  send("project", {} as Project)
  send("rescanned", {} as Project)
  send("localResult", {} as Project)
  send("failed", {} as Project)
  send("entryChanged", {} as Project)
  send("preview", [])
  send("navigate", { route: { tab: "project" }, add: false })
  send("inventory", {})
  send("linkEdit", {
    root: "/r",
    target: "app",
    model: {} as CmakeModel,
    options: {} as Options,
  })
  send("linkEdit", { root: "/r", target: "app", error: "boom" })
  send("linkInstalled", { root: "/r", target: "app" })
  send("aptLinked", {
    root: "/r",
    target: "app",
    module: "fmt",
    pkg: {} as Package,
  })
  send("refreshCatalog", "/r")
  send("results", [])
  send("vcpkgCheck", { workspace: "/r", check: {} as VcpkgCheck })
  send("probe", { root: "/r", versions: {}, standards: {} })
  send("treeFiles", { root: "/r", request: 1, entries: [] })
  send("treeFiles", { root: "/r", request: 1, error: "no" })
  send("packageCatalog", {
    root: "/r",
    request: 1,
    catalog: {} as PackageCatalog,
  })
  send("model", { root: "/r", model: {} as CmakeModel })
  send("busy", true)
  send("error", "boom")
  send("graphState", { root: "/r", graph: {} as CmakeGraph })
  send("extensions")
  send("tools")
  send("dashboard")
  // @ts-expect-error unknown event type
  send("unknown")
  // @ts-expect-error payload is required
  send("project")
  // @ts-expect-error project payload is not a preview list
  send("project", [] as unknown as HostEventMap["preview"])
  // @ts-expect-error wrong scalar payload
  send("busy", "yes")
  // @ts-expect-error internal command is not a host -> webview event
  send("verify")
}
void _hostSendChecks

// Webview send(): each call the UI makes must type-check, and missing or
// mistyped payloads must not.
function _webviewSendChecks() {
  const send = (..._args: SendArg) => {}
  send("scan")
  send("scan", { root: "/r" })
  send("preview")
  send("validate")
  send("validate", { options: {} as Options, cmake: {} as CmakeModel })
  send("apply", { options: {} as Options })
  send("diff", { file: "CMakeLists.txt" })
  send("discard")
  send("editLinks", { target: "app", links: [], install: true })
  send("editLinks", {
    file: "CMakeLists.txt",
    target: "app",
    links: [],
    raw: true,
    install: false,
  })
  send("localEdit", {
    root: "/r",
    file: "CMakeLists.txt",
    edit: { op: "addSource", target: "app", value: "main.cpp" },
  })
  send("openScript", { file: "CMakeLists.txt" })
  send("runTests")
  send("search", { backend: "自动", query: "fmt", installed: false })
  send("openEnvironment")
  send("apt", { action: "install", name: "libfmt-dev", link: false })
  send("tool", { name: "vcpkg" })
  send("probe")
  send("checkVcpkg")
  send("reload")
  send("selectEntry", { root: "/r", role: "build", file: null })
  send("selectEntry", { root: "/r", role: "test", file: "tests/CMakeLists.txt" })
  // @ts-expect-error unknown send type
  send("unknown")
  // @ts-expect-error diff payload is required
  send("diff")
  // @ts-expect-error diff file must be a string
  send("diff", { file: 1 })
  // @ts-expect-error selectEntry role is build | test
  send("selectEntry", { root: "/r", role: "both", file: null })
  // @ts-expect-error apply options are required
  send("apply")
}
void _webviewSendChecks

function _dispatchChecks() {
  const dispatch = (message: HostDispatchMessage) => message
  dispatch({ type: "verify" })
  dispatch({ type: "undo" })
  dispatch({ type: "batch" })
  dispatch({ type: "scan" })
  dispatch({ type: "selectEntry", root: "/r", role: "build", file: null })
  dispatch({
    type: "validate",
    root: "/r",
    options: {} as Options,
    cmake: {} as CmakeModel,
  })
  // @ts-expect-error the ready handshake is handled before dispatch()
  dispatch({ type: "ready" })
  // @ts-expect-error unknown command
  dispatch({ type: "nope" })
}
void _dispatchChecks

// ---------------------------------------------------------------------------
// Runtime checks for the tag-only helpers. They must agree with the lists that
// the compile-time assertions above pin to the union types.
// ---------------------------------------------------------------------------

test("isWebviewMessage 接受协议内全部 Webview 类型，拒绝内部命令与非法值", () => {
  assert.equal(webviewTypes.length, 32)
  for (const type of webviewTypes)
    assert.equal(isWebviewMessage({ type }), true, type)
  for (const type of ["verify", "undo", "batch", "nope", "toString", "__proto__"])
    assert.equal(isWebviewMessage({ type }), false, type)
  assert.equal(isWebviewMessage(null), false)
  assert.equal(isWebviewMessage(undefined), false)
  assert.equal(isWebviewMessage("ready"), false)
  assert.equal(isWebviewMessage([]), false)
  assert.equal(isWebviewMessage({}), false)
  assert.equal(isWebviewMessage({ type: 1 }), false)
})

test("Webview 类型被 send/direct/tree 三组完整划分且互不重叠", () => {
  const tree = ["treeFiles", "treeOpen"] as const
  const directOnly = webviewTypes.filter(
    (type) =>
      !sendTypes.includes(type as never) && !tree.includes(type as never),
  )
  assert.deepEqual(
    [...sendTypes, ...tree, ...directOnly].sort(),
    [...webviewTypes].sort(),
  )
  assert.equal(new Set(webviewTypes).size, webviewTypes.length)
  // `reload` is the one type used both through send() and directly.
  assert.deepEqual(directOnly.sort(), [
    "authorizeFile",
    "copySnippet",
    "dashboard",
    "details",
    "install",
    "inventory",
    "model",
    "navigation",
    "notice",
    "packageCatalog",
    "ready",
    "selectMode",
  ])
})

test("isTreeRequest 只放行 treeFiles/treeOpen 两种文件树请求", () => {
  assert.equal(
    isTreeRequest({ type: "treeFiles", root: "/r", path: ".", request: 1 }),
    true,
  )
  assert.equal(
    isTreeRequest({ type: "treeOpen", root: "/r", path: "src" }),
    true,
  )
  for (const type of ["project", "navigation", "scan", "treeFile", ""])
    assert.equal(isTreeRequest({ type }), false, type)
  assert.equal(isTreeRequest({}), false)
})

test("internalCommand 生成 verify/undo/batch 内部命令", () => {
  for (const type of ["verify", "undo", "batch"] as const)
    assert.deepEqual(internalCommand(type), { type })
  assert.deepEqual(
    ["verify", "undo", "batch"].map((type) =>
      internalCommand(type as InternalCommand["type"]),
    ),
    [{ type: "verify" }, { type: "undo" }, { type: "batch" }],
  )
})

test("isLinkEditSuccess 沿用 !data.error 的判定", () => {
  const options = {} as Options
  const model = {} as CmakeModel
  const success: LinkEditData = { root: "/r", target: "app", model, options }
  const failure: LinkEditData = { root: "/r", target: "app", error: "boom" }
  assert.equal(isLinkEditSuccess(success), true)
  assert.equal(isLinkEditSuccess(failure), false)
})
