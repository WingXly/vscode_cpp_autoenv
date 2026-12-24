import { readFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"

/** First line of a CMakeLists.txt managed by this extension. */
export const CMAKE_MARKER = "# THIS FILE IS MANAGED BY THE PLUGIN [vscode-cpp-autoenv]. DO NOT DELETE OR MODIFY THIS LINE."
export const LEGACY_CMAKE_MARKER = "# THIS FILE IS MANAGED BY THE PLUGIN [C/C++ Extension Pack++]. DO NOT DELETE OR MODIFY THIS LINE."

export type CmakeScope = "PRIVATE" | "PUBLIC" | "INTERFACE"
export type CmakeValue = { value: string; dynamic?: boolean }
export type CmakeScopedValue = CmakeValue & { scope: CmakeScope }
export type CmakeTargetType =
  | "EXECUTABLE"
  | "STATIC"
  | "SHARED"
  | "MODULE"
  | "OBJECT"
  | "DEFAULT"

export type CmakeTarget = {
  name: string
  type: CmakeTargetType
  /** add_executable/add_library flags that affect build membership, e.g. EXCLUDE_FROM_ALL. */
  flags?: string[]
  sources: CmakeScopedValue[]
  includes: CmakeScopedValue[]
  compileFeatures: CmakeScopedValue[]
  defines: CmakeScopedValue[]
  compileOptions: CmakeScopedValue[]
  linkOptions: CmakeScopedValue[]
  links: CmakeScopedValue[]
}

export type CmakePackage = { name: string; args: string[]; required: boolean }
export type CmakePkgConfig = { prefix: string; modules: CmakeValue[] }
export type CmakeUnsupported = {
  file: string
  line: number
  command: string
  reason?: string
}

export type CmakeModel = {
  format: 1
  project: string
  /** Extra literal project() arguments such as VERSION / DESCRIPTION. */
  projectArgs?: string[]
  languages: string[]
  minimum: string
  targets: CmakeTarget[]
  packages: CmakePackage[]
  pkgConfig: CmakePkgConfig[]
  unsupported: CmakeUnsupported[]
  files: string[]
}

const DEFAULT_MINIMUM = "3.20"
const DEFAULT_LANGUAGES = ["C", "CXX"]
const SCOPES: readonly CmakeScope[] = ["PRIVATE", "PUBLIC", "INTERFACE"]

/**
 * Stand-ins used by parseCmakeText(), which has no real project directory:
 * built-in path variables expand to a virtual absolute root. The token looks
 * like a variable reference so unresolved / escaping uses stay dynamic, while
 * path handling rewrites it to the placeholder and relativizes paths that
 * stay inside the virtual root.
 */
const VIRTUAL_ROOT_TOKEN = "/${__CPP_PLUS_VIRTUAL_ROOT__}"
const VIRTUAL_ROOT_PLACEHOLDER = "/__cpp_plus_virtual_root__"

const BUILTIN_PATH_VARIABLES = new Set([
  "CMAKE_SOURCE_DIR",
  "PROJECT_SOURCE_DIR",
  "CMAKE_CURRENT_SOURCE_DIR",
  "CMAKE_CURRENT_LIST_DIR",
])

export function isManagedCmake(text: string): boolean {
  if (typeof text !== "string") return false
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const firstLine = withoutBom.split(/\r\n|\n|\r/, 1)[0]
  return [CMAKE_MARKER, LEGACY_CMAKE_MARKER].includes(firstLine.trim())
}

export function isDynamic(value: string): boolean {
  if (typeof value !== "string") return false
  return /\$(?:\{|<|[A-Za-z_][A-Za-z0-9_]*\{)/.test(value)
}

export function emptyCmakeModel(project: string): CmakeModel {
  return {
    format: 1,
    project: project || "app",
    languages: [],
    minimum: DEFAULT_MINIMUM,
    targets: [],
    packages: [],
    pkgConfig: [],
    unsupported: [],
    files: [],
  }
}

function blankModel(): CmakeModel {
  return {
    format: 1,
    project: "",
    languages: [],
    minimum: "",
    targets: [],
    packages: [],
    pkgConfig: [],
    unsupported: [],
    files: [],
  }
}

/* ------------------------------------------------------------------ */
/* Scanner                                                             */
/* ------------------------------------------------------------------ */

type ArgKind = "unquoted" | "quoted" | "bracket" | "paren"
type ScannedArg = { value: string; kind: ArgKind }
type ScannedCommand = {
  name: string
  line: number
  args: ScannedArg[]
  terminated: boolean
}

const IDENT_START = /[A-Za-z_]/
const IDENT_CHAR = /[A-Za-z0-9_]/

/**
 * Tolerant CMake command scanner. It understands comments (line and bracket),
 * quoted arguments (with escapes), bracket arguments, unquoted arguments and
 * nested parentheses, and records the 1-based line of every command name.
 */
function scanCommands(text: string): ScannedCommand[] {
  const commands: ScannedCommand[] = []
  const n = text.length
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  let line = 1

  const isSpace = (c: string) =>
    c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "\v"

  const bracketOpenAt = (pos: number): { eq: number; contentStart: number } | null => {
    if (pos >= n || text[pos] !== "[") return null
    let j = pos + 1
    while (j < n && text[j] === "=") j++
    if (j >= n || text[j] !== "[") return null
    return { eq: j - pos - 1, contentStart: j + 1 }
  }

  const bracketClose = (open: { eq: number; contentStart: number }) => {
    const close = "]" + "=".repeat(open.eq) + "]"
    const end = text.indexOf(close, open.contentStart)
    return { end, closeLength: close.length }
  }

  const addLines = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (text.charCodeAt(k) === 10) line++
  }

  // Decode a backslash escape at text[pos] === "\\".
  const readEscape = (pos: number): { text: string; next: number } => {
    const next = pos + 1
    if (next >= n) return { text: "\\", next: n }
    const c = text[next]
    if (c === "\n") {
      line++
      return { text: "", next: next + 1 }
    }
    if (c === "\r" && text[next + 1] === "\n") {
      line++
      return { text: "", next: next + 2 }
    }
    let out: string
    switch (c) {
      case "n":
        out = "\n"
        break
      case "r":
        out = "\r"
        break
      case "t":
        out = "\t"
        break
      case "\\":
        out = "\\"
        break
      case '"':
        out = '"'
        break
      case "$":
        out = "$"
        break
      case ";":
        out = ";"
        break
      case "(":
        out = "("
        break
      case ")":
        out = ")"
        break
      case "#":
        out = "#"
        break
      case " ":
        out = " "
        break
      default:
        // Unknown escapes are kept verbatim (tolerant for hand-written paths).
        out = "\\" + c
    }
    return { text: out, next: next + 1 }
  }

  const skipTrivia = () => {
    while (i < n) {
      const c = text[i]
      if (isSpace(c)) {
        if (c === "\n") line++
        i++
        continue
      }
      if (c === "#") {
        const open = bracketOpenAt(i + 1)
        if (open) {
          const { end, closeLength } = bracketClose(open)
          if (end < 0) {
            addLines(i, n)
            i = n
            return
          }
          addLines(i, end + closeLength)
          i = end + closeLength
          continue
        }
        while (i < n && text[i] !== "\n") i++
        continue
      }
      break
    }
  }

  while (i < n) {
    skipTrivia()
    if (i >= n) break
    const ch = text[i]
    if (!IDENT_START.test(ch)) {
      // Stray top-level content: skip it without interpreting its contents.
      if (ch === '"') {
        i++
        while (i < n) {
          const c = text[i]
          if (c === "\\") {
            const esc = readEscape(i)
            i = esc.next
            continue
          }
          if (c === '"') {
            i++
            break
          }
          if (c === "\n") line++
          i++
        }
        continue
      }
      if (ch === "[") {
        const open = bracketOpenAt(i)
        if (open) {
          const { end, closeLength } = bracketClose(open)
          if (end < 0) {
            addLines(i, n)
            i = n
            break
          }
          addLines(i, end + closeLength)
          i = end + closeLength
          continue
        }
      }
      i++
      continue
    }

    const nameStart = i
    while (i < n && IDENT_CHAR.test(text[i])) i++
    const name = text.slice(nameStart, i)
    const cmdLine = line
    skipTrivia()
    if (i >= n || text[i] !== "(") continue
    i++ // opening '(' of the invocation

    const args: ScannedArg[] = []
    let depth = 1
    let terminated = false

    while (i < n) {
      skipTrivia()
      if (i >= n) break
      const c = text[i]

      if (c === ")") {
        i++
        depth--
        if (depth === 0) {
          terminated = true
          break
        }
        args.push({ value: ")", kind: "paren" })
        continue
      }
      if (c === "(") {
        i++
        depth++
        args.push({ value: "(", kind: "paren" })
        continue
      }
      if (c === '"') {
        i++
        let value = ""
        let closed = false
        while (i < n) {
          const q = text[i]
          if (q === "\\") {
            const esc = readEscape(i)
            value += esc.text
            i = esc.next
            continue
          }
          if (q === '"') {
            i++
            closed = true
            break
          }
          if (q === "\n") line++
          value += q
          i++
        }
        args.push({ value, kind: "quoted" })
        if (!closed) break
        continue
      }
      if (c === "[") {
        const open = bracketOpenAt(i)
        if (open) {
          const { end, closeLength } = bracketClose(open)
          if (end < 0) {
            let value = text.slice(open.contentStart)
            if (value.startsWith("\r\n")) value = value.slice(2)
            else if (value.startsWith("\n")) value = value.slice(1)
            addLines(open.contentStart, n)
            args.push({ value, kind: "bracket" })
            i = n
            break
          }
          let value = text.slice(open.contentStart, end)
          if (value.startsWith("\r\n")) value = value.slice(2)
          else if (value.startsWith("\n")) value = value.slice(1)
          addLines(i, end + closeLength)
          i = end + closeLength
          args.push({ value, kind: "bracket" })
          continue
        }
      }

      // Unquoted argument.
      let value = ""
      let consumed = false
      while (i < n) {
        const u = text[i]
        if (isSpace(u)) break
        if (u === "(" || u === ")" || u === "#" || u === '"') break
        if (u === "\\") {
          const esc = readEscape(i)
          value += esc.text
          i = esc.next
          consumed = true
          continue
        }
        value += u
        i++
        consumed = true
      }
      if (!consumed) {
        i++ // guarantee progress
        continue
      }
      if (value !== "") args.push({ value, kind: "unquoted" })
    }

    commands.push({ name, line: cmdLine, args, terminated })
  }

  return commands
}

/* ------------------------------------------------------------------ */
/* Path helpers                                                        */
/* ------------------------------------------------------------------ */

function isWindowsStyleAbsolute(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || isWindowsStyleAbsolute(value)
}

function slashWindowsAbsolute(value: string): string {
  return isWindowsStyleAbsolute(value) ? value.replace(/\\/g, "/") : value
}

/** Lexically normalize an absolute path (POSIX or Windows) to forward slashes. */
function normalizeAbsoluteLexical(value: string): string {
  let rest = slashWindowsAbsolute(value)
  let prefix = ""
  const drive = /^[A-Za-z]:/.exec(rest)
  if (drive) {
    prefix = drive[0]
    rest = rest.slice(2)
  }
  let lead = ""
  if (rest.startsWith("//")) {
    lead = "//"
    rest = rest.slice(2)
  } else if (rest.startsWith("/")) {
    lead = "/"
    rest = rest.slice(1)
  }
  const out: string[] = []
  for (const seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop()
      else if (lead === "") out.push("..")
      continue
    }
    out.push(seg)
  }
  return prefix + lead + out.join("/")
}

/**
 * If `value` is an absolute path inside `root`, return it relative to root
 * (POSIX separators, "." for root itself). Returns null otherwise.
 */
function rootRelativeIfInside(value: string, root: string): string | null {
  if (!isAbsolutePath(value)) return null
  const norm = normalizeAbsoluteLexical(value)
  const rootNorm = normalizeAbsoluteLexical(root)
  const windowsRoot = /^[A-Za-z]:/.test(rootNorm) || rootNorm.startsWith("//")
  const a = windowsRoot ? norm.toLowerCase() : norm
  const b = windowsRoot ? rootNorm.toLowerCase() : rootNorm
  if (a === b) return "."
  const prefix = b.endsWith("/") ? b : b + "/"
  if (a.startsWith(prefix)) return norm.slice(prefix.length)
  return null
}

/** Normalize a relative POSIX path against a root-relative base directory. */
function normalizeRelativePath(baseDir: string, value: string): string {
  const parts: string[] = []
  const push = (seg: string) => {
    if (seg === "" || seg === ".") return
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop()
      else parts.push("..")
      return
    }
    parts.push(seg)
  }
  for (const seg of baseDir.split("/")) push(seg)
  for (const seg of value.replace(/\\/g, "/").split("/")) push(seg)
  return parts.join("/")
}

