import {
  initCmakeSyntax,
  parseCmakeSyntax,
  type SyntaxBlock,
  type SyntaxCommand,
  type SyntaxNode,
} from "./cmakeSyntax"

export type LocalEdit =
  | { op: "addSource"; target: string; value: string }
  | { op: "addLink"; target: string; value: string }
  | { op: "removeLink"; target: string; value: string }

type Located = { command: SyntaxCommand; blocked: boolean; condition?: string }

function walk(
  nodes: SyntaxNode[],
  out: Located[],
  blocked = false,
  condition?: string,
) {
  for (const node of nodes) {
    if (node.kind === "command") {
      out.push({ command: node, blocked, condition })
      continue
    }
    if (node.kind === "if") {
      for (const branch of node.branches)
        walk(branch.nodes, out, blocked, condition)
      continue
    }
    // Loops and function/macro bodies are not reliable local write targets.
    if (node.kind === "foreach" || node.kind === "while" || node.kind === "function" || node.kind === "macro") {
      for (const branch of node.branches)
        walk(branch.nodes, out, true, condition)
    }
  }
}
function safeName(s: string) {
  return /^[\w.+:-]+$/.test(s) ? s : '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'
}
function dynamic(s: string) {
  return /\$\{|\$<|^\[|\]/.test(s)
}
function lineIndent(text: string, index: number) {
  const start = text.lastIndexOf("\n", index - 1) + 1
  return text.slice(start, index).match(/^[ \t]*/)?.[0] ?? ""
}
function removeRange(text: string, from: number, to: number) {
  // Remove one complete line when the command occupies that line.
  const lineStart = text.lastIndexOf("\n", from - 1) + 1
  const lineEnd = text.indexOf("\n", to)
  if (!text.slice(lineStart, from).trim() && (!lineEnd || !text.slice(to, lineEnd).trim()))
    return text.slice(0, lineStart) + text.slice(lineEnd < 0 ? text.length : lineEnd + 1)
  return text.slice(0, from) + text.slice(to)
}

/**
 * Make one local, range-based edit. The caller must already have checked the
 * file's write authorization and revision. Ambiguous targets, dynamic
 * arguments and definitions inside loops/functions are rejected.
 */
export async function applyLocalEdit(
  text: string,
  edit: LocalEdit,
): Promise<string> {
  await initCmakeSyntax()
  const syntax = parseCmakeSyntax(text)
  if (syntax.hasError)
    throw Error("该文件语法解析不完整，暂不支持局部修改")
  if (dynamic(edit.value)) throw Error("不支持写入变量或生成器表达式")
  const located: Located[] = []
  walk(syntax.nodes, located)
  const defs = located.filter(
    ({ command }) =>
      (command.name === "add_executable" || command.name === "add_library") &&
      command.args[0]?.value === edit.target,
  )
  if (
    defs.length !== 1 ||
    defs[0].blocked ||
    defs[0].command.args.some((a) => dynamic(a.value))
  )
    throw Error("无法唯一定位目标定义，或目标位于循环/函数中，保持只读")
  const def = defs[0].command
  if (edit.op === "addSource") {
    const end = def.range[1]
    const close = text.lastIndexOf(")", end - 1)
    if (close < def.range[0]) throw Error("无法定位目标命令范围")
    const value = safeName(edit.value)
    return text.slice(0, close) + " " + value + text.slice(close)
  }
  if (edit.op === "addLink") {
    const indent = lineIndent(text, def.range[0])
    const lineEnd = text.indexOf("\n", def.range[1])
    const trailing = text.slice(def.range[1], lineEnd < 0 ? text.length : lineEnd)
    const eol = text.includes("\r\n") ? "\r\n" : "\n"
    const insertion =
      (trailing.trim() ? eol + indent : "") +
      eol +
      indent +
      `target_link_libraries(${safeName(edit.target)} PRIVATE ${safeName(edit.value)})`
    return text.slice(0, def.range[1]) + insertion + text.slice(def.range[1])
  }
  const links = located.filter(
    ({ command }) =>
      command.name === "target_link_libraries" &&
      command.args[0]?.value === edit.target,
  )
  if (links.some((x) => x.blocked)) throw Error("链接位于循环/函数中，保持只读")
  const matches = links.filter(({ command }) =>
    command.args.slice(1).some((a) => a.value === edit.value),
  )
  if (matches.length !== 1) throw Error("无法唯一定位要删除的链接，保持只读")
  const cmd = matches[0].command
  if (cmd.args.some((a) => dynamic(a.value))) throw Error("命令包含变量，保持只读")
  const arg = cmd.args.find((a) => a.value === edit.value)!
  const libs = cmd.args.slice(1).filter((a) => !["PRIVATE", "PUBLIC", "INTERFACE"].includes(a.value))
  if (libs.length === 1) return removeRange(text, cmd.range[0], cmd.range[1])
  return text.slice(0, arg.range[0]) + text.slice(arg.range[1]).replace(/^[ \t]+/, "")
}
