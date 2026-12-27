/**
 * Shared message protocol between the extension host (`extension.ts`) and the
 * Webview (`web.tsx`, `projectTree.tsx`).
 *
 * Only type imports are allowed here: this module is bundled into both the Node
 * host and the browser Webview, so it must stay free of Node/VS Code imports.
 * The small runtime helpers at the bottom only check the `type` tag (or, for
 * `linkEdit`, the existing `error` test); payload validation stays in the
 * existing host handlers so runtime behaviour is unchanged.
 */
import type { CmakeModel, CmakeScopedValue } from "./cmake"
import type { CmakeGraph, EntryRole } from "./cmakeGraph"
import type { LocalEdit } from "./cmakeLocalEdit"
import type { PackageCatalog } from "./catalog"
import type { Inventory } from "./installer"
import type { Navigation, Route } from "./navigation"
import type { Options, Package, Project, VcpkgCheck } from "./model"
import type { FileEntry } from "./tree"
import type { ModeId } from "./build/modes"

// ---------------------------------------------------------------------------
// Webview → host
// ---------------------------------------------------------------------------

/** Fields `send()` in `web.tsx` appends to every request emitted through it. */
export type RequestEnvelope = {
  options: Options
  keepDraft: boolean
  omitted: string[]
  cmake?: CmakeModel
}

/**
 * Build mode selected in the Webview. The host still calls `isModeId()` before
 * persisting it, as it did before the protocol was typed.
 */
export type SelectModeRequest = { type: "selectMode"; root: string; mode: ModeId }

/**
 * Data accepted by `send(type, data)` in `web.tsx`. The envelope fields
 * (`options`, `keepDraft`, `omitted`, `cmake`) are added by `send()` itself and
 * are deliberately not part of this caller-facing table.
 */
export type SendData = {
  scan: { root?: string }
  preview: Record<string, never>
  validate: { options?: Options; cmake?: CmakeModel }
  apply: { options: Options }
  diff: { file: string }
  discard: Record<string, never>
  editLinks: {
    file?: string
    target: string
    links: CmakeScopedValue[]
    raw?: boolean
    install?: boolean
  }
  localEdit: { root: string; file: string; edit: LocalEdit }
  openScript: { file: string }
  runTests: Record<string, never>
  search: { backend: string; query: string; installed: boolean }
  openEnvironment: Record<string, never>
  apt: { action: string; name: string; link: boolean }
  tool: { name: string }
  probe: Record<string, never>
  checkVcpkg: Record<string, never>
  reload: Record<string, never>
  selectEntry: { root: string; role: EntryRole; file: string | null }
}

export type SendType = keyof SendData

/**
 * Argument tuple accepted by `send()` in `web.tsx`. Types whose payload has no
 * required key may omit the payload; the rest must pass it.
 */
export type SendArg = {
  [K in SendType]: {} extends SendData[K]
    ? [type: K, data?: SendData[K]]
    : [type: K, data: SendData[K]]
}[SendType]

/**
 * Requests emitted by `send()` carry the full envelope. `scan`, `validate` and
 * `selectEntry` also have host-internal callers (`dispatch({ type: "scan" })`,
 * `action({ type: "validate", ... })`, the entry picker), so their envelope
 * fields stay optional exactly where the host already defaults them.
 */
export type ScanRequest = {
  type: "scan"
  root?: string
  options?: Options
  keepDraft?: boolean
  omitted?: string[]
  cmake?: CmakeModel
}
export type PreviewRequest = { type: "preview" } & RequestEnvelope
export type ValidateRequest = {
  type: "validate"
  root?: string
  options: Options
  keepDraft?: boolean
  omitted?: string[]
  cmake?: CmakeModel
}
export type ApplyRequest = { type: "apply" } & RequestEnvelope
export type DiffRequest = { type: "diff"; file: string } & RequestEnvelope
export type DiscardRequest = { type: "discard" } & RequestEnvelope
export type EditLinksRequest = {
  type: "editLinks"
  file?: string
  target: string
  links: CmakeScopedValue[]
  raw?: boolean
  install?: boolean
  /** The Webview only offers link editing while a CMake model is loaded. */
  cmake: CmakeModel
} & RequestEnvelope
export type LocalEditRequest = {
  type: "localEdit"
  root: string
  file: string
  edit: LocalEdit
} & RequestEnvelope
export type OpenScriptRequest = { type: "openScript"; file: string } & RequestEnvelope
export type RunTestsRequest = { type: "runTests" } & RequestEnvelope
export type SearchRequest = {
  type: "search"
  backend: string
  query: string
  installed: boolean
} & RequestEnvelope
export type OpenEnvironmentRequest = { type: "openEnvironment" } & RequestEnvelope
/**
 * "安装并链接" is only offered when a CMake model is loaded, so `link: true`
 * carries `cmake`; plain system package installation does not need one.
 */
