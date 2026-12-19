import * as fs from "node:fs/promises"
import * as path from "node:path"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { parse, modify, applyEdits, ParseError } from "jsonc-parser"
export function run(
  cwd: string,
  file: string,
  args: string[],
  timeout = 120000,
  environment: Record<string, string> = {},
  write?: (chunk: string) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
        env: {
          ...process.env,
          LC_ALL: "C",
          VCPKG_DISABLE_METRICS: "1",
          ...environment,
        },
      },
      (err, out, stderr) => {
        if (err)
          reject(
            new Error(
              [file, ...args].join(" ") +
                "\n" +
                (write && (stderr || out)
                  ? "exit " + (err.signal ?? err.code)
                  : (stderr + out || err.message).slice(-3500)),
            ),
          )
        else resolve(out + stderr)
      },
    )
    if (write) {
      child.stdout?.setEncoding("utf8").on("data", write)
      child.stderr?.setEncoding("utf8").on("data", write)
    }
    child.stdin?.end()
  })
}
export async function read(file: string) {
  try {
    return await fs.readFile(file, "utf8")
  } catch (e: any) {
    if (e.code === "ENOENT") return null
    throw e
  }
}
export async function exists(file: string) {
  return fs.access(file).then(
    () => true,
    () => false,
  )
}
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
export function relative(p: string) {
  if (
    !p ||
    p === "." ||
    p.includes("..") ||
    path.isAbsolute(p) ||
    /[\0\r\n]/.test(p)
  )
    throw Error("需要项目内的相对路径 " + p)
  return p
}
export async function safe(root: string, rel: string) {
  let file = root
  for (const piece of relative(rel).split(path.sep)) {
    file = path.join(file, piece)
    const stat = await fs.lstat(file).catch((e) => {
      if (e.code !== "ENOENT") throw e
    })
    if (stat?.isSymbolicLink()) throw Error("保护符号链接，已停止写入 " + file)
  }
  return file
}
export type Change = {
  file: string
  before: string | null
  after: string | null
}
export class Plan {
  changes: Change[] = []
  constructor(public root: string) {}
  async put(file: string, write: (s: string | null) => string | null) {
    const full = await safe(this.root, file)
    const before = await read(full)
    const after = write(before)
    if (before !== after) this.changes.push({ file, before, after })
  }
  async merge(file: string, values: Record<string, unknown>) {
    await this.put(file, (s) => patch(s, values))
  }
}
async function replace(file: string, text: string | null, defaultMode = 0o644) {
  if (text === null) {
    await fs.unlink(file)
    return
  }
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = file + "." + randomUUID()
  const mode = await fs.stat(file).then(
    (s) => s.mode,
    () => defaultMode,
  )
  await fs.writeFile(tmp, text, { mode, flag: "wx" })
  await fs.rename(tmp, file)
}
export async function commit(
  root: string,
  changes: Change[],
  snapshot?: string,
  prior?: Change[],
) {
  if (!changes.length) return
  for (const c of changes) {
    if ((await read(await safe(root, c.file))) !== c.before)
      throw Error("文件已有其他修改，已取消操作 " + c.file)
  }
  const done: Change[] = []
  try {
    for (const c of changes) {
      await replace(await safe(root, c.file), c.after)
      done.push(c)
    }
    if (snapshot) {
      const combined = new Map(prior?.map((c) => [c.file, c]))
      for (const c of changes) {
        const initial = combined.get(c.file)
        if (initial && initial.after !== c.before)
          throw Error("执行期间文件发生变化 " + c.file)
        combined.set(c.file, initial ? { ...initial, after: c.after } : c)
      }
      const all = [...combined.values()]
      await replace(snapshot, JSON.stringify({ root, changes: all }), 0o600)
      if (prior) prior.splice(0, prior.length, ...all)
    }
  } catch (e) {
    for (const c of done.reverse())
      await replace(await safe(root, c.file), c.before)
    throw e
  }
}
export async function restore(root: string, snapshot: string) {
  const data = json(await read(snapshot))
  if (data.root !== root) throw Error("此项目没有可用快照")
  await commit(
    root,
    data.changes.map((c: Change) => ({
      file: c.file,
      before: c.after,
      after: c.before,
    })),
  )
  await fs.unlink(snapshot)
}
