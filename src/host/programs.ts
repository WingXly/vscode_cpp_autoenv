import { promises as fs } from "node:fs"
import { isAbsolute, join } from "node:path"
import { run as runProcess } from "./process"

/** Executes one host command without a shell. */
export type ProgramRunner = (
  cwd: string,
  file: string,
  args: string[],
) => Promise<string>

/**
 * Resolves a command name to the path selected by the host environment.
 *
 * An empty string means the command could not be located. Callers keep their
 * own policy for a missing compiler (for example skipping a driver or raising
 * a configuration error).
 */
export interface ProgramLocator {
  locate(name: string, cwd: string): Promise<string>
}

/**
 * Linux host adapter: ask `which` and keep the first reported path.
 *
 * Path identity (for example `realpath`) and absolute/relative project path
 * rules stay with the callers because their semantics differ.
 */
export class WhichProgramLocator implements ProgramLocator {
  constructor(private readonly run: ProgramRunner = runProcess) {}

  async locate(name: string, cwd: string): Promise<string> {
    const output = await this.run(cwd, "which", [name]).catch(() => "")
    return output.trim().split(/\r?\n/)[0] || ""
  }
}

/** Search absolute PATH entries without implicitly looking in the workspace. */
export class WindowsProgramLocator implements ProgramLocator {
  constructor(private readonly path = process.env.PATH ?? "") {}

  async locate(name: string): Promise<string> {
    const exe = /\.exe$/i.test(name) ? name : name + ".exe"
    const paths = isAbsolute(exe)
      ? [exe]
      : this.path
          .split(";")
          .map((entry) => entry.trim().replace(/^"|"$/g, ""))
          .filter(isAbsolute)
          .map((dir) => join(dir, exe))
    for (const file of paths)
      if ((await fs.stat(file).catch(() => undefined))?.isFile()) return file
    return ""
  }
}

export const hostPrograms: ProgramLocator =
  process.platform === "win32"
    ? new WindowsProgramLocator()
    : new WhichProgramLocator()