function joinRoot(root: string, relDir: string): string {
  if (relDir === "") return root
  return root.endsWith("/") ? root + relDir : root + "/" + relDir
}

function posixDirname(p: string): string {
  const idx = p.lastIndexOf("/")
  return idx === -1 ? "" : p.slice(0, idx)
}

/* ------------------------------------------------------------------ */
/* Variables                                                           */
/* ------------------------------------------------------------------ */

type ParseState = {
  model: CmakeModel
  targets: Map<string, CmakeTarget>
  /** Variables whose value is no longer known (unset / complex set / ...). */
  poisoned: Set<string>
  /** Real project root in absolute POSIX form, or null for parseCmakeText. */
  rootPosix: string | null
  /** Whether the root text starts with CMAKE_MARKER. */
  managed: boolean
  /** Simple set()/list(APPEND) definitions that are dropped by canonicalization. */
  variableDefs: Map<string, { file: string; line: number; command: string }>
  /** Variables referenced by any expanded argument. */
  usedVariables: Set<string>
  // Keep exactly the child files parsed, including missing includes.
  children?: Record<string, string | null>
}

type FileEnv = {
  file: string
  /** Directory of this file, relative to the project root, POSIX, no trailing /. */
  baseDir: string
  headerEditable: boolean
  vars: Map<string, string>
}

