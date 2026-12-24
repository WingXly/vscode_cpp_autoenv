import { existsSync } from "node:fs"
import { join } from "node:path"
import { Language, Parser } from "web-tree-sitter"

/**
 * Read-only syntax layer. It deliberately keeps source ranges and quoting
 * information so callers can reason about a file without touching the old
 * lossless CMake model or any write path.
 */
export type SyntaxArg = {
  value: string
  raw: string
  quoted: boolean
  range: [number, number]
}
export type SyntaxDiagnostic = {
  message: string
  range: [number, number]
}
export type SyntaxCommand = {
  kind: "command"
  name: string
  args: SyntaxArg[]
  range: [number, number]
  line: number
  raw: string
}
export type SyntaxBranch = {
  condition?: SyntaxArg[]
  nodes: SyntaxNode[]
  range: [number, number]
}
export type SyntaxBlock = {
  kind: "if" | "foreach" | "while" | "function" | "macro"
  name: "if" | "foreach" | "while" | "function" | "macro"
  args: SyntaxArg[]
  branches: SyntaxBranch[]
  range: [number, number]
  line: number
}
export type SyntaxNode = SyntaxCommand | SyntaxBlock
export type CmakeSyntax = {
  text: string
  nodes: SyntaxNode[]
  diagnostics: SyntaxDiagnostic[]
  hasError: boolean
}

let parser: Parser | undefined
let initError: Error | undefined
let initializing: Promise<void> | undefined

function findAsset(names: string[]) {
  const roots = [
    __dirname,
    join(__dirname, ".."),
    join(__dirname, "..", "node_modules"),
    join(__dirname, "node_modules"),
    process.cwd(),
    join(process.cwd(), "node_modules"),
  ]
  for (const name of names)
    for (const root of roots) {
      const path = join(root, name)
      if (existsSync(path)) return path
    }
}

/** Load the runtime and grammar once. Tests and extensions can await this. */
export async function initCmakeSyntax(): Promise<void> {
  if (parser) return
  if (initError) throw initError
  if (initializing) return initializing
  initializing = (async () => {
    try {
      const runtime = findAsset([
        "tree-sitter.wasm",
        join("web-tree-sitter", "tree-sitter.wasm"),
      ])
      const grammar = findAsset([
        "tree-sitter-cmake.wasm",
        join("@lumis-sh", "wasm-cmake", "tree-sitter-cmake.wasm"),
      ])
      if (!runtime || !grammar)
        throw Error("缺少 tree-sitter WASM 资源，请重新安装扩展")
      await Parser.init(
        runtime
          ? {
              locateFile: (file: string) =>
                file === "tree-sitter.wasm" ? runtime : file,
            }
          : undefined,
      )
      parser = new Parser()
      parser.setLanguage(await Language.load(grammar))
    } catch (e) {
      initError = e instanceof Error ? e : Error(String(e))
      throw initError
    } finally {
      initializing = undefined
    }
  })()
  return initializing
}

export function syntaxReady() {
  return !!parser
}
export function syntaxInitError() {
  return initError?.message ?? ""
}

function rangeOf(node: any): [number, number] {
  return [node.startIndex, node.endIndex]
}
function lineOf(text: string, index: number) {
  let line = 1
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++
  return line
}
function argument(arg: any, text: string): SyntaxArg | undefined {
  const valueNode = arg?.children?.find(
    (n: any) =>
      /^[a-z_]+_argument$|^quoted_argument$|^unquoted_argument$|^argument_text$/.test(
        n.type,
      ) && n.type !== "argument",
  )
  if (!valueNode) return undefined
  let value = valueNode.text
  let quoted = valueNode.type === "quoted_argument"
  if (valueNode.type === "bracket_argument") {
    value =
      valueNode.children?.find((n: any) => n.type === "bracket_argument_content")
        ?.text ?? ""
    quoted = true
  } else if (quoted) {
    value = (valueNode.children ?? [])
      .filter(
        (n: any) =>
          n.type !== '"' &&
          n.type !== "escape_sequence" &&
          n.type !== "quoted_element",
      )
      .map((n: any) => n.text)
      .join("")
    // Elements may contain escaped quotes; keep the raw quoted argument as
    // the value fallback so diagnostics never lose content.
    if (!value && valueNode.text.length >= 2)
      value = valueNode.text.slice(1, -1)
  }
  return {
    value,
    raw: text.slice(valueNode.startIndex, valueNode.endIndex),
    quoted,
    range: rangeOf(valueNode),
  }
}
function argsOf(command: any, text: string): SyntaxArg[] {
  const list = command.children?.find((n: any) => n.type === "argument_list")
  if (!list) return []
  return (list.children ?? [])
    .filter((n: any) => n.type === "argument" || n.type === "(" || n.type === ")")
    .map((n: any) =>
      n.type === "argument"
        ? argument(n, text)
        : {
            value: n.text,
            raw: n.text,
            quoted: false,
            range: rangeOf(n) as [number, number],
          },
    )
    .filter(Boolean) as SyntaxArg[]
}

