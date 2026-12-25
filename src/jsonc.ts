import { parse, modify, applyEdits, type ParseError } from "jsonc-parser"

/** Pure JSONC helpers shared by host and browser-safe planning modules. */
export function json(raw: string | null) {
  const errors: ParseError[] = []
  const obj = parse(raw ?? "{}", errors, { allowTrailingComma: true })
  if (errors.length || !obj || typeof obj !== "object" || Array.isArray(obj))
    throw Error("配置文件解析失败，请检查 JSON 语法")
  return obj
}

export function patch(raw: string | null, values: Record<string, unknown>) {
  let text = raw ?? "{}\n"
  json(text)
  for (const [k, v] of Object.entries(values)) {
    if (JSON.stringify(json(text)[k]) === JSON.stringify(v)) continue
    text = applyEdits(
      text,
      modify(text, [k], v, {
        formattingOptions: {
          insertSpaces: true,
          tabSize: 4,
          eol: text.includes("\r\n") ? "\r\n" : "\n",
        },
      }),
    )
  }
  return text
}