type SubdirRequest = {
  relDir: string
  file: string
  line: number
  /** Snapshot of the caller's variables at the add_subdirectory() call. */
  vars: Map<string, string>
}

function resolveVariable(state: ParseState, env: FileEnv, name: string): string | undefined {
  if (state.poisoned.has(name)) return undefined
  const root = state.rootPosix ?? VIRTUAL_ROOT_TOKEN
  if (name === "CMAKE_SOURCE_DIR" || name === "PROJECT_SOURCE_DIR") return root
  if (name === "CMAKE_CURRENT_SOURCE_DIR" || name === "CMAKE_CURRENT_LIST_DIR") {
    return joinRoot(root, env.baseDir)
  }
  return env.vars.get(name)
}

/** Single-pass ${NAME} substitution; inserted values are not rescanned. */
function substituteVariables(
  text: string,
  resolveName: (name: string) => string | undefined,
): string {
  let out = ""
  let i = 0
  while (i < text.length) {
    const start = text.indexOf("${", i)
    if (start === -1) {
      out += text.slice(i)
      break
    }
    const end = text.indexOf("}", start + 2)
    if (end === -1) {
      out += text.slice(i)
      break
    }
    out += text.slice(i, start)
    const name = text.slice(start + 2, end)
    const resolved = name.length > 0 ? resolveName(name) : undefined
    out += resolved === undefined ? text.slice(start, end + 1) : resolved
    i = end + 1
  }
  return out
}

/** Expand one scanned argument into zero or more argument values. */
function expandArg(arg: ScannedArg, state: ParseState, env: FileEnv): string[] {
  if (arg.kind === "bracket" || arg.kind === "paren") return [arg.value]
  const text = substituteVariables(arg.value, (name) => {
    state.usedVariables.add(name)
    return resolveVariable(state, env, name)
  })
  if (arg.kind === "quoted") return [text]
  return text.split(";").filter((part) => part !== "")
}

function expandArgs(args: ScannedArg[], state: ParseState, env: FileEnv): string[] {
  const out: string[] = []
  for (const arg of args) {
    for (const item of expandArg(arg, state, env)) out.push(item)
  }
  return out
}

function isPlainVariableName(name: string): boolean {
  return name !== "" && !name.includes("$") && !name.includes("{") && !name.includes("}")
}

function warn(
  state: ParseState,
  file: string,
  line: number,
  command: string,
  reason: string,
): void {
  state.model.unsupported.push({ file, line, command, reason })
}

function handleSet(state: ParseState, cmd: ScannedCommand, env: FileEnv): void {
  const raw = cmd.args
  if (raw.length === 0) {
    warn(state, env.file, cmd.line, cmd.name, "set() without a variable name is not supported")
    return
  }
  const name = raw[0].value
  if (!isPlainVariableName(name)) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `unsupported set() form with variable name "${name}"`,
    )
    return
  }
  const rest = raw.slice(1)
  const cache = rest.find((a) => a.value === "CACHE")
  const parentScope = rest.find((a) => a.value === "PARENT_SCOPE")
  if (cache || parentScope) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      cache ? "set(... CACHE ...) is not supported" : "set(... PARENT_SCOPE) is not supported",
    )
    state.poisoned.add(name)
    return
  }
  if (BUILTIN_PATH_VARIABLES.has(name)) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `built-in path variable ${name} cannot be redefined`,
    )
    return
  }
  if (!state.variableDefs.has(name))
    state.variableDefs.set(name, {
      file: env.file,
      line: cmd.line,
      command: cmd.name,
    })

  const values: string[] = []
  for (const arg of rest) for (const item of expandArg(arg, state, env)) values.push(item)
  if (values.length === 0) {
    // set(VAR) clears the variable.
    env.vars.delete(name)
    state.poisoned.delete(name)
    return
  }
  env.vars.set(name, values.join(";"))
  state.poisoned.delete(name)
}

function handleList(state: ParseState, cmd: ScannedCommand, env: FileEnv): void {
  const raw = cmd.args
  if (raw.length === 0) {
    warn(state, env.file, cmd.line, cmd.name, "list() without a sub-command is not supported")
    return
  }
  const sub = raw[0].value
  if (sub.toLowerCase() !== "append") {
    warn(state, env.file, cmd.line, cmd.name, `list(${sub} ...) is not supported`)
    if (raw.length >= 2 && isPlainVariableName(raw[1].value)) state.poisoned.add(raw[1].value)
    return
  }
  if (raw.length < 2) {
    warn(state, env.file, cmd.line, cmd.name, "list(APPEND ...) without a variable name")
    return
  }
  const name = raw[1].value
  if (!isPlainVariableName(name) || BUILTIN_PATH_VARIABLES.has(name)) {
    warn(state, env.file, cmd.line, cmd.name, `unsupported list(APPEND) variable "${name}"`)
    return
  }
  if (state.poisoned.has(name)) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `cannot append to unresolved variable ${name}`,
    )
    return
  }
  if (!state.variableDefs.has(name))
    state.variableDefs.set(name, {
      file: env.file,
      line: cmd.line,
      command: cmd.name,
    })
  const values: string[] = []
  for (const arg of raw.slice(2)) for (const item of expandArg(arg, state, env)) values.push(item)
  if (values.length === 0) return
  const existing = env.vars.get(name)
  const joined = values.join(";")
  env.vars.set(name, existing === undefined || existing === "" ? joined : existing + ";" + joined)
}

function handleUnset(state: ParseState, cmd: ScannedCommand, env: FileEnv): void {
  const raw = cmd.args
  warn(
    state,
    env.file,
    cmd.line,
    cmd.name,
    "unset() is not supported; references to the affected variable stay dynamic",
  )
  if (raw.length > 0 && isPlainVariableName(raw[0].value)) {
    state.poisoned.add(raw[0].value)
    env.vars.delete(raw[0].value)
  }
}

function finalizeVariableWarnings(state: ParseState): void {
  for (const [name, def] of state.variableDefs) {
    if (name === "BUILD_SHARED_LIBS" ||
        (name.startsWith("CMAKE_") && name !== "CMAKE_PROJECT_NAME")) {
      warn(
        state,
        def.file,
        def.line,
        def.command,
        `variable ${name} changes CMake build semantics and is not preserved by the managed format`,
      )
    } else if (!state.usedVariables.has(name)) {
      warn(
        state,
        def.file,
        def.line,
        def.command,
        `variable ${name} is not referenced by managed declarations; its effect is not preserved`,
      )
    }
  }
}

