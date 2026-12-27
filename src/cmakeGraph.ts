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
import { currentHost, type HostEnvironment } from "./host/environment"
import { targetFacts, compilerTriplet, usesMsvcAbi } from "./target/facts"
import { projectRelative, sameHostPath } from "./host/paths"

export type EntrySelection = { build?: string; test?: string }
export type EntryRole = "build" | "test"
export type NodeRole = "entry" | "on" | "off" | "unknown"
export type LocalTarget = {
  name: string
  sources: string[]
  includes: string[]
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
  configured?: boolean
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
          info.conditions.push(
            node.kind + "(" + node.args.map((a) => a.raw).join(" ") + ")",
          )
        // Function and macro bodies are definitions, not executed commands.
        if (node.kind === "foreach" || node.kind === "while")
          for (const branch of node.branches)
            walk(branch.nodes, condition ?? node.kind)
        continue
      }
      if (node.kind !== "command") continue
      const args = commandArgs(node)
      const name = node.name
      if (name === "project") info.hasProject = true
      if (name === "add_executable" || name === "add_library") {
        const target = firstArg(node)
        const special =
          args[1] === "ALIAS"
            ? "ALIAS"
            : args.includes("IMPORTED")
              ? "IMPORTED"
              : undefined
        if (target)
          info.targets.push({
            name: target,
            type:
              special ??
              (name === "add_executable" ? "EXECUTABLE" : typeOfLibrary(args)),
            sources: special
              ? []
              : args
                  .slice(1)
                  .filter(
                    (a) =>
                      !/^(WIN32|MACOSX_BUNDLE|EXCLUDE_FROM_ALL|STATIC|SHARED|INTERFACE|OBJECT|MODULE)$/.test(
                        a,
                      ),
                  ),
            includes: [],
            condition,
            line: node.line,
          })
      } else if (
        name === "target_sources" ||
        name === "target_include_directories"
      ) {
        const t = info.targets.find((t) => t.name === args[0])
        const items = args
          .slice(1)
          .filter(
            (x) => !/^(PUBLIC|PRIVATE|INTERFACE|SYSTEM|BEFORE|AFTER)$/.test(x),
          )
        if (t)
          (name === "target_sources" ? t.sources : t.includes).push(...items)
      } else if (name === "target_link_libraries") {
        const target = firstArg(node)
        const scopes = new Set(["PRIVATE", "PUBLIC", "INTERFACE"])
        const libs = args.slice(1).filter((a) => !scopes.has(a.toUpperCase()))
        if (target)
          info.links.push({ target, libs, condition, line: node.line })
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
        if (firstArg(node))
          info.packages.push({ name: firstArg(node), condition })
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
        vars.has(name) && vars.get(name) !== undefined
          ? vars.get(name)!
          : whole,
      )
    return /\$\{|\$</.test(out) ? undefined : out
  }
  function operand(t: (typeof tokens)[number]) {
    const value = expand(t.value)
    if (value === undefined || /\$(ENV|CACHE)\{/.test(value)) return undefined
    return !t.quoted && vars.has(value) ? vars.get(value) : value
  }
  let at = 0
  const peek = (v?: string) => {
    if (!tokens[at]) return false
    return v === undefined || (!tokens[at].quoted && tokens[at].value === v)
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
      return vars.has(t.value)
        ? vars.get(t.value) === undefined
          ? "unknown"
          : true
        : false
    }
    if (peek("TARGET")) {
      take()
      const t = take()
      return t && !targets.has("?" + t.value) ? targets.has(t.value) : "unknown"
    }
    if (
      [
        "EXISTS",
        "IS_DIRECTORY",
        "IS_SYMLINK",
        "IS_ABSOLUTE",
        "COMMAND",
        "POLICY",
        "TEST",
      ].includes(tokens[at]?.value.toUpperCase() ?? "")
    ) {
      take()
      take()
      return "unknown"
    }
    const left = take()
    if (!left) return "unknown"
    const op = tokens[at]?.value.toUpperCase()
    if (
      op &&
      [
        "STREQUAL",
        "STRLESS",
        "STRGREATER",
        "STRLESS_EQUAL",
        "STRGREATER_EQUAL",
        "EQUAL",
        "LESS",
        "GREATER",
        "LESS_EQUAL",
        "GREATER_EQUAL",
      ].includes(op)
    ) {
      take()
      const right = take()
      if (!right) return "unknown"
      const l = operand(left),
        r = operand(right)
      if (l === undefined || r === undefined) return "unknown"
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
    if (
      op &&
      [
        "MATCHES",
        "EXISTS",
        "IS_DIRECTORY",
        "IS_ABSOLUTE",
        "VERSION_LESS",
        "VERSION_GREATER",
        "VERSION_EQUAL",
        "VERSION_LESS_EQUAL",
        "VERSION_GREATER_EQUAL",
        "IN_LIST",
        "COMMAND",
        "POLICY",
        "TEST",
      ].includes(op)
    ) {
      at++
      take()
      return "unknown"
    }
    const value = expand(left.value)
    if (value === undefined) return "unknown"
    if (constants.has(value.toUpperCase()) || /^[-+]?\d+(\.\d+)?$/.test(value))
      return truthValue(value)
    if (left.quoted || cmakeFalse(value)) return false
    if (!vars.has(value)) return false
    const stored = vars.get(value)
    return stored === undefined ? "unknown" : truthValue(stored)
  }
  function expression(): Tri {
    let v = primary()
    while (peek("AND") || peek("OR")) {
      const op = take().value
      const right = primary()
      v = op === "AND" ? and(v, right) : or(v, right)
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
    if (cacheAt > 0 && ctx.vars.has(a[0]) && !a.includes("FORCE")) return
    const vals = a
      .slice(1, cacheAt >= 0 ? cacheAt : undefined)
      .filter((x) => x !== "PARENT_SCOPE")
    if (vals.length) {
      const value = vals
        .join(";")
        .replace(/\$\{(\w+)\}/g, (raw, key) => ctx.vars.get(key) ?? raw)
      ctx.vars.set(a[0], value.includes("${") ? undefined : value)
    } else ctx.vars.delete(a[0])
  } else if (node.name === "unset" && a[0]) ctx.vars.delete(a[0])
  else if (node.name === "option" && a[0]) {
    if (!ctx.vars.has(a[0])) ctx.vars.set(a[0], a[2] ?? "OFF")
  } else if (node.name === "list" && a[0]?.toUpperCase() === "APPEND" && a[1]) {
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
  const syntax: CmakeSyntax = file.syntax ?? {
    text: file.raw ?? "",
    nodes: [],
    diagnostics: [],
    hasError: true,
  }
  const walkNodes = (
    nodes: SyntaxNode[],
    ctx: Context,
    st: NodeRole,
    condition?: string,
  ) => {
    for (const item of nodes) {
      if (item.kind === "if") {
        let remaining: Tri = true
        const possible: Context[] = []
        for (const branch of item.branches) {
          const cond = branch.condition
            ? evaluateCondition(branch.condition, ctx.vars, ctx.targets)
            : true
          const enabled = and(remaining, cond)
          const child = cloneContext(ctx)
          walkNodes(
            branch.nodes,
            child,
            statusWith(st, enabled),
            conditionText(branch.condition ?? []),
          )
          if (enabled !== false) possible.push(child)
          remaining = and(remaining, not(cond))
        }
        if (remaining !== false) possible.push(cloneContext(ctx))
        for (const key of new Set(
          possible.flatMap((c) => [...c.vars.keys()]),
        )) {
          const value = possible[0].vars.get(key)
          ctx.vars.set(
            key,
            possible.every((c) => c.vars.get(key) === value)
              ? value
              : undefined,
          )
        }
        for (const key of [...ctx.vars.keys()])
          if (!possible.some((c) => c.vars.has(key))) ctx.vars.delete(key)
        ctx.targets = new Set()
        for (const key of new Set(
          possible.flatMap((c) =>
            [...c.targets].map((t) => t.replace(/^\?/, "")),
          ),
        ))
          ctx.targets.add(
            possible.every((c) => c.targets.has(key)) ? key : "?" + key,
          )
        continue
      }
      if (item.kind === "foreach" || item.kind === "while") {
        for (const branch of item.branches)
          walkNodes(branch.nodes, cloneContext(ctx), "unknown", condition)
        continue
      }
      if (item.kind === "function" || item.kind === "macro") continue
      if (item.kind !== "command") continue
      if (
        item.name === "set" ||
        item.name === "unset" ||
        item.name === "option" ||
        item.name === "list"
      ) {
        applySet(item, ctx)
        continue
      }
      if (item.name === "add_executable" || item.name === "add_library") {
        const target = firstArg(item)
        if (target && target.toUpperCase() !== "ALIAS") {
          ctx.targets.delete("?" + target)
          ctx.targets.add(target)
        }
        continue
      }
      if (item.name === "add_subdirectory") {
        const raw = firstArg(item)
        const call = file.subdirs.find(
          (s) => s.line === item.line && s.raw === raw,
        )
        const resolved = call?.to
          ? { path: call.to }
          : resolveSubdirArg(path, raw, ctx.vars)
        const target = "path" in resolved ? resolved.path : undefined
        if (!target) {
          if (call)
            state.diagnostics.push(
              (raw.includes("${")
                ? "动态目录路径待解析："
                : "目录引用越出工作区：") +
                call.raw +
                " (" +
                path +
                ":" +
                item.line +
                ")",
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
          if (
            edgeStatus === "on" ||
            (edgeStatus === "unknown" && old.status === "off")
          )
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

function defaultVars(
  o?: Options,
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> & Partial<Pick<HostEnvironment, "os">> & { compilerTriplets?: Record<string, string> } = currentHost(),
): Map<string, string | undefined> {
  const m = new Map<string, string | undefined>()
  const target = targetFacts(o, host)
  m.set("CMAKE_BUILD_TYPE", o?.build ?? "Debug")
  // Preserve the legacy graph input: a residual targetTriple from an earlier
  // cross selection still contributes the processor token, even though it
  // does not make a native/toolchain target cross-compiling. This matches
  // the pre-refactor graph and is pinned by the residual-triple test.
  if (o?.targetTriple)
    m.set("CMAKE_SYSTEM_PROCESSOR", o.targetTriple.split("-")[0])
  m.set(
    "CMAKE_CROSSCOMPILING",
    target.kind === "native"
      ? "FALSE"
      : target.kind === "cross"
        ? "TRUE"
        : undefined,
  )
  m.set("CMAKE_SYSTEM_NAME", target.system)
  // Unset platform flags are absent (DEFINED must be false). Map entries
  // with undefined values mean we cannot decide without configuring.
  if (target.system === "Linux") {
    m.set("UNIX", "TRUE")
    m.set("LINUX", "TRUE")
  } else if (target.system === "Windows") {
    m.set("WIN32", "TRUE")
    const triplet = target.kind === "cross" ? target.triple : o && compilerTriplet(o, host)
    if (triplet && /mingw|windows-gnu/i.test(triplet)) m.set("MINGW", "TRUE")
    else if (target.kind === "cross" ? /windows-msvc/i.test(triplet ?? "") : o && usesMsvcAbi(o, host))
      m.set("MSVC", "TRUE")
    else if (o?.compiler === "GCC") m.set("MINGW", "TRUE")
    else {
      m.set("MSVC", undefined)
      m.set("MINGW", undefined)
    }
  } else {
    for (const key of ["UNIX","LINUX","WIN32","MINGW","MSVC"]) m.set(key, undefined)
  }
  if (target.compilerId)
    for (const lang of ["C", "CXX"])
      m.set("CMAKE_" + lang + "_COMPILER_ID", target.compilerId)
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
        if (
          skip.has(item.name) ||
          item.name.startsWith(".") ||
          /^cmake-build-/.test(item.name)
        )
          continue
        // Only exclude the configured build directory itself, not an entire
        // top-level directory such as examples/ when the build dir is nested.
        if (
          child === configured ||
          (existsSync(join(root, child, "CMakeCache.txt")) &&
            !existsSync(join(root, child, "CMakeLists.txt")))
        )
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

// Only syntax is shared; scope and graph data are recomputed per entry.
const syntaxCache = new Map<string, CmakeSyntax>()
export async function scanCmakeGraph(
  root: string,
  options?: Options,
  selection: EntrySelection = {},
  preferred?: string,
  owned: string[] = [],
  actualBuild?: string,
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> & Partial<Pick<HostEnvironment, "os">> & { compilerTriplets?: Record<string, string> } = currentHost(),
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
    const revision = createHash("sha256").update(text).digest("hex")
    let syntax = syntaxCache.get(revision)
    if (!syntax) {
      syntax = parseCmakeSyntax(text)
      if (text.length <= 262144) {
        if (syntaxCache.size >= 128)
          syntaxCache.delete(syntaxCache.keys().next().value!)
        syntaxCache.set(revision, syntax)
      }
    }
    if (syntax.hasError)
      diagnostics.push(
        path + "：" + (syntax.diagnostics[0]?.message ?? "语法解析不完整"),
      )
    entries.set(path, {
      ...collectInfo(path, syntax),
      revision,
      raw: text,
      syntax,
    })
  }
  const hasBuild = Object.prototype.hasOwnProperty.call(selection, "build")
  const selected: EntrySelection = {}
  if (selection.build && entries.has(selection.build))
    selected.build = selection.build
  else if (selection.build)
    diagnostics.push("生成入口已失效，请重新选择：" + selection.build)
  if (selection.test && entries.has(selection.test))
    selected.test = selection.test
  else if (selection.test)
    diagnostics.push("测试入口已失效，请重新选择：" + selection.test)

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
  const vars = defaultVars(options, host)
    if (actualBuild && entry === selected.build) {
      const cache = await fs
        .readFile(join(actualBuild, "CMakeCache.txt"), "utf8")
        .catch(() => "")
      if (
        sameHostPath(cache.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.*)$/m)?.[1],
          resolve(root, dirname(entry)))
      )
        for (const line of cache.split(/\r?\n/)) {
          const m = line.match(
            /^([\w]+):(?:BOOL|STRING|PATH|FILEPATH|UNINITIALIZED)=(.*)$/,
          )
          if (m) vars.set(m[1], m[2])
        }
    }
    analyzeFile(entry, { vars, targets: new Set() }, "entry", state, new Set())
  }
  // Make unreachable/non-selected files visible as ordinary graph nodes.
  for (const path of paths) {
    if (!state.nodes.has(path)) state.nodes.set(path, { path })
  }
  // Static relationships remain visible even before either entry is chosen.
  for (const file of files)
    for (const call of file.subdirs) {
      if (
        !call.to ||
        !entries.has(call.to) ||
        state.nodes.get(file.path)?.build ||
        state.nodes.get(file.path)?.test
      )
        continue
      state.edges.set("candidate:" + file.path + ":" + call.line, {
        from: file.path,
        to: call.to,
        line: call.line,
        role: "build",
        status: "unknown",
        condition: call.condition,
      })
    }
  if (actualBuild && selected.build)
    await reconcileConfiguredGraph(
      root,
      actualBuild,
      selected.build,
      options?.build,
      state,
    )
  return {
    files,
    nodes: [...state.nodes.values()].sort((a, b) =>
      a.path.localeCompare(b.path),
    ),
    edges: [...state.edges.values()].sort(
      (a, b) =>
        a.role.localeCompare(b.role) ||
        a.from.localeCompare(b.from) ||
        a.line - b.line,
    ),
    selected,
    ownedFiles: owned.filter((file) => entries.has(file)),
    diagnostics,
  }
}

/** Normalize a user-facing relative path, rejecting escapes outside root. */
export function normalizeGraphPath(root: string, pathOrAbs: string) {
  const full = resolve(root, pathOrAbs)
  return projectRelative(root, full) || undefined
}

// Only accept a matching File API reply newer than its participating sources.
async function reconcileConfiguredGraph(
  root: string,
  build: string,
  entry: string,
  config: string | undefined,
  state: WalkState,
) {
  const folder = join(build, ".cmake/api/v1/reply")
  if (!existsSync(folder)) return
  try {
    const name = (await fs.readdir(folder))
      .filter((x) => /^index-.*\.json$/.test(x))
      .sort()
      .pop()
    if (!name) return
    const readJson = async (file: string) => {
      if (!/^[\w.-]+\.json$/.test(file)) throw Error("无效的 File API 路径")
      return JSON.parse(await fs.readFile(join(folder, file), "utf8"))
    }
    const idx = await readJson(name)
    const ref = idx.objects?.find(
      (x: any) => x.kind === "codemodel" && x.version?.major === 2,
    )
    if (!ref) return
    const model = await readJson(ref.jsonFile)
    const source = resolve(root, dirname(entry))
    if (
      !sameHostPath(model.paths.source, source) ||
      !sameHostPath(model.paths.build, build)
    )
      return
    const current = model.configurations.find(
      (c: any) =>
        c.name === config || (!c.name && model.configurations.length === 1),
    )
    if (!current) return
    const time = (await fs.stat(join(folder, name))).mtimeMs
    const dirs: string[] = current.directories.map((d: any) =>
      slash(rel(root, resolve(source, d.source, "CMakeLists.txt"))),
    )
    for (const file of dirs)
      if (
        state.files.has(file) &&
        (await fs.stat(join(root, file))).mtimeMs > time
      )
        return
    for (const [i, file] of dirs.entries()) {
      const node = state.nodes.get(file)
      if (!node) continue
      node.configured = true
      node.build = file === entry ? "entry" : "on"
      const parent = dirs[current.directories[i].parentIndex]
      if (!parent || !state.nodes.has(parent)) continue
      const edges = [...state.edges.values()].filter(
        (e) => e.from === parent && e.to === file && e.role === "build",
      )
      if (edges.length === 1) edges[0].status = "on"
      if (!edges.length)
        state.edges.set("configured:" + i, {
          from: parent,
          to: file,
          role: "build",
          line: 0,
          status: "on",
          condition: "CMake File API",
        })
    }
  } catch {
    state.diagnostics.push("未能读取配置结果，当前展示静态分析。")
  }
}