export type AptRequest =
  | ({ type: "apt"; action: string; name: string; link?: false } & RequestEnvelope)
  | ({
      type: "apt"
      action: string
      name: string
      link: true
      cmake: CmakeModel
    } & RequestEnvelope)
export type ToolRequest = { type: "tool"; name: string } & RequestEnvelope
export type ProbeRequest = { type: "probe" } & RequestEnvelope
export type CheckVcpkgRequest = { type: "checkVcpkg" } & RequestEnvelope
/** Both `send("reload")` and the Extensions tab's direct `postMessage` use it. */
export type ReloadRequest = {
  type: "reload"
  options?: Options
  keepDraft?: boolean
  omitted?: string[]
  cmake?: CmakeModel
}
export type SelectEntryRequest = {
  type: "selectEntry"
  root: string
  role: EntryRole
  file?: string | null
  options?: Options
  keepDraft?: boolean
  omitted?: string[]
  cmake?: CmakeModel
}

/** Requests that `web.tsx`'s `send()` helper can emit. */
export type SendRequest =
  | ScanRequest
  | PreviewRequest
  | ValidateRequest
  | ApplyRequest
  | DiffRequest
  | DiscardRequest
  | EditLinksRequest
  | LocalEditRequest
  | OpenScriptRequest
  | RunTestsRequest
  | SearchRequest
  | OpenEnvironmentRequest
  | AptRequest
  | ToolRequest
  | ProbeRequest
  | CheckVcpkgRequest
  | ReloadRequest
  | SelectEntryRequest

/** Requests posted directly through `acquireVsCodeApi().postMessage`. */
export type DirectRequest =
  | { type: "ready" }
  | { type: "install"; id: string }
  | { type: "inventory" }
  | ReloadRequest
  | { type: "details"; id: string }
  | { type: "dashboard" }
  | { type: "notice"; message: string }
  | { type: "packageCatalog"; root: string; vcpkg: string; request: number }
  | { type: "navigation"; nav: Navigation; route: Route }
  | { type: "model"; root: string; options: Options }
  | SelectModeRequest
  | { type: "copySnippet"; text: string }
  | { type: "authorizeFile"; root: string; file: string; authorized: boolean }

/** File-tree requests posted by `useWorkspaceTree` / `treePost`. */
export type TreeFilesRequest = {
  type: "treeFiles"
  root: string
  path: string
  request: number
}
export type TreeOpenRequest = { type: "treeOpen"; root: string; path: string }
export type TreeRequest = TreeFilesRequest | TreeOpenRequest

/** Every message the Webview is allowed to post to the host. */
export type WebviewToHost = SendRequest | DirectRequest | TreeRequest

/** Requests the host dispatches: everything except the `ready` handshake. */
export type WebviewRequest = Exclude<WebviewToHost, { type: "ready" }>

/**
 * Commands triggered from VS Code commands / the sidebar / the entry picker,
 * never by the Webview. They enter through `dispatch()` directly.
 */
export type InternalCommand = { type: "verify" } | { type: "undo" } | { type: "batch" }
export type InternalCommandType = InternalCommand["type"]

/**
 * Everything `dispatch()` / `action()` may receive. A direct request that
 * fails its handler's runtime check (e.g. `details` for an unknown id,
 * `copySnippet` without text) still falls through to the busy/action path
 * exactly as before, so `action()` accepts the full union.
 */
export type HostDispatchMessage = WebviewRequest | InternalCommand

// ---------------------------------------------------------------------------
// Host → Webview
// ---------------------------------------------------------------------------

export type PreviewFile = { file: string; created: boolean; after?: string }

/** `linkEdit` carries either the edited draft or the edit error. */
export type LinkEditData =
  | {
      root: string
      target: string
      model: CmakeModel
      options: Options
      error?: undefined
    }
  | { root: string; target: string; error: string }