function convert(node: any, text: string): SyntaxNode[] {
  const out: SyntaxNode[] = []
  for (const child of node?.children ?? []) {
    if (child.type === "normal_command") {
      const name = child.children?.find((n: any) => n.type === "identifier")
      if (!name) continue
      out.push({
        kind: "command",
        name: name.text.toLowerCase(),
        args: argsOf(child, text),
        range: rangeOf(child),
        line: lineOf(text, child.startIndex),
        raw: text.slice(child.startIndex, child.endIndex),
      })
      continue
    }
    if (child.type === "if_condition") {
      const branches: SyntaxBranch[] = []
      let condition: SyntaxArg[] | undefined
      let body: SyntaxNode[] = []
      let bodyStart = child.startIndex
      for (const part of child.children ?? []) {
        if (
          part.type === "if_command" ||
          part.type === "elseif_command"
        ) {
          if (body.length || condition) {
            branches.push({
              condition,
              nodes: body,
              range: [bodyStart, part.startIndex],
            })
          }
          condition = argsOf(part, text)
          body = []
          bodyStart = part.endIndex
        } else if (part.type === "else_command") {
          if (body.length || condition) {
            branches.push({
              condition,
              nodes: body,
              range: [bodyStart, part.startIndex],
            })
          }
          condition = undefined
          body = []
          bodyStart = part.endIndex
        } else if (part.type === "body") {
          body.push(...convert(part, text))
        }
      }
      branches.push({ condition, nodes: body, range: [bodyStart, child.endIndex] })
      out.push({
        kind: "if",
        name: "if",
        args: branches[0]?.condition ?? [],
        branches,
        range: rangeOf(child),
        line: lineOf(text, child.startIndex),
      })
      continue
    }
    if (
      ["foreach_loop", "while_loop", "function_def", "macro_def"].includes(
        child.type,
      )
    ) {
      const openType = {
        foreach_loop: "foreach_command",
        while_loop: "while_command",
        function_def: "function_command",
        macro_def: "macro_command",
      }[child.type as string]
      const open = child.children?.find((n: any) => n.type === openType)
      const body = child.children?.find((n: any) => n.type === "body")
      const kind = {
        foreach_loop: "foreach",
        while_loop: "while",
        function_def: "function",
        macro_def: "macro",
      }[child.type as "foreach_loop" | "while_loop" | "function_def" | "macro_def"] as
        | "foreach"
        | "while"
        | "function"
        | "macro"
      const args = open ? argsOf(open, text) : []
      out.push({
        kind,
        name: kind,
        args,
        branches: [
          {
            nodes: body ? convert(body, text) : [],
            range: rangeOf(child),
          },
        ],
        range: rangeOf(child),
        line: lineOf(text, child.startIndex),
      })
      continue
    }
    if (child.children?.length) out.push(...convert(child, text))
  }
  return out
}

/** Parse a text file into a read-only syntax tree. Initialize first. */
export function parseCmakeSyntax(text: string): CmakeSyntax {
  if (!parser) {
    return {
      text,
      nodes: [],
      diagnostics: [
        {
          message:
            syntaxInitError() || "CMake 语法解析器尚未初始化",
          range: [0, 0],
        },
      ],
      hasError: true,
    }
  }
  const tree = parser.parse(text)
  if (!tree)
    return {
      text,
      nodes: [],
      diagnostics: [{ message: "CMake 解析器未返回语法树", range: [0, 0] }],
      hasError: true,
    }
  try {
    const diagnostics: SyntaxDiagnostic[] = []
    const visit = (node: any) => {
      if (node.type === "ERROR" || node.isMissing)
        diagnostics.push({
          message: node.isMissing
            ? "缺少语法节点"
            : "无法完整解析此处的 CMake 命令",
          range: rangeOf(node),
        })
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree.rootNode)
    return {
      text,
      nodes: convert(tree.rootNode, text),
      diagnostics,
      hasError: diagnostics.length > 0,
    }
  } finally {
    // The WASM tree owns native memory; keep repeated scans bounded.
    tree.delete()
  }
}
