import { execFile } from "node:child_process"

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
        windowsHide: true,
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

/**
 * Low-level structured execution for probes that must distinguish timeout,
 * exit failure and permission errors instead of receiving a formatted string.
 * Callers retain their own state classification.
 */
export function execRaw(
  file: string,
  args: string[],
  options: {
    timeout?: number
    killSignal?: NodeJS.Signals | number
    env?: NodeJS.ProcessEnv
  } = {},
): Promise<RawProcessResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { windowsHide: true, ...options, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({
          stdout,
          stderr,
          error: (error ?? undefined) as RawProcessResult["error"],
        })
      },
    )
  })
}

/** Default process adapter used by non-interactive callers. */
export const hostProcess: ProcessRunner = run