/* ------------------------------------------------------------------ */
/* Target / value helpers                                              */
/* ------------------------------------------------------------------ */

type TargetPropertyKey =
  | "sources"
  | "includes"
  | "compileFeatures"
  | "defines"
  | "compileOptions"
  | "linkOptions"
  | "links"

type TargetCommandSpec = {
  key: TargetPropertyKey
  path?: boolean
  definition?: boolean
}

const TARGET_COMMANDS: Record<string, TargetCommandSpec> = {
  target_sources: { key: "sources", path: true },
  target_include_directories: { key: "includes", path: true },
  target_compile_features: { key: "compileFeatures" },
  target_compile_definitions: { key: "defines", definition: true },
  target_compile_options: { key: "compileOptions" },
  target_link_options: { key: "linkOptions" },
  target_link_libraries: { key: "links" },
}

function plainValue(raw: string): CmakeValue | null {
  if (raw === "") return null
  return isDynamic(raw) ? { value: raw, dynamic: true } : { value: raw }
}

function definitionValue(raw: string): CmakeValue | null {
  if (raw === "") return null
  // Dynamic values are kept verbatim for visualization; they are filtered on render.
  if (isDynamic(raw)) return { value: raw, dynamic: true }
  const value = raw.startsWith("-D") ? raw.slice(2) : raw
  if (value === "") return null
  return { value }
}

/**
 * Convert a variable-expanded path value into its canonical model form:
 * - unresolved / dynamic expressions stay as-is and are marked dynamic
 * - absolute paths inside the project root become root-relative POSIX paths
 * - absolute paths outside the root stay as written
 * - relative paths are resolved against baseDir and normalized
 */
function pathValue(
  state: ParseState,
  baseDir: string,
  raw: string,
): { value: string; dynamic?: boolean } | null {
  if (raw === "") return null
  const root = state.rootPosix ?? VIRTUAL_ROOT_PLACEHOLDER
  let work = raw
  let virtualUsed = false
  if (state.rootPosix === null && work.includes(VIRTUAL_ROOT_TOKEN)) {
    work = work.split(VIRTUAL_ROOT_TOKEN).join(VIRTUAL_ROOT_PLACEHOLDER)
    virtualUsed = true
  }
  if (isDynamic(work)) return { value: raw, dynamic: true }
  if (isAbsolutePath(work)) {
    const rel = rootRelativeIfInside(work, root)
    if (rel !== null) return { value: rel === "" ? "." : rel }
    if (virtualUsed) return { value: raw, dynamic: true }
    return { value: raw }
  }
  const normalized = normalizeRelativePath(baseDir, work)
  return { value: normalized === "" ? "." : normalized }
}

function addScopedValue(
  list: CmakeScopedValue[],
  value: CmakeValue | null,
  scope: CmakeScope,
  allowDuplicates = false,
): void {
  if (!value) return
  if (
    !allowDuplicates &&
    list.some((v) => v.scope === scope && v.value === value.value)
  )
    return
  const entry: CmakeScopedValue = { value: value.value, scope }
  if (value.dynamic) entry.dynamic = true
  list.push(entry)
}

function createTarget(name: string, type: CmakeTargetType): CmakeTarget {
  return {
    name,
    type,
    sources: [],
    includes: [],
    compileFeatures: [],
    defines: [],
    compileOptions: [],
    linkOptions: [],
    links: [],
  }
}

function handleAddTarget(
  state: ParseState,
  cmd: ScannedCommand,
  args: string[],
  env: FileEnv,
  executable: boolean,
): void {
  if (args.length === 0 || args[0] === "") {
    warn(state, env.file, cmd.line, cmd.name, "missing target name")
    return
  }
  const name = args[0]
  if (isDynamic(name)) {
    warn(state, env.file, cmd.line, cmd.name, `dynamic target name is not supported: ${name}`)
    return
  }
  let type: CmakeTargetType = executable ? "EXECUTABLE" : "DEFAULT"
  let special: string | null = null
  const flags: string[] = []
  let idx = 1
  for (; idx < args.length; idx++) {
    const a = args[idx]
    if (executable) {
      if (a === "WIN32" || a === "MACOSX_BUNDLE" || a === "EXCLUDE_FROM_ALL") {
        flags.push(a)
        continue
      }
      if (a === "ALIAS" || a === "IMPORTED") special = a
      break
    }
    if (a === "STATIC" || a === "SHARED" || a === "MODULE" || a === "OBJECT") {
      if (type === "DEFAULT") type = a
      continue
    }
    if (a === "EXCLUDE_FROM_ALL") {
      flags.push(a)
      continue
    }
    if (a === "UNKNOWN" || a === "GLOBAL") continue
    if (a === "ALIAS" || a === "IMPORTED" || a === "INTERFACE") special = a
    break
  }
  if (special) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `${special} targets are not managed and were skipped`,
    )
    return
  }
  if (state.targets.has(name)) {
    warn(state, env.file, cmd.line, cmd.name, `duplicate target "${name}" was ignored`)
    return
  }
  const target = createTarget(name, type)
  if (flags.length > 0) target.flags = flags
  state.targets.set(name, target)
  state.model.targets.push(target)
  for (const raw of args.slice(idx)) {
    addScopedValue(target.sources, pathValue(state, env.baseDir, raw), "PRIVATE")
  }
}

function findUnsupportedKeyword(command: string, rest: string[]): string | null {
  for (const a of rest) {
    if (command === "target_sources") {
      if (a === "FILE_SET" || a === "TYPE" || a === "BASE_DIRS" || a === "FILES") return a
    } else if (command === "target_include_directories") {
      if (a === "SYSTEM" || a === "BEFORE" || a === "AFTER") return a
    } else if (command === "target_link_libraries") {
      if (a === "debug" || a === "optimized" || a === "general" || a.startsWith("LINK_")) {
        return a
      }
    }
  }
  return null
}

function handleTargetCommand(
  state: ParseState,
  command: string,
  spec: TargetCommandSpec,
  cmd: ScannedCommand,
  args: string[],
  env: FileEnv,
): void {
  if (args.length === 0 || args[0] === "") {
    warn(state, env.file, cmd.line, cmd.name, "missing target name")
    return
  }
  const name = args[0]
  if (isDynamic(name)) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `dynamic target name is not supported: ${name}`,
    )
    return
  }
  const target = state.targets.get(name)
  if (!target) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `unknown target "${name}" (not declared by a managed add_executable/add_library)`,
    )
    return
  }
  const rest = args.slice(1)
  const keyword = findUnsupportedKeyword(command, rest)
  if (keyword !== null) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `complex ${command}() form using "${keyword}" is not supported; command skipped`,
    )
    return
  }
  // Plain target_link_libraries(x a b) propagates the link interface.
  let scope: CmakeScope =
    command === "target_link_libraries" &&
    !rest.some((a) => SCOPES.includes(a as CmakeScope))
      ? "PUBLIC"
      : "PRIVATE"
  for (const raw of rest) {
    if (raw === "PRIVATE" || raw === "PUBLIC" || raw === "INTERFACE") {
      scope = raw
      continue
    }
    if (raw === "") continue
    let value: CmakeValue | null
    if (spec.path) value = pathValue(state, env.baseDir, raw)
    else if (spec.definition) value = definitionValue(raw)
    else value = plainValue(raw)
    addScopedValue(
      target[spec.key],
      value,
      scope,
      command === "target_link_libraries",
    )
  }
}

