import { windowsExecutable } from "./windowsPrograms"
import { execFile } from "node:child_process"

// Windows compilers can emit Simplified Chinese diagnostics in CP936 even
// under LC_ALL=C. Prefer UTF-8, using the legacy decoder only for invalid UTF-8.
export function decodeOutput(
  bytes: Buffer,
  windows = process.platform === "win32",
) {
  if (!windows) return bytes.toString("utf8")
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder("gb18030").decode(bytes)
  }
}

function streamOutput(
  stream: NodeJS.ReadableStream,
  write: (chunk: string) => void,
) {
  if (process.platform !== "win32") {
    stream.setEncoding("utf8")
    stream.on("data", write)
    return
  }
  let pending = Buffer.alloc(0)
  stream.on("data", (chunk: Buffer) => {
    const bytes = Buffer.concat([pending, chunk])
    const end = Math.max(bytes.lastIndexOf(10), bytes.lastIndexOf(13)) + 1
    if (end) write(decodeOutput(bytes.subarray(0, end)))
    pending = bytes.subarray(end)
  })
  stream.on("end", () => {
    if (pending.length) write(decodeOutput(pending))
  })
}

/** A non-interactive host command invocation with argv preserved. */
export type ProcessRunner = (
  cwd: string,
  file: string,
  args: string[],
  timeout?: number,
  environment?: Record<string, string>,
  write?: (chunk: string) => void,
) => Promise<string>

export type RawProcessResult = {
  stdout: string
  stderr: string
  error?: NodeJS.ErrnoException & {
    killed?: boolean
    signal?: NodeJS.Signals | null
  }
}

/**
 * Host process adapter. Commands always run without a shell, inherit
 * the host environment, force a stable locale and expose argv unchanged.
 */
export async function run(
  cwd: string,
  file: string,
  args: string[],
  timeout = 120000,
  environment: Record<string, string> = {},
  write?: (chunk: string) => void,
): Promise<string> {
  if (process.platform === "win32") file = await windowsExecutable(file, cwd)
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        windowsHide: true,
        cwd,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "buffer",
        env: {
          ...process.env,
          LC_ALL: "C",
          VCPKG_DISABLE_METRICS: "1",
          ...environment,
        },
      },
      (err, stdoutBytes, stderrBytes) => {
        const out = decodeOutput(stdoutBytes),
          stderr = decodeOutput(stderrBytes)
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
      if (child.stdout) streamOutput(child.stdout, write)
      if (child.stderr) streamOutput(child.stderr, write)
    }
    child.stdin?.end()
  })
}

/**
 * Low-level structured execution for probes that must distinguish timeout,
 * exit failure and permission errors instead of receiving a formatted string.
 * Callers retain their own state classification.
 */
export async function execRaw(
  file: string,
  args: string[],
  options: {
    timeout?: number
    killSignal?: NodeJS.Signals | number
    env?: NodeJS.ProcessEnv
  } = {},
): Promise<RawProcessResult> {
  if (process.platform === "win32") {
    try {
      file = await windowsExecutable(file)
    } catch (error) {
      return { error: error as NodeJS.ErrnoException, stdout: "", stderr: "" }
    }
  }
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { windowsHide: true, ...options, encoding: "buffer" },
      (error, stdout, stderr) => {
        resolve({
          stdout: decodeOutput(stdout),
          stderr: decodeOutput(stderr),
          error: (error ?? undefined) as RawProcessResult["error"],
        })
      },
    )
  })
}

/** Default process adapter used by non-interactive callers. */
export const hostProcess: ProcessRunner = run
