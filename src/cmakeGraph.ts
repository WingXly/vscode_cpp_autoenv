import * as fs from "node:fs/promises"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { dirname, join, posix, relative as rel, resolve, sep } from "node:path"
import {
  initCmakeSyntax,
  parseCmakeSyntax,
  type CmakeSyntax,
  type SyntaxArg,
  type SyntaxBlock,
  type SyntaxCommand,
  type SyntaxNode,
} from "./cmakeSyntax"
import type { Options } from "./model"

export type EntrySelection = { build?: string; test?: string }
export type EntryRole = "build" | "test"
export type NodeRole = "entry" | "on" | "off" | "unknown"
export type LocalTarget = {
  name: string
  type: string
  condition?: string
  line: number
}
export type LocalLink = {
  target: string
  libs: string[]
  condition?: string
  line: number
}
export type SubdirCall = {
  from: string
  to?: string
  raw: string
  condition?: string
  line: number
}
export type CmakeFileInfo = {
  path: string
  revision: string
  hasProject: boolean
  targets: LocalTarget[]
  links: LocalLink[]
  subdirs: SubdirCall[]
  packages: { name: string; condition?: string }[]
  conditions: string[]
  diagnostics: string[]
}
export type CmakeGraphNode = {
  path: string
  build?: NodeRole
  test?: NodeRole
}
export type CmakeGraphEdge = {
  from: string
  to: string
  role: EntryRole
  condition?: string
  status: NodeRole
  line: number
}
export type CmakeGraph = {
  files: CmakeFileInfo[]
  nodes: CmakeGraphNode[]
  edges: CmakeGraphEdge[]
  selected: EntrySelection
  ownedFiles: string[]
  diagnostics: string[]
}

const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".venv_cxx",
  "node_modules",
  "vcpkg_installed",
  "dist",
  "out",
  "CMakeFiles",
  ".cache",
  "cmake-build-debug",
  "cmake-build-release",
])

function slash(s: string) {
  return s.replace(/\\/g, "/")
}
function inside(root: string, full: string) {
  const r = rel(root, full)
  return r && !r.startsWith("..") && !/^[A-Za-z]:/.test(r) && !r.startsWith("/")
    ? slash(r)
    : undefined
}
function conditionText(args: SyntaxArg[]) {
  if (!args.length) return ""
  return "if(" + args.map((a) => a.raw).join(" ") + ")"
}
function commandArgs(cmd: SyntaxCommand) {
  return cmd.args.map((a) => a.value)
}
function firstArg(cmd: SyntaxCommand) {
  return cmd.args[0]?.value ?? ""
}
function typeOfLibrary(args: string[]) {
  for (const value of args.slice(1)) {
    const upper = value.toUpperCase()
    if (
      ["STATIC", "SHARED", "MODULE", "OBJECT", "INTERFACE", "UNKNOWN"].includes(
        upper,
      )
    )
      return upper
  }
  return "STATIC"
}

/** Resolve an add_subdirectory/include argument without evaluating variables. */
export function resolveCmakeCall(
  from: string,
  raw: string,
): { path?: string; dynamic?: boolean; outside?: boolean } {
  if (!raw || /\$\{|\$<|\[|;/.test(raw)) return { dynamic: true }
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw))
    return { outside: true }
  let target = posix
    .normalize(posix.join(posix.dirname(from), slash(raw)))
    .replace(/\/+$/, "")
  if (target === ".." || target.startsWith("../")) return { outside: true }
  if (target === ".") target = ""
  return { path: target ? target + "/CMakeLists.txt" : "CMakeLists.txt" }
}