function handleFindPackage(
  state: ParseState,
  cmd: ScannedCommand,
  args: string[],
  env: FileEnv,
): void {
  if (args.length === 0 || args[0] === "") {
    warn(state, env.file, cmd.line, cmd.name, "find_package() requires a package name")
    return
  }
  const [name, ...rest] = args
  if (isDynamic(name)) {
    warn(state, env.file, cmd.line, cmd.name, `dynamic package name is not supported: ${name}`)
    return
  }
  const dynamicArg = rest.find((a) => isDynamic(a))
  if (dynamicArg !== undefined) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `dynamic find_package() argument is not supported: ${dynamicArg}`,
    )
    return
  }
  state.model.packages.push({ name, args: rest, required: rest.includes("REQUIRED") })
}

/** Options pkg_check_modules() understands besides the supported REQUIRED IMPORTED_TARGET. */
const PKG_OPTION_KEYWORDS = new Set([
  "REQUIRED",
  "QUIET",
  "IMPORTED_TARGET",
  "GLOBAL",
  "NO_CMAKE_PATH",
  "NO_CMAKE_ENVIRONMENT_PATH",
  "NO_SYSTEM_ENVIRONMENT_PATH",
  "NO_CMAKE_SYSTEM_PATH",
  "NO_CMAKE_FIND_ROOT_PATH",
  "ONLY_CMAKE_FIND_ROOT_PATH",
  "CMAKE_FIND_ROOT_PATH_BOTH",
  "PKG_CONFIG_USE_CMAKE_PREFIX_PATH",
])

function handlePkgCheckModules(
  state: ParseState,
  cmd: ScannedCommand,
  args: string[],
  env: FileEnv,
): void {
  if (args.length === 0 || args[0] === "") {
    warn(state, env.file, cmd.line, cmd.name, "pkg_check_modules() requires a prefix")
    return
  }
  const prefix = args[0]
  if (isDynamic(prefix)) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `dynamic pkg_check_modules() prefix is not supported: ${prefix}`,
    )
    return
  }
  if (args.length < 4 || args[1] !== "REQUIRED" || args[2] !== "IMPORTED_TARGET") {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      "only pkg_check_modules(<prefix> REQUIRED IMPORTED_TARGET <modules...>) is supported",
    )
    return
  }
  const moduleArgs = args.slice(3)
  const option = moduleArgs.find((m) => PKG_OPTION_KEYWORDS.has(m))
  if (option !== undefined) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `pkg_check_modules() option "${option}" is not supported`,
    )
    return
  }
  const modules: CmakeValue[] = []
  for (const m of moduleArgs) {
    if (m === "") continue
    if (modules.some((x) => x.value === m)) continue
    modules.push(isDynamic(m) ? { value: m, dynamic: true } : { value: m })
  }
  if (modules.length === 0) {
    warn(state, env.file, cmd.line, cmd.name, "pkg_check_modules() has no modules")
    return
  }
  state.model.pkgConfig.push({ prefix, modules })
}

/* ------------------------------------------------------------------ */
/* Command execution                                                   */
/* ------------------------------------------------------------------ */

const SIMPLE_COMMANDS = new Set([
  "cmake_minimum_required",
  "project",
  "add_executable",
  "add_library",
  "target_sources",
  "target_include_directories",
  "target_link_libraries",
  "target_compile_features",
  "target_compile_options",
  "target_compile_definitions",
  "target_link_options",
  "find_package",
  "pkg_check_modules",
])

const BLOCK_OPENERS: Record<string, string> = {
  if: "endif",
  foreach: "endforeach",
  while: "endwhile",
  function: "endfunction",
  macro: "endmacro",
}

function executeSimple(
  state: ParseState,
  lname: string,
  cmd: ScannedCommand,
  args: string[],
  env: FileEnv,
): void {
  switch (lname) {
    case "cmake_minimum_required": {
      if (!env.headerEditable) return
      const idx = args.indexOf("VERSION")
      const version = idx >= 0 ? args[idx + 1] : undefined
      if (idx < 0 || version === undefined || version === "") {
        warn(state, env.file, cmd.line, cmd.name, "cmake_minimum_required(VERSION ...) is required")
        return
      }
      if (isDynamic(version)) {
        warn(
          state,
          env.file,
          cmd.line,
          cmd.name,
          `dynamic minimum version is not supported: ${version}`,
        )
        return
      }
      state.model.minimum = version
      return
    }
    case "project": {
      if (args.length === 0 || args[0] === "") {
        warn(state, env.file, cmd.line, cmd.name, "project() requires a project name")
        return
      }
      const name = args[0]
      if (isDynamic(name)) {
        warn(state, env.file, cmd.line, cmd.name, `dynamic project name is not supported: ${name}`)
        return
      }
      const extras: string[] = []
      const langs: string[] = []
      let explicitLanguages = false
      for (let i = 1; i < args.length; i++) {
        const token = args[i]
        if (token === "LANGUAGES") explicitLanguages = true
        else if (
          [
            "VERSION",
            "DESCRIPTION",
            "HOMEPAGE_URL",
            "COMPAT_VERSION",
            "SPDX_LICENSE",
          ].includes(token)
        ) {
          if (i + 1 === args.length || !args[i + 1])
            warn(
              state,
              env.file,
              cmd.line,
              cmd.name,
              "missing project option value: " + token,
            )
          else extras.push(token, args[++i])
        } else langs.push(token)
      }
      if (!env.headerEditable) {
        warn(
          state,
          env.file,
          cmd.line,
          cmd.name,
          "子工程的 project() 作用域不能合并到根工程",
        )
      } else if (extras.some((a) => isDynamic(a))) {
        warn(
          state,
          env.file,
          cmd.line,
          cmd.name,
          "dynamic project() options are not supported and would be dropped",
        )
      } else if (extras.length > 0) {
        state.model.projectArgs = extras.slice()
      }
      let languages: string[]
      if (!explicitLanguages && !langs.length) {
        languages =
          env.headerEditable && state.managed ? [] : DEFAULT_LANGUAGES.slice()
      } else {
        const rawLangs = langs
        const seen: string[] = []
        for (const l of rawLangs) {
          if (l === "" || seen.includes(l)) continue
          seen.push(l)
        }
        languages = seen.length > 0 ? seen : DEFAULT_LANGUAGES.slice()
      }
      // project() updates the project name variables of the current file scope.
      env.vars.set("PROJECT_NAME", name)
      state.poisoned.delete("PROJECT_NAME")
      if (env.headerEditable) {
        state.model.project = name
        state.model.languages = languages
        env.vars.set("CMAKE_PROJECT_NAME", name)
        state.poisoned.delete("CMAKE_PROJECT_NAME")
      }
      return
    }
    case "add_executable":
      handleAddTarget(state, cmd, args, env, true)
      return
    case "add_library":
      handleAddTarget(state, cmd, args, env, false)
      return
    case "find_package":
      handleFindPackage(state, cmd, args, env)
      return
    case "pkg_check_modules":
      handlePkgCheckModules(state, cmd, args, env)
      return
    default: {
      const spec = TARGET_COMMANDS[lname]
      if (spec) handleTargetCommand(state, lname, spec, cmd, args, env)
    }
  }
}

