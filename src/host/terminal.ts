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

/** Pass native arguments as PowerShell literals, including spaces and apostrophes. */
export function windowsShell(
  parts: string[],
  closeOnSuccess = false,
): InteractiveLaunch {
  const command = parts
    .map((arg) => "'" + arg.replace(/'/g, "''") + "'")
    .join(" ")
  return {
    shellPath: "powershell.exe",
    shellArgs: [
      "-NoProfile",
      "-Command",
      "$ErrorActionPreference='Stop'; & " +
        command +
        "; $rc=$LASTEXITCODE; " +
        (closeOnSuccess ? "if ($rc -eq 0) { exit 0 }; " : "") +
        "Read-Host 'Enter to close'; exit $rc",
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
