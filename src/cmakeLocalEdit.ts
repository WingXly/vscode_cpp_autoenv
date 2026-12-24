import {
  initCmakeSyntax,
  parseCmakeSyntax,
  type SyntaxBlock,
  type SyntaxCommand,
  type SyntaxNode,
} from "./cmakeSyntax"

export type LocalEdit =
  | {
      op: "addInclude" | "removeInclude" | "removeSource"
      target: string
      value: string
    }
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
        walk(branch.nodes, out, true, condition)
      continue
    }
    // Loops and function/macro bodies are not reliable local write targets.
    if (
      node.kind === "foreach" ||
      node.kind === "while" ||
      node.kind === "function" ||
      node.kind === "macro"
    ) {
      for (const branch of node.branches)
        walk(branch.nodes, out, true, condition)
    }
  }
}
function safeName(s: string) {
  return /^[\w.+:-]+$/.test(s)
    ? s
    : '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'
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
  if (
    !text.slice(lineStart, from).trim() &&
    (!lineEnd || !text.slice(to, lineEnd).trim())
  )
    return (
      text.slice(0, lineStart) +
      text.slice(lineEnd < 0 ? text.length : lineEnd + 1)
    )
  return text.slice(0, from) + text.slice(to)
}

/**
 * Make one local, range-based edit. The caller must already have checked the
 * file's write authorization and revision. Ambiguous targets, dynamic
 * arguments and definitions inside loops/functions are rejected.
 */