function prepareSubdirRequest(
  state: ParseState,
  cmd: ScannedCommand,
  env: FileEnv,
): SubdirRequest | null {
  const args = expandArgs(cmd.args, state, env)
  if (args.length === 0 || args[0] === "") {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      "add_subdirectory() requires a literal directory path",
    )
    return null
  }
  const original = args[0]
  if (args.length > 1)
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      "无法保留子目录选项或独立构建目录：" + args.slice(1).join(" "),
    )
  let work = original
  let virtualUsed = false
  if (state.rootPosix === null && work.includes(VIRTUAL_ROOT_TOKEN)) {
    work = work.split(VIRTUAL_ROOT_TOKEN).join(VIRTUAL_ROOT_PLACEHOLDER)
    virtualUsed = true
  }
  if (isDynamic(work)) {
    warn(
      state,
      env.file,
      cmd.line,
      cmd.name,
      `dynamic add_subdirectory() path is not supported: ${original}`,
    )
    return null
  }
  let relDir: string
  if (isAbsolutePath(work)) {
    const rel = rootRelativeIfInside(work, state.rootPosix ?? VIRTUAL_ROOT_PLACEHOLDER)
    if (rel === null) {
      warn(
        state,
        env.file,
        cmd.line,
        cmd.name,
        `add_subdirectory() path is outside the project root: ${original}`,
      )
      return null
    }
    relDir = rel === "." ? "" : rel
    void virtualUsed
  } else {
    const normalized = normalizeRelativePath(env.baseDir, work)
    if (normalized === ".." || normalized.startsWith("../")) {
      warn(
        state,
        env.file,
        cmd.line,
        cmd.name,
        `add_subdirectory() path is outside the project root: ${original}`,
      )
      return null
    }
    relDir = normalized
  }
  return { relDir, file: env.file, line: cmd.line, vars: new Map(env.vars) }
}

/**
 * Walk the scanned commands of one file in order. Subdirectory requests are
 * yielded so the async project loader can read them in place (before the
 * remaining commands of this file run), which mirrors CMake's processing
 * order and variable inheritance. parseCmakeText ignores yields.
 */
function* processCommands(
  state: ParseState,
  commands: ScannedCommand[],
  env: FileEnv,
): Generator<SubdirRequest, void, void> {
  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]
    const lname = cmd.name.toLowerCase()
    const openerEnd = BLOCK_OPENERS[lname]
    if (openerEnd) {
      const stack: string[] = [openerEnd]
      let j = i + 1
      let closed = false
      for (; j < commands.length; j++) {
        const inner = commands[j].name.toLowerCase()
        if (BLOCK_OPENERS[inner]) {
          stack.push(BLOCK_OPENERS[inner])
          continue
        }
        const at = stack.lastIndexOf(inner)
        if (at !== -1) {
          stack.length = at
          if (stack.length === 0) {
            closed = true
            j++
            break
          }
        }
      }
      warn(
        state,
        env.file,
        cmd.line,
        cmd.name,
        closed
          ? `${lname}/${openerEnd} control block is not supported; its body was skipped`
          : `unterminated ${lname} control block is not supported; the rest of the file was skipped`,
      )
      i = j - 1
      continue
    }
    if (!cmd.terminated) {
      warn(state, env.file, cmd.line, cmd.name, "unterminated command invocation is not supported")
      continue
    }
    if (lname === "set") {
      handleSet(state, cmd, env)
      continue
    }
    if (lname === "list") {
      handleList(state, cmd, env)
      continue
    }
    if (lname === "unset") {
      handleUnset(state, cmd, env)
      continue
    }
    if (lname === "add_subdirectory") {
      const request = prepareSubdirRequest(state, cmd, env)
      if (request) yield request
      continue
    }
    if (!SIMPLE_COMMANDS.has(lname)) {
      warn(state, env.file, cmd.line, cmd.name, "unsupported command")
      continue
    }
    const args = expandArgs(cmd.args, state, env)
    executeSimple(state, lname, cmd, args, env)
  }
}

/* ------------------------------------------------------------------ */
/* Parsing entry points                                                */
/* ------------------------------------------------------------------ */

/**
 * Parse a single CMakeLists.txt text. add_subdirectory() is validated but not
 * followed (use parseCmakeProject for recursive parsing).
 *
 * Path built-in variables are resolved against a virtual absolute root, so
 * paths inside the project become root-relative as usual; non-path uses of
 * those variables stay dynamic in single-file mode.
 */
export function supportsLinkBlock(source: string) {
  return scanCommands(source).every((cmd) => {
    if (!cmd.terminated) return false
    const name = cmd.name.toLowerCase()
    if (
      [
        "return",
        "cmake_language",
        "block",
        "endblock",
        ...Object.keys(BLOCK_OPENERS),
        ...Object.values(BLOCK_OPENERS),
      ].includes(name)
    )
      return false
    return (
      name !== "target_link_libraries" ||
      cmd.args.slice(1).some((a) => SCOPES.includes(a.value as CmakeScope))
    )
  })
}

export function parseCmakeText(
  text: string,
  file: string = "CMakeLists.txt",
  baseDir: string = "",
): CmakeModel {
  const model = blankModel()
  const state: ParseState = {
    model,
    targets: new Map(),
    poisoned: new Set(),
    rootPosix: null,
    managed: isManagedCmake(text),
    variableDefs: new Map(),
    usedVariables: new Set(),
  }
  const bd = normalizeRelativePath("", baseDir.replace(/\\/g, "/"))
  const env: FileEnv = {
    file,
    baseDir: bd,
    headerEditable: true,
    vars: new Map<string, string>(),
  }
  model.files.push(file)
  for (const request of processCommands(state, scanCommands(text), env)) {
    void request
  }
  finalizeVariableWarnings(state)
  return model
}

function isMissingFileError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR"
}

function toPosixAbsolute(p: string): string {
  return normalizeAbsoluteLexical(p.replace(/\\/g, "/"))
}

