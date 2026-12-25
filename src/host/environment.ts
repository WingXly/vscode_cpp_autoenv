import { homedir } from "node:os"

/** Host operating systems currently recognised by the workspace host. */
export type HostOs = "linux" | "windows" | "macos" | "other"

/**
 * Facts about the extension host process. They describe the machine that
 * reads/writes workspace files and launches host tools, never the VS Code
 * client or the build target.
 */
export type HostEnvironment = {
  os: HostOs
  arch: string
  remoteName?: string
  home: string
  env: Readonly<Record<string, string | undefined>>
  /** Default vcpkg target triplet for a native build on this host. */
  defaultTriplet: string
  /** vcpkg host triplet, which can be overridden independently of the target. */
  hostTriplet: string
}

export function hostOs(platform: string): HostOs {
  return platform === "linux"
    ? "linux"
    : platform === "win32"
      ? "windows"
      : platform === "darwin"
        ? "macos"
        : "other"
}

/**
 * Only Linux hosts are admitted by the current product. Keeping this mapping
 * in one place lets new host adapters replace it without changing entry gates.
 */
export function defaultTripletFor(arch: string): string {
  return (arch === "ia32" ? "x86" : arch) + "-linux"
}

export function isLinuxHost(host: Pick<HostEnvironment, "os">): boolean {
  return host.os === "linux"
}

/** Snapshot the host facts once when the extension is assembled. */
export function currentHost(
  remoteName?: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  overrides: Partial<Pick<HostEnvironment, "os" | "arch" | "home">> = {},
): HostEnvironment {
  const arch = overrides.arch ?? process.arch
  const defaultTriplet = defaultTripletFor(arch)
  return {
    os: overrides.os ?? hostOs(process.platform),
    arch,
    remoteName,
    home: overrides.home ?? homedir(),
    env: environment,
    defaultTriplet,
    hostTriplet: environment.VCPKG_DEFAULT_HOST_TRIPLET || defaultTriplet,
  }
}

/** Pure predicate for the host gate; trust/workspace membership stay per-operation. */
export function hostAllowsWorkspaceOperations(
  host: Pick<HostEnvironment, "os">,
): boolean {
  return isLinuxHost(host)
}