export type TreeFilesData = {
  root: string
  request: number
  entries?: FileEntry[]
  error?: string
}

export type NavigateData = { route: Route; add: boolean }
export type VcpkgCheckData = { workspace: string; check: VcpkgCheck }
export type ProbeData = {
  root: string
  compilerTriplets?: Record<string, string>
  versions: Record<string, string>
  standards: Record<string, string[]>
}
export type PackageCatalogData = {
  root: string
  request: number
  catalog: PackageCatalog
}
export type ModelData = { root: string; model: CmakeModel }
export type GraphStateData = { root: string; graph: CmakeGraph }
export type LinkInstalledData = { root: string; target: string }
export type AptLinkedData = {
  root: string
  target: string
  module: string
  pkg: Package
}

/** Payload of every event the host sends to the Webview, keyed by `type`. */
export type HostEventMap = {
  motion: {
    mode: "auto" | "full" | "light" | "off"
    speed: "fast" | "normal" | "slow"
  }
  feedback: "copied" | "applied" | "discarded"
  project: Project
  rescanned: Project
  localResult: Project
  failed: Project
  preview: PreviewFile[]
  navigate: NavigateData
  inventory: Inventory
  linkEdit: LinkEditData
  linkInstalled: LinkInstalledData
  aptLinked: AptLinkedData
  refreshCatalog: string
  results: Package[]
  vcpkgCheck: VcpkgCheckData
  probe: ProbeData
  treeFiles: TreeFilesData
  packageCatalog: PackageCatalogData
  model: ModelData
  busy: boolean
  error: string
  graphState: GraphStateData
  entryChanged: Project
  extensions: undefined
  tools: undefined
  dashboard: undefined
}

export type HostEventType = keyof HostEventMap

/** Discriminated union of host → Webview events, as seen in `MessageEvent`. */
export type HostEvent = {
  [K in HostEventType]: { type: K; data: HostEventMap[K] }
}[HostEventType]

/** Argument tuple for the host-side `send(type, data)` helper. */
export type HostEventArg = {
  [K in HostEventType]: undefined extends HostEventMap[K]
    ? [type: K, data?: HostEventMap[K]]
    : [type: K, data: HostEventMap[K]]
}[HostEventType]

// ---------------------------------------------------------------------------
// Runtime helpers (type-tag only; no payload validation)
// ---------------------------------------------------------------------------

const WEBVIEW_TYPES: ReadonlySet<string> = new Set<WebviewToHost["type"]>([
  // send()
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
  // direct postMessage
  "ready",
  "install",
  "inventory",
  "details",
  "dashboard",
  "notice",
  "packageCatalog",
  "navigation",
  "model",
  "selectMode",
  "copySnippet",
  "authorizeFile",
  // tree
  "treeFiles",
  "treeOpen",
])

/**
 * Boundary guard for `web.onDidReceiveMessage`. It only verifies that the
 * message is an object with a known Webview `type`; field-level checks remain in
 * the dispatch/action handlers. Unknown types were never emitted by the
 * Webview and are ignored instead of entering `dispatch()`.
 */
export function isWebviewMessage(value: unknown): value is WebviewToHost {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string" &&
    WEBVIEW_TYPES.has(value.type)
  )
}

/**
 * Mirrors the Webview's existing `if (!data.error)` success test so the
 * `linkEdit` union narrows without changing runtime behaviour. The host always
 * pairs a missing `error` with `model` and `options`.
 */
export function isLinkEditSuccess(
  data: HostEventMap["linkEdit"],
): data is Extract<HostEventMap["linkEdit"], { model: CmakeModel }> {
  return !data.error
}

/**
 * Narrows the generic `post` prop forwarded through `CmakeGraphView` (still
 * typed `(message: object) => void`) to the file-tree requests it posts.
 */
export function isTreeRequest(message: object): message is TreeRequest {
  return (
    "type" in message &&
    (message.type === "treeFiles" || message.type === "treeOpen")
  )
}

/** Maps a sidebar/command target to its internal command message. */
export function internalCommand(type: InternalCommandType): InternalCommand {
  switch (type) {
    case "verify":
      return { type }
    case "undo":
      return { type }
    case "batch":
      return { type }
  }
}
