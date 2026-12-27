import { systemPowerShell } from "./windowsPrograms"

/**
 * Interactive terminal adapter. It builds the shell invocation and
 * close-success predicate only; VS Code owns the terminal lifecycle and the
 * caller still performs confirmation, preview and post-close checks.
 */
export type InteractiveLaunch = {
  shellPath: string
  shellArgs: string[]
}

export function commandDisplay(parts: string[]): string {
  return parts
    .map((a) => (/^[\w.+/-]+$/.test(a) ? a : JSON.stringify(a)))
    .join(" ")
}

/** APT commands require a dry-run preview before confirmation. */
export function aptSimulation(
  parts: string[],
): { action: string; name: string } | undefined {
  return parts[1] === "apt-get"
    ? { action: parts[2] ?? "", name: parts[3] ?? "" }
    : undefined
}

export function interactiveShell(
  parts: string[],
  closeOnSuccess: boolean,
): InteractiveLaunch {
  return {
    shellPath: "/bin/bash",
    shellArgs: [
      "-c",
      ' "$@"; rc=$?; echo; echo "exit $rc"; ' +
        (closeOnSuccess ? 'if [ "$rc" = 0 ]; then exit 0; fi; ' : "") +
        'read -rp "Enter to close"; exit "$rc"',
      "cpp-plus",
      ...parts,
    ],
  }
}

// PowerShell 5.1 loses empty arguments and trailing backslashes when invoking
// native programs. Pass a command line using the Windows C runtime rules.
function nativeArgument(arg: string) {
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"'
}

export function windowsShell(
  parts: string[],
  closeOnSuccess = false,
): InteractiveLaunch {
  const [file, ...args] = parts
  const literal = (arg: string) =>
    "[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" +
    Buffer.from(arg, "utf16le").toString("base64") +
    "'))"
  const bootstrap = /[\\/]bootstrap-vcpkg\.bat$/i.test(file)
  if (bootstrap && (args.length !== 1 || args[0] !== "-disableMetrics"))
    throw Error("vcpkg 初始化参数无效")
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    "$exe=" + literal(file),
    bootstrap
      ? "& $exe -disableMetrics; $rc=$LASTEXITCODE"
      : "$info=New-Object System.Diagnostics.ProcessStartInfo; $info.UseShellExecute=$false; " +
        "$info.FileName=$exe; $info.Arguments=" +
        literal(args.map(nativeArgument).join(" ")) +
        "; $p=[Diagnostics.Process]::Start($info); $p.WaitForExit(); $rc=$p.ExitCode",
    closeOnSuccess ? "if ($rc -eq 0) { exit 0 }" : "",
    "Read-Host 'Enter to close'; exit $rc",
  ]
    .filter(Boolean)
    .join("; ")
  return {
    shellPath: systemPowerShell,
    shellArgs: [
      "-NoProfile",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
  }
}

/** Only a successful exit in a still-trusted, still-open workspace may continue. */
export function terminalSucceeded(
  exitCode: number | undefined,
  trusted: boolean,
  rootStillOpen: boolean,
): boolean {
  return exitCode === 0 && trusted && rootStillOpen
}