export async function applyLocalEdit(text: string, edit: LocalEdit) {
  const next = await editText(text, edit)
  if (parseCmakeSyntax(next).hasError)
    throw Error("局部修改产生语法错误，未写入")
  return next
}
async function editText(text: string, edit: LocalEdit): Promise<string> {
  await initCmakeSyntax()
  const ops = [
    "addSource",
    "addInclude",
    "addLink",
    "removeSource",
    "removeInclude",
    "removeLink",
  ]
  if (!ops.includes(edit.op)) throw Error("未知的编辑操作")
  const syntax = parseCmakeSyntax(text)
  if (syntax.hasError) throw Error("该文件语法解析不完整，暂不支持局部修改")
  if (dynamic(edit.value)) throw Error("不支持写入变量或生成器表达式")
  if (
    !edit.value.trim() ||
    /[\r\n;$]/.test(edit.value) ||
    !/^[\w.+:-]+$/.test(edit.target)
  )
    throw Error("请使用明确的目标名称和单个静态参数")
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
    throw Error("无法唯一定位目标定义，或目标位于条件、循环或函数中，保持只读")
  const def = defs[0].command
  if (
    /^(ALIAS|IMPORTED|PUBLIC|PRIVATE|INTERFACE|STATIC|OBJECT|MODULE|SHARED|EXCLUDE_FROM_ALL|WIN32|MACOSX_BUNDLE|debug|optimized|general)$/.test(
      edit.value,
    )
  )
    throw Error("不能将命令关键字作为编辑参数")
  if (
    edit.op === "addSource" &&
    located.some(
      (d) =>
        d.command.name === "file" && /^GLOB/.test(d.command.args[0]?.value),
    )
  )
    throw Error("文件包含自动匹配的源文件，请先核对源码")
  const flags = def.args.slice(1).map((a) => a.value)
  if (flags.some((v) => ["ALIAS", "IMPORTED"].includes(v)))
    throw Error("别名或导入目标只允许查看")
  const scope = flags[0] === "INTERFACE" ? "INTERFACE" : "PRIVATE"
  const declarations = located.filter(
    (d) => d.command.args[0]?.value === edit.target,
  )
  const relevant = declarations.filter(
    (d) =>
      d.command.name ===
      (edit.op.endsWith("Link")
        ? "target_link_libraries"
        : edit.op.endsWith("Include")
          ? "target_include_directories"
          : "target_sources"),
  )
  if (
    relevant.some(
      (d) => d.blocked || d.command.args.some((a) => dynamic(a.value)),
    )
  )
    throw Error("条件或动态声明请在源码中修改")
  if (
    edit.op.startsWith("add") &&
    [...relevant.map((d) => d.command), def].some((c) =>
      c.args.slice(1).some((a) => a.value === edit.value),
    )
  )
    throw Error("该项已存在")
  if (edit.op === "removeInclude" || edit.op === "removeSource") {
    const commands = relevant.map((d) => d.command)
    if (edit.op === "removeSource") commands.push(def)
    const matches = commands.flatMap((c) =>
      c.args
        .slice(1)
        .filter((a) => a.value === edit.value)
        .map((a) => ({ c, a })),
    )
    if (
      matches.length !== 1 ||
      /^(PRIVATE|PUBLIC|INTERFACE|STATIC|SHARED|OBJECT|MODULE|WIN32|SYSTEM|BEFORE|AFTER|EXCLUDE_FROM_ALL|MACOSX_BUNDLE)$/.test(
        edit.value,
      )
    )
      throw Error("无法唯一定位要删除的参数")
    const { c, a } = matches[0]
    if (
      c === def &&
      flags.filter(
        (v) =>
          !/^(STATIC|SHARED|MODULE|OBJECT|INTERFACE|WIN32|EXCLUDE_FROM_ALL|MACOSX_BUNDLE)$/.test(
            v,
          ),
      ).length < 2
    )
      throw Error("请保留至少一个源文件")
    if (
      c !== def &&
      (c.args.some((a) => a.value === "FILE_SET") ||
        c.args.filter((a) => /^(PRIVATE|PUBLIC|INTERFACE)$/.test(a.value))
          .length !== 1)
    )
      throw Error("复杂作用域请在源码中修改")
    if (
      c !== def &&
      c.args
        .slice(1)
        .filter(
          (a) =>
            !/^(SYSTEM|BEFORE|AFTER|PRIVATE|PUBLIC|INTERFACE)$/.test(a.value),
        ).length === 1
    )
      return removeRange(text, c.range[0], c.range[1])
    return text.slice(0, a.range[0]) + text.slice(a.range[1])
  }
  if (edit.op === "addSource" && scope !== "INTERFACE") {
    const end = def.range[1]
    const close = text.lastIndexOf(")", end - 1)
    if (close < def.range[0]) throw Error("无法定位目标命令范围")
    const value = safeName(edit.value)
    return text.slice(0, close) + " " + value + text.slice(close)
  }
  if (edit.op !== "removeLink") {
    const name =
      edit.op === "addLink"
        ? "target_link_libraries"
        : edit.op === "addSource"
          ? "target_sources"
          : "target_include_directories"
    const indent = lineIndent(text, def.range[0])
    const lineEnd = text.indexOf("\n", def.range[1])
    const eol = text.includes("\r\n") ? "\r\n" : "\n"
    const plain =
      edit.op === "addLink" &&
      relevant.some(
        (d) =>
          !["PRIVATE", "PUBLIC", "INTERFACE"].includes(
            d.command.args[1]?.value,
          ),
      )
    if (plain && scope === "INTERFACE") throw Error("接口库作用域不明确")
    const line =
      indent +
      name +
      "(" +
      edit.target +
      " " +
      (plain ? "" : scope + " ") +
      safeName(edit.value) +
      ")"
    return lineEnd < 0
      ? text + eol + line
      : text.slice(0, lineEnd + 1) + line + eol + text.slice(lineEnd + 1)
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
  if (cmd.args.some((a) => dynamic(a.value)))
    throw Error("命令包含变量，保持只读")
  if (
    cmd.args.slice(1).filter((a) => a.value === edit.value).length !== 1 ||
    cmd.args.filter((a) => /^(PUBLIC|PRIVATE|INTERFACE)$/.test(a.value))
      .length > 1 ||
    cmd.args.some((a) => /^(debug|optimized|general)$/.test(a.value))
  )
    throw Error("重复链接或复杂作用域请在源码中修改")
  const arg = cmd.args.slice(1).find((a) => a.value === edit.value)!
  const libs = cmd.args
    .slice(1)
    .filter((a) => !["PRIVATE", "PUBLIC", "INTERFACE"].includes(a.value))
  if (libs.length === 1) return removeRange(text, cmd.range[0], cmd.range[1])
  return (
    text.slice(0, arg.range[0]) +
    text.slice(arg.range[1]).replace(/^[ \t]+/, "")
  )
}
