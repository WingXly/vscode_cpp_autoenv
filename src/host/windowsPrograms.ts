import * as fs from "node:fs/promises"
import { win32 } from "node:path"
import type { ProgramLocator } from "./programs"

const absolute = (s: string) =>
  /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(s)
const system = process.env.SystemRoot || "C:\\Windows"
export const systemPowerShell = win32.join(
  system,
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
)

// Only native executables can be passed to execFile without a command shell.
// Never treat relative PATH entries or drive-relative names as search roots.
export class WindowsProgramLocator implements ProgramLocator {
  constructor(
    private readonly path = process.env.PATH ?? "",
    private readonly extensions = process.env.PATHEXT || ".COM;.EXE",
  ) {}

  async locate(name: string, cwd?: string): Promise<string> {
    if (!name || /[\0\r\n]/.test(name)) return ""
    if (/^powershell(?:\.exe)?$/i.test(name)) name = systemPowerShell
    const explicit = absolute(name)
    if (!explicit && (/[\\/:]/.test(name) || name === "." || name === ".."))
      return ""
    const suffixes = /\.(exe|com)$/i.test(name)
      ? [""]
      : this.extensions
          .split(";")
          .filter((x) => /^\.(exe|com)$/i.test(x))
          .map((x) => x.toLowerCase())
    const dirs = explicit
      ? [""]
      : this.path
          .split(";")
          .map((x) => x.trim().replace(/^"|"$/g, ""))
          .filter((x) => absolute(x) && (!cwd || win32.relative(cwd, x) !== ""))
    for (const dir of dirs) {
      for (const suffix of suffixes) {
        const file = win32.normalize(win32.join(dir, name + suffix))
        try {
          const info = await fs.lstat(file)
          if (!info.isFile() && !info.isSymbolicLink()) continue
          // App Execution Aliases such as winget.exe reject stat but allow access.
          await fs.access(file, fs.constants.X_OK)
          return file
        } catch {
          /* try the next PATH entry */
        }
      }
    }
    return ""
  }
}

export const windowsPrograms = new WindowsProgramLocator()
export async function windowsExecutable(name: string, cwd?: string) {
  const file = await windowsPrograms.locate(name, cwd)
  if (!file)
    throw Error("找不到 Windows 可执行文件，请检查 PATH 或绝对路径：" + name)
  return file
}