function visitedKey(absPath: string): string {
  const resolved = resolve(absPath)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

async function loadSubdirectory(
  state: ParseState,
  request: SubdirRequest,
  rootAbs: string,
  visited: Set<string>,
): Promise<void> {
  const dirAbs =
    request.relDir === "" ? rootAbs : join(rootAbs, ...request.relDir.split("/"))
  const fileAbs = join(dirAbs, "CMakeLists.txt")
  const relFile =
    request.relDir === "" ? "CMakeLists.txt" : request.relDir + "/CMakeLists.txt"
  const key = visitedKey(fileAbs)
  if (visited.has(key)) return
  visited.add(key)
  if (state.children) state.children[relFile] = null
  let text: string
  try {
    text = await readFile(fileAbs, "utf8")
  } catch (err) {
    if (isMissingFileError(err)) {
      warn(
        state,
        request.file,
        request.line,
        "add_subdirectory",
        `CMakeLists.txt not found in directory "${request.relDir || "."}"`,
      )
      return
    }
    throw err
  }
  if (state.children) state.children[relFile] = text
  state.model.files.push(relFile)
  const childEnv: FileEnv = {
    file: relFile,
    baseDir: request.relDir,
    headerEditable: false,
    vars: new Map(request.vars),
  }
  await runFile(state, scanCommands(text), childEnv, rootAbs, visited)
}

async function runFile(
  state: ParseState,
  commands: ScannedCommand[],
  env: FileEnv,
  rootAbs: string,
  visited: Set<string>,
): Promise<void> {
  for (const request of processCommands(state, commands, env)) {
    await loadSubdirectory(state, request, rootAbs, visited)
  }
}

/**
 * Parse a CMake project rooted at `root`, starting from `entry`
 * (default "CMakeLists.txt", resolved relative to root).
 *
 * Behavior:
 * - literal add_subdirectory() calls are followed depth-first in place;
 *   duplicate/cyclic directories are skipped
 * - files are root-relative POSIX paths; the root entry is "CMakeLists.txt"
 *   when the default entry is used
 * - missing root/entry file rejects with `Error("CMake file not found: <abs>")`
 * - unreadable subdirectory CMakeLists.txt is recorded in model.unsupported
 */
export async function parseCmakeProject(
  root: string,
  entry: string = "CMakeLists.txt",
): Promise<{
  model: CmakeModel
  text: string
  managed: boolean
  children: Record<string, string | null>
}> {
  const rootAbs = resolve(root)
  const entryAbs = resolve(rootAbs, entry)
  let text: string
  try {
    text = await readFile(entryAbs, "utf8")
  } catch (err) {
    if (isMissingFileError(err)) {
      throw new Error(`CMake file not found: ${entryAbs}`)
    }
    throw err
  }
  const relEntry =
    relative(rootAbs, entryAbs).split(/[\\/]/).join("/") || "CMakeLists.txt"
  const model = blankModel()
  const managed = isManagedCmake(text)
  const children: Record<string, string | null> = {}
  const state: ParseState = {
    children,
    model,
    targets: new Map(),
    poisoned: new Set(),
    rootPosix: toPosixAbsolute(rootAbs),
    managed,
    variableDefs: new Map(),
    usedVariables: new Set(),
  }
  const visited = new Set<string>()
  visited.add(visitedKey(entryAbs))
  model.files.push(relEntry)
  const env: FileEnv = {
    file: relEntry,
    baseDir: posixDirname(relEntry),
    headerEditable: true,
    vars: new Map<string, string>(),
  }
  await runFile(state, scanCommands(text), env, rootAbs, visited)
  finalizeVariableWarnings(state)
  return { model, text, managed, children }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

// Characters that are safe in a CMake unquoted argument (commas appear in
// common linker flags such as -Wl,--as-needed, so they stay unquoted).
const SIMPLE_TOKEN = /^[A-Za-z0-9_./:+=@%,!~?*&|^-]+$/

function cleanText(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
}

function quoteArg(value: string): string {
  if (SIMPLE_TOKEN.test(value)) return value
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'
}

const RENDER_PROPERTIES: { key: TargetPropertyKey; command: string }[] = [
  { key: "sources", command: "target_sources" },
  { key: "includes", command: "target_include_directories" },
  { key: "compileFeatures", command: "target_compile_features" },
  { key: "defines", command: "target_compile_definitions" },
  { key: "compileOptions", command: "target_compile_options" },
  { key: "linkOptions", command: "target_link_options" },
  { key: "links", command: "target_link_libraries" },
]

function renderProperty(
  command: string,
  key: TargetPropertyKey,
  targetName: string,
  scoped: CmakeScopedValue[] | undefined,
): string | null {
  // Keep scope runs in declaration order. Include search paths and link
  // dependencies can change meaning if PRIVATE entries are moved first.
  const seen = new Set<string>()
  const values = Array.isArray(scoped) ? scoped : []
  const blocks: string[] = []
  let scope: CmakeScope | null = null
  let items: string[] = []
  const flush = () => {
    if (scope === null || items.length === 0) return
    blocks.push(
      `${command}(${quoteArg(targetName)} ${scope}\n` +
        items.map((v) => `    ${quoteArg(v)}`).join("\n") +
        "\n)",
    )
  }
  for (const item of values) {
    if (!item || item.dynamic || typeof item.value !== "string") continue
    if (isDynamic(item.value)) continue
    let value = cleanText(item.value)
    if (key === "defines" && value.startsWith("-D")) value = value.slice(2)
    if (!value || !SCOPES.includes(item.scope)) continue
    if (key !== "links") {
      const id = item.scope + ":" + value
      if (seen.has(id)) continue
      seen.add(id)
    }
    if (scope !== item.scope) {
      flush()
      scope = item.scope
      items = []
    }
    items.push(value)
  }
  flush()
  return blocks.length > 0 ? blocks.join("\n\n") : null
}

/**
 * Render a canonical, marker-prefixed CMakeLists.txt.
 *
 * Dynamic values (flagged or still containing variable/generator expressions)
 * are never emitted. Preserve repeated links and the original order within
 * each property so the output is idempotent under
 * parseCmakeText(renderCmake(model)).
 */
export function renderCmake(model: CmakeModel): string {
  const rawMin = typeof model.minimum === "string" ? cleanText(model.minimum) : ""
  const minimum = rawMin !== "" && !isDynamic(rawMin) ? rawMin : DEFAULT_MINIMUM

  const rawProject =
    typeof model.project === "string" && model.project !== "" ? cleanText(model.project) : ""
  const projectName = rawProject !== "" && !isDynamic(rawProject) ? rawProject : "app"
  const languages: string[] = []
  for (const lang of Array.isArray(model.languages) ? model.languages : []) {
    if (typeof lang !== "string") continue
    const value = cleanText(lang)
    if (value === "" || isDynamic(value) || languages.includes(value)) continue
    languages.push(value)
  }
  const projectArgs: string[] = []
  for (const arg of Array.isArray(model.projectArgs) ? model.projectArgs : []) {
    if (typeof arg !== "string") continue
    const value = cleanText(arg)
    if (value === "" || isDynamic(value)) continue
    projectArgs.push(value)
  }
  const projectArgsText = projectArgs.map(quoteArg).join(" ")
  const projectHead = projectArgsText ? " " + projectArgsText : ""

  const header: string[] = [
    CMAKE_MARKER,
    `cmake_minimum_required(VERSION ${quoteArg(minimum)})`,
    languages.length > 0
      ? `project(${quoteArg(projectName)}${projectHead} LANGUAGES ${languages.map(quoteArg).join(" ")})`
      : `project(${quoteArg(projectName)}${projectHead})`,
  ]

  for (const pkg of Array.isArray(model.packages) ? model.packages : []) {
    if (!pkg || typeof pkg.name !== "string" || pkg.name === "" || isDynamic(pkg.name)) continue
    const args = Array.isArray(pkg.args) ? pkg.args : []
    if (args.some((a) => typeof a !== "string" || isDynamic(a))) continue
    header.push(
      `find_package(${[cleanText(pkg.name), ...args.map(cleanText)].map(quoteArg).join(" ")})`,
    )
  }

  for (const pc of Array.isArray(model.pkgConfig) ? model.pkgConfig : []) {
    if (!pc || typeof pc.prefix !== "string" || pc.prefix === "") continue
    const prefix = cleanText(pc.prefix)
    if (prefix === "" || isDynamic(prefix)) continue
    const modules: string[] = []
    for (const m of Array.isArray(pc.modules) ? pc.modules : []) {
      if (!m || m.dynamic || typeof m.value !== "string") continue
      const value = cleanText(m.value)
      if (value === "" || isDynamic(value) || PKG_OPTION_KEYWORDS.has(value)) continue
      if (modules.includes(value)) continue
      modules.push(value)
    }
    if (modules.length === 0) continue
    header.push(
      `pkg_check_modules(${[prefix, "REQUIRED", "IMPORTED_TARGET", ...modules]
        .map(quoteArg)
        .join(" ")})`,
    )
  }

  const sections: string[] = [header.join("\n")]
  const renderedTargets = new Set<string>()
  for (const target of Array.isArray(model.targets) ? model.targets : []) {
    if (!target || typeof target.name !== "string" || target.name === "") continue
    if (isDynamic(target.name)) continue
    const name = cleanText(target.name)
    if (name === "" || renderedTargets.has(name)) continue
    renderedTargets.add(name)

    const flags: string[] = []
    for (const flag of Array.isArray(target.flags) ? target.flags : []) {
      if (flag === "WIN32" || flag === "MACOSX_BUNDLE" || flag === "EXCLUDE_FROM_ALL") {
        if (!flags.includes(flag)) flags.push(flag)
      }
    }
    if (target.type !== "EXECUTABLE")
      for (let i = flags.length - 1; i >= 0; i--)
        if (flags[i] !== "EXCLUDE_FROM_ALL") flags.splice(i, 1)
    const flagText = flags.map(quoteArg).join(" ")

    let declaration: string
    if (target.type === "EXECUTABLE")
      declaration = `add_executable(${[quoteArg(name), flagText].filter(Boolean).join(" ")})`
    else if (
      target.type === "STATIC" ||
      target.type === "SHARED" ||
      target.type === "MODULE" ||
      target.type === "OBJECT"
    ) {
      declaration = `add_library(${[quoteArg(name), target.type, flagText].filter(Boolean).join(" ")})`
    } else
      declaration = `add_library(${[quoteArg(name), flagText].filter(Boolean).join(" ")})`

    const properties: string[] = []
    for (const prop of RENDER_PROPERTIES) {
      const rendered = renderProperty(prop.command, prop.key, name, target[prop.key])
      if (rendered !== null) properties.push(rendered)
    }
    // The declaration is followed directly by its first property command;
    // blank lines separate property commands and whole targets.
    sections.push(
      properties.length > 0 ? `${declaration}\n${properties.join("\n\n")}` : declaration,
    )
  }

  return sections.join("\n\n") + "\n"
}

function semanticView(model: CmakeModel) {
  const values = (list: CmakeScopedValue[] | undefined) =>
    (Array.isArray(list) ? list : []).map((x) => ({
      scope: x.scope,
      value: x.value,
      dynamic: !!x.dynamic,
    }))
  return {
    project: model.project,
    projectArgs: Array.isArray(model.projectArgs) ? model.projectArgs : [],
    languages: Array.isArray(model.languages) ? model.languages : [],
    // The canonical writer always emits a minimum version; treat an omitted
    // minimum as the documented default rather than a semantic loss.
    minimum: model.minimum === "" ? DEFAULT_MINIMUM : model.minimum,
    targets: (Array.isArray(model.targets) ? model.targets : []).map((t) => ({
      name: t.name,
      type: t.type,
      flags: Array.isArray(t.flags) ? t.flags : [],
      sources: values(t.sources),
      includes: values(t.includes),
      compileFeatures: values(t.compileFeatures),
      defines: values(t.defines),
      compileOptions: values(t.compileOptions),
      linkOptions: values(t.linkOptions),
      links: values(t.links),
    })),
    packages: (Array.isArray(model.packages) ? model.packages : []).map((x) => ({
      name: x.name,
      args: x.args,
      required: x.required,
    })),
    pkgConfig: (Array.isArray(model.pkgConfig) ? model.pkgConfig : []).map((x) => ({
      prefix: x.prefix,
      modules: (Array.isArray(x.modules) ? x.modules : []).map((m) => ({
        value: m.value,
        dynamic: !!m.dynamic,
      })),
    })),
  }
}

/**
 * Verify that the canonical text produced from a model parses back to the
 * same semantic model. Anything that renders differently (dynamic entries,
 * dropped values, ordering changes, ...) is reported as an issue so callers
 * can warn the user and refuse to treat the file as safely managed.
 */
export function cmakeSemanticIssues(model: CmakeModel): string[] {
  try {
    const rendered = renderCmake(model)
    const again = parseCmakeText(rendered)
    const issues: string[] = []
    if (again.unsupported.length > 0)
      issues.push(
        "规范化后的文本仍包含未识别内容：" +
          [
            ...new Set(again.unsupported.map((x) => x.command)),
          ].join("、"),
      )
    const before = semanticView(model)
    const after = semanticView(again)
    const fields = [
      "project",
      "projectArgs",
      "languages",
      "minimum",
      "targets",
      "packages",
      "pkgConfig",
    ] as const
    const changed = fields.filter(
      (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
    )
    if (changed.length > 0)
      issues.push(
        "规范化往返校验失败，以下语义可能无法保留：" + changed.join("、"),
      )
    return issues
  } catch (e) {
    return [
      "规范化往返校验失败：" +
        (e instanceof Error ? e.message : String(e)),
    ]
  }
}