/** Resolve a directory argument after substituting variables known in this context. */
function resolveSubdirArg(
  from: string,
  raw: string,
  vars: Map<string, string | undefined>,
) {
  let value = raw
  for (let i = 0; i < 8 && /\$\{([A-Za-z0-9_]+)\}/.test(value); i++) {
    value = value.replace(/\$\{([A-Za-z0-9_]+)\}/g, (whole, name: string) =>
      vars.has(name) && vars.get(name) !== undefined ? vars.get(name)! : whole,
    )
  }
  if (/\$\{|\$<|\[|;/.test(value)) return { dynamic: true } as const
  return resolveCmakeCall(from, value)
}

function collectInfo(path: string, syntax: CmakeSyntax): CmakeFileInfo {
  const info: CmakeFileInfo = {
    path,
    revision: "",
    hasProject: false,
    targets: [],
    links: [],
    subdirs: [],
    packages: [],
    conditions: [],
    diagnostics: syntax.diagnostics.map((d) => d.message),
  }
  function walk(nodes: SyntaxNode[], condition?: string) {
    for (const node of nodes) {
      if (node.kind === "if") {
        const labels: string[] = []
        for (const branch of node.branches) {
          const label = branch.condition
            ? conditionText(branch.condition)
            : "else"
          labels.push(label)
          const child = condition ? condition + " && " + label : label
          walk(branch.nodes, child)
        }
        info.conditions.push(labels.join(" / "))
        continue
      }
      if (
        node.kind === "foreach" ||
        node.kind === "while" ||
        node.kind === "function" ||
        node.kind === "macro"
      ) {
        if (node.kind === "foreach" || node.kind === "while")
          info.conditions.push(node.kind + "(" + node.args.map((a) => a.raw).join(" ") + ")")
        // Function and macro bodies are definitions, not executed commands.
        if (node.kind === "foreach" || node.kind === "while")
          for (const branch of node.branches) walk(branch.nodes, condition)
        continue
      }
      if (node.kind !== "command") continue
      const args = commandArgs(node)
      const name = node.name
      if (name === "project") info.hasProject = true
      if (name === "add_executable" || name === "add_library") {
        const target = firstArg(node)
        if (target && target.toUpperCase() !== "ALIAS") {
          const afterAlias = args[0]?.toUpperCase() === "ALIAS"
          if (!afterAlias)
            info.targets.push({
              name: target,
              type:
                name === "add_executable"
                  ? /WIN32|MACOSX_BUNDLE/i.test(args.slice(1).join(" "))
                    ? "EXECUTABLE"
                    : "EXECUTABLE"
                  : typeOfLibrary(args),
              condition,
              line: node.line,
            })
        } else if (args[0]?.toUpperCase() === "ALIAS" && args[1]) {
          info.targets.push({
            name: args[1],
            type: "ALIAS",
            condition,
            line: node.line,
          })
        }
      } else if (name === "target_link_libraries") {
        const target = firstArg(node)
        const scopes = new Set(["PRIVATE", "PUBLIC", "INTERFACE"])
        const libs = args.slice(1).filter((a) => !scopes.has(a.toUpperCase()))
        if (target) info.links.push({ target, libs, condition, line: node.line })
      } else if (name === "add_subdirectory") {
        const raw = firstArg(node)
        const resolved = resolveCmakeCall(path, raw)
        info.subdirs.push({
          from: path,
          to: resolved.path,
          raw,
          condition,
          line: node.line,
        })
      } else if (name === "find_package") {
        if (firstArg(node)) info.packages.push({ name: firstArg(node), condition })
      }
    }
  }
  walk(syntax.nodes)
  return info
}

type Tri = true | false | "unknown"
function and(a: Tri, b: Tri): Tri {
  if (a === false || b === false) return false
  return a === true && b === true ? true : "unknown"
}
function or(a: Tri, b: Tri): Tri {
  if (a === true || b === true) return true
  return a === false && b === false ? false : "unknown"
}
function not(a: Tri): Tri {
  return a === "unknown" ? "unknown" : !a
}
function cmakeFalse(value: string) {
  const v = value.trim().toLowerCase()
  return (
    v === "" ||
    ["0", "off", "no", "false", "n", "ignore", "notfound"].includes(v) ||
    v.endsWith("-notfound")
  )
}
function truthValue(value: string): Tri {
  if (/^-?\d+(?:\.\d+)?$/.test(value.trim()))
    return Number(value) !== 0 ? true : false
  return cmakeFalse(value) ? false : true
}

/**
 * Small, deliberately incomplete CMake condition evaluator. Unsupported
 * expressions stay unknown; they never become proof that a branch is off.
 */
export function evaluateCondition(
  args: SyntaxArg[],
  vars: Map<string, string | undefined>,
  targets = new Set<string>(),
): Tri {
  const tokens: { value: string; quoted: boolean }[] = []
  for (const a of args) {
    tokens.push({ value: a.value, quoted: a.quoted })
  }
  const constants = new Set([
    "1",
    "ON",
    "YES",
    "TRUE",
    "Y",
    "0",
    "OFF",
    "NO",
    "FALSE",
    "N",
    "IGNORE",
    "NOTFOUND",
  ])
  const expand = (value: string): string | undefined => {
    let out = value
    for (let i = 0; i < 8 && /\$\{[A-Za-z0-9_]+\}/.test(out); i++)
      out = out.replace(/\$\{([A-Za-z0-9_]+)\}/g, (whole, name: string) =>
        vars.has(name) && vars.get(name) !== undefined ? vars.get(name)! : whole,
      )
    return /\$\{|\$</.test(out) ? undefined : out
  }
  const resolve = (t: { value: string; quoted: boolean }): string | undefined => {
    if (!t.quoted) {
      const upper = t.value.toUpperCase()
      if (constants.has(upper) || upper.endsWith("-NOTFOUND")) return upper
    }
    const variableRef = !t.quoted && /\$\{/.test(t.value)
    const expanded = expand(t.value)
    if (expanded === undefined) return undefined
    if (t.quoted || variableRef) return expanded
    if (vars.has(expanded)) return vars.get(expanded) ?? ""
    // A complete top-level context treats an unset unquoted variable as
    // false (empty). Unsupported dynamic expressions above remain unknown.
    return ""
  }
  let at = 0
  const peek = (v?: string) => {
    if (!tokens[at]) return false
    return v === undefined || tokens[at].value.toUpperCase() === v
  }
  const take = () => tokens[at++]
  function primary(): Tri {
    if (peek("(")) {
      take()
      const v = expression()
      if (peek(")")) take()
      return v
    }
    if (peek("NOT")) {
      take()
      return not(primary())
    }
    if (peek("DEFINED")) {
      take()
      const t = take()
      if (!t) return "unknown"
      return vars.has(t.value) && vars.get(t.value) !== undefined
        ? true
        : false
    }
    if (peek("TARGET")) {
      take()
      const t = take()
      return t ? targets.has(t.value) : "unknown"
    }
    if (
      ["EXISTS", "IS_DIRECTORY", "IS_SYMLINK", "IS_ABSOLUTE", "COMMAND", "POLICY", "TEST"].includes(
        tokens[at]?.value.toUpperCase() ?? "",
      )
    ) {
      take()
      take()
      return "unknown"
    }
    const left = take()
    if (!left) return "unknown"
    const op = tokens[at]?.value.toUpperCase()
    if (op && ["STREQUAL", "STRLESS", "STRGREATER", "STRLESS_EQUAL", "STRGREATER_EQUAL", "EQUAL", "LESS", "GREATER", "LESS_EQUAL", "GREATER_EQUAL"].includes(op)) {
      take()
      const right = take()
      if (!right) return "unknown"
      const l = resolve(left) ?? left.value
      const r = resolve(right) ?? right.value
      if (op === "STREQUAL") return l === r
      if (op.startsWith("STR")) {
        return op === "STRLESS"
          ? l < r
          : op === "STRGREATER"
            ? l > r
            : op === "STRLESS_EQUAL"
              ? l <= r
              : l >= r
      }
      const a = Number(l)
      const b = Number(r)
      if (!Number.isFinite(a) || !Number.isFinite(b)) return "unknown"
      return op === "EQUAL"
        ? a === b
        : op === "LESS"
          ? a < b
          : op === "GREATER"
            ? a > b
            : op === "LESS_EQUAL"
              ? a <= b
              : a >= b
    }
    if (op && ["MATCHES", "EXISTS", "IS_DIRECTORY", "IS_ABSOLUTE", "VERSION_LESS", "VERSION_GREATER", "VERSION_EQUAL", "VERSION_LESS_EQUAL", "VERSION_GREATER_EQUAL", "IN_LIST", "COMMAND", "POLICY", "TEST"].includes(op)) {
      at++
      take()
      return "unknown"
    }
    const value = resolve(left)
    if (value === undefined) return "unknown"
    return truthValue(value)
  }
  function unary(): Tri {
    return primary()
  }
  function conjunction(): Tri {
    let v = unary()
    while (peek("AND")) {
      take()
      v = and(v, unary())
    }
    return v
  }
  function expression(): Tri {
    let v = conjunction()
    while (peek("OR")) {
      take()
      v = or(v, conjunction())
    }
    return v
  }
  if (!tokens.length) return "unknown"
  const result = expression()
  return at < tokens.length ? "unknown" : result
}

type Context = { vars: Map<string, string | undefined>; targets: Set<string> }
function cloneContext(c: Context): Context {
  return { vars: new Map(c.vars), targets: new Set(c.targets) }
}
function applySet(node: SyntaxCommand, ctx: Context) {
  const a = commandArgs(node)
  if (node.name === "set" && a[0]) {
    const cacheAt = a.findIndex((x) => x === "CACHE")
    const vals = a.slice(1, cacheAt >= 0 ? cacheAt : undefined).filter((x) => x !== "PARENT_SCOPE")
    if (vals.length) ctx.vars.set(a[0], vals.join(";"))
    else ctx.vars.delete(a[0])
  } else if (node.name === "unset" && a[0]) ctx.vars.delete(a[0])
  else if (node.name === "option" && a[0])
    ctx.vars.set(a[0], a[2] ?? "OFF")
  else if (node.name === "list" && a[0]?.toUpperCase() === "APPEND" && a[1]) {
    const old = ctx.vars.get(a[1]) ?? ""
    ctx.vars.set(a[1], [old, ...a.slice(2)].filter(Boolean).join(";"))
  }
}
function statusWith(parent: NodeRole, cond: Tri): NodeRole {
  if (parent === "entry") parent = "on"
  if (parent === "off" || cond === false) return "off"
  if (parent === "on" && cond === true) return "on"
  return "unknown"
}
function worseRole(a: NodeRole | undefined, b: NodeRole): NodeRole {
  const rank: Record<NodeRole, number> = { entry: 0, on: 1, unknown: 2, off: 3 }
  return a === undefined || rank[b] < rank[a] ? b : a
}

type WalkState = {
  files: Map<string, CmakeFileInfo & { raw?: string; syntax?: CmakeSyntax }>
  nodes: Map<string, CmakeGraphNode>
  edges: Map<string, CmakeGraphEdge>
  role: EntryRole
  diagnostics: string[]
}
function analyzeFile(
  path: string,
  ctx: Context,
  status: NodeRole,
  state: WalkState,
  activeFiles: Set<string>,
) {
  const file = state.files.get(path)
  if (!file) return
  // Guard against directory cycles. The same file may be visited by another
  // entry context, so only suppress a cycle on the current active path.
  if (activeFiles.has(path)) {
    state.diagnostics.push("目录调用存在循环：" + path)
    return
  }
  activeFiles.add(path)
  const node = state.nodes.get(path) ?? { path }
  node[state.role] = worseRole(node[state.role], status)
  state.nodes.set(path, node)
  const syntax: CmakeSyntax =
    file.syntax ?? { text: file.raw ?? "", nodes: [], diagnostics: [], hasError: true }
  const walkNodes = (nodes: SyntaxNode[], ctx: Context, st: NodeRole, condition?: string) => {
    for (const item of nodes) {
      if (item.kind === "if") {
        let alreadyTrue = false
        let priorUnknown = false
        for (const branch of item.branches) {
          const cond = branch.condition
            ? evaluateCondition(branch.condition, ctx.vars, ctx.targets)
            : true
          const branchStatus = alreadyTrue
            ? "off"
            : priorUnknown
              ? "unknown"
              : statusWith(st, cond)
          const child = cloneContext(ctx)
          walkNodes(branch.nodes, child, branchStatus, conditionText(branch.condition ?? []))
          // Branches after a proven-true branch are still traversed as "off"
          // so disabled directory calls remain visible in the graph.
          if (!alreadyTrue && !priorUnknown && cond === true) {
            alreadyTrue = true
            ctx.vars = child.vars
            ctx.targets = child.targets
          } else if (!alreadyTrue && !priorUnknown && cond === "unknown") {
            priorUnknown = true
          }
        }
        continue
      }
      if (item.kind === "foreach" || item.kind === "while") {
        for (const branch of item.branches)
          walkNodes(branch.nodes, cloneContext(ctx), "unknown", condition)
        continue
      }
      if (item.kind === "function" || item.kind === "macro") continue
      if (item.kind !== "command") continue
      if (item.name === "set" || item.name === "unset" || item.name === "option" || item.name === "list") {
        applySet(item, ctx)
        continue
      }
      if (item.name === "add_executable" || item.name === "add_library") {
        const target = firstArg(item)
        if (target && target.toUpperCase() !== "ALIAS") ctx.targets.add(target)
        continue
      }
      if (item.name === "add_subdirectory") {
        const raw = firstArg(item)
        const call = file.subdirs.find((s) => s.line === item.line && s.raw === raw)
        const resolved = call?.to ? { path: call.to } : resolveSubdirArg(path, raw, ctx.vars)
        const target = "path" in resolved ? resolved.path : undefined
        if (!target) {
          if (call)
            state.diagnostics.push(
              (raw.includes("${") ? "动态目录路径待解析：" : "目录引用越出工作区：") +
                call.raw +
                " (" + path + ":" + item.line + ")",
            )
          continue
        }
        if (!state.files.has(target)) {
          state.diagnostics.push("未找到目录入口：" + target)
          continue
        }
        const key = [path, target, state.role, item.line].join("|")
        const old = state.edges.get(key)
        const edgeStatus = branchStatusForEdge(st, call?.condition)
        if (old) {
          if (edgeStatus === "on" || (edgeStatus === "unknown" && old.status === "off"))
            old.status = edgeStatus
        } else
          state.edges.set(key, {
            from: path,
            to: target,
            role: state.role,
            condition: call?.condition,
            status: edgeStatus,
            line: item.line,
          })
        analyzeFile(target, cloneContext(ctx), edgeStatus, state, activeFiles)
      }
    }
  }
  walkNodes(syntax.nodes, ctx, status)
  activeFiles.delete(path)
}
function branchStatusForEdge(parent: NodeRole, _condition?: string): NodeRole {
  return parent === "entry" ? "on" : parent
}

function defaultVars(o?: Options): Map<string, string | undefined> {
  const m = new Map<string, string | undefined>()
  m.set("CMAKE_BUILD_TYPE", o?.build ?? "Debug")
  if (o?.targetTriple) m.set("CMAKE_SYSTEM_PROCESSOR", o.targetTriple.split("-")[0])
  if (o?.targetEnv && o.targetEnv !== "native") {
    m.set("CMAKE_SYSTEM_NAME", "Linux")
    m.set("CMAKE_CROSSCOMPILING", "TRUE")
  } else {
    m.set("CMAKE_CROSSCOMPILING", "FALSE")
  }
  if (o?.compiler) m.set("CMAKE_CXX_COMPILER_ID", o.compiler === "Clang" ? "Clang" : "GNU")
  return m
}

export async function findCmakeLists(root: string, options?: Options) {
  const result: string[] = []
  const visited = new Set<string>()
  const skip = new Set(SKIP_DIRS)
  const configured = slash(options?.directory ?? "build")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
  async function walk(relDir: string) {
    if (result.length >= 1000) return
    let real: string
    try {
      real = await fs.realpath(join(root, relDir))
    } catch {
      return
    }
    if (visited.has(real)) return
    visited.add(real)
    let items
    try {
      items = await fs.readdir(join(root, relDir), { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.isSymbolicLink()) continue
      const child = relDir ? posix.join(relDir, item.name) : item.name
      if (item.isDirectory()) {
        if (skip.has(item.name) || item.name.startsWith(".") || /^cmake-build-/.test(item.name))
          continue
        // Only exclude the configured build directory itself, not an entire
        // top-level directory such as examples/ when the build dir is nested.
        if (child === configured || existsSync(join(root, child, "CMakeCache.txt")))
          continue
        await walk(child)
      } else if (item.isFile() && item.name === "CMakeLists.txt") {
        result.push(child)
      }
    }
  }
  await walk("")
  return result.sort()
}

export async function scanCmakeGraph(
  root: string,
  options?: Options,
  selection: EntrySelection = {},
  preferred?: string,
  owned: string[] = [],
): Promise<CmakeGraph> {
  await initCmakeSyntax()
  const paths = await findCmakeLists(root, options)
  const entries = new Map<
    string,
    CmakeFileInfo & { raw?: string; syntax?: CmakeSyntax }
  >()
  const diagnostics: string[] = []
  for (const path of paths) {
    let text = ""
    try {
      text = await fs.readFile(join(root, ...path.split("/")), "utf8")
    } catch {
      diagnostics.push("无法读取 " + path)
      continue
    }
    const syntax = parseCmakeSyntax(text)
    if (syntax.hasError)
      diagnostics.push(
        path + "：" + (syntax.diagnostics[0]?.message ?? "语法解析不完整"),
      )
    entries.set(path, {
      ...collectInfo(path, syntax),
      revision: createHash("sha256").update(text).digest("hex"),
      raw: text,
      syntax,
    })
  }
  const hasBuild = Object.prototype.hasOwnProperty.call(selection, "build")
  const hasTest = Object.prototype.hasOwnProperty.call(selection, "test")
  const selected: EntrySelection = {}
  if (selection.build && entries.has(selection.build)) selected.build = selection.build
  else if (selection.build) diagnostics.push("生成入口已失效，请重新选择：" + selection.build)
  if (selection.test && entries.has(selection.test)) selected.test = selection.test
  else if (selection.test) diagnostics.push("测试入口已失效，请重新选择：" + selection.test)

  // Prefer an explicit, still-valid cache/preset source. Otherwise preselect
  // only when there is one clear standalone candidate; never fall back to the
  // workspace root when the evidence is ambiguous.
  if (!selected.build && !hasBuild) {
    if (preferred && entries.has(preferred)) selected.build = preferred
    else if (paths.length === 1) selected.build = paths[0]
    else {
      const projectFiles = [...entries.values()].filter((f) => f.hasProject)
      if (projectFiles.length === 1) selected.build = projectFiles[0].path
    }
  }

  const files: CmakeFileInfo[] = [...entries.values()].map(
    ({ raw: _raw, syntax: _syntax, ...info }) => info,
  )
  const state: WalkState = {
    files: entries,
    nodes: new Map(),
    edges: new Map(),
    role: "build",
    diagnostics,
  }
  for (const role of ["build", "test"] as EntryRole[]) {
    const entry = selected[role]
    if (!entry) continue
    state.role = role
    analyzeFile(entry, { vars: defaultVars(options), targets: new Set() }, "entry", state, new Set())
  }
  // Make unreachable/non-selected files visible as ordinary graph nodes.
  for (const path of paths) {
    if (!state.nodes.has(path)) state.nodes.set(path, { path })
  }
  return {
    files,
    nodes: [...state.nodes.values()].sort((a, b) => a.path.localeCompare(b.path)),
    edges: [...state.edges.values()].sort((a, b) =>
      a.role.localeCompare(b.role) || a.from.localeCompare(b.from) || a.line - b.line,
    ),
    selected,
    ownedFiles: owned.filter((file) => entries.has(file)),
    diagnostics,
  }
}

/** Normalize a user-facing relative path, rejecting escapes outside root. */
export function normalizeGraphPath(root: string, pathOrAbs: string) {
  const full = resolve(root, pathOrAbs)
  return inside(root, full)
}
