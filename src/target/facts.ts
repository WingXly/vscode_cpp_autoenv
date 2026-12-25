import type { Options } from "../model"
import type { HostEnvironment } from "../host/environment"

export type TargetKind = "native" | "cross" | "toolchain"

/**
 * Pure target facts derived from project options. They never come from the
 * client or the host package manager. Fields stay optional where the target
 * is unknown (for example a custom toolchain); each consumer decides how to
 * treat an unknown value. No Node or host runtime is imported here, so the
 * same rules can be shared with browser-side views.
 */
export type TargetFacts = {
  kind: TargetKind
  /** CMake target system currently implied by the options. */
  system?: "Linux"
  /** Target processor when known; native ELF verification uses the host arch. */
  arch?: string
  /** Cross-compilation triple as configured by the user. */
  triple?: string
  /** Compiler family known to the static CMake graph. */
  compilerId?: "GNU" | "Clang"
  /** vcpkg target triplet derived for the target, not the host. */
  vcpkgTriplet?: string
}

type TargetInput = Pick<
  Options,
  "targetEnv" | "targetTriple" | "compiler" | "vcpkgTriplet"
> & { targetEnv?: Options["targetEnv"] }

export function targetKind(o: TargetInput | undefined): TargetKind {
  const requested = o?.targetEnv ?? "native"
  return requested === "cross" || requested === "toolchain"
    ? requested
    : "native"
}

/**
 * Derive target facts from build options. A custom toolchain may select its
 * own system, architecture and compiler later, so those fields are omitted.
 */
export function targetFacts(
  o: TargetInput | undefined,
  host: Pick<HostEnvironment, "arch" | "defaultTriplet">,
): TargetFacts {
  const kind = targetKind(o)
  if (kind === "toolchain") {
    return {
      kind,
      vcpkgTriplet: vcpkgTargetTriplet(o),
    }
  }
  if (kind === "cross") {
    const triple = (o?.targetTriple ?? "").trim()
    return {
      kind,
      system: "Linux",
      arch: triple ? triple.split("-")[0] : undefined,
      triple: triple || undefined,
      compilerId: o?.compiler
        ? o.compiler === "Clang"
          ? "Clang"
          : "GNU"
        : undefined,
      vcpkgTriplet: vcpkgTargetTriplet(o),
    }
  }
  return {
    kind: "native",
    system: "Linux",
    arch: host.arch,
    compilerId: o?.compiler
      ? o.compiler === "Clang"
        ? "Clang"
        : "GNU"
      : undefined,
    vcpkgTriplet: vcpkgTargetTriplet(o, undefined, host.defaultTriplet),
  }
}

/**
 * Single selection rule for the vcpkg target triplet. Native builds use the
 * project's recorded native triplet (or an explicit fallback); cross and
 * custom-toolchain builds use the configured target triplet, never the host
 * override. No fallback means "unknown", which keeps browser callers honest.
 */
export function vcpkgTargetTriplet(
  o: TargetInput | undefined,
  dependencies?: { native?: string },
  fallback?: string,
): string | undefined {
  return targetKind(o) === "native"
    ? (dependencies?.native ?? fallback)
    : (o?.vcpkgTriplet ?? "").trim() || undefined
}

/**
 * Resolve the vcpkg host triplet. An explicit value from the actual CMake
 * cache wins, then the host environment recorded for the project, then the
 * host's own default. The target triplet never substitutes for this value.
 */
export function vcpkgHostTriplet(
  configured: string | undefined,
  dependencies: { host?: string } | undefined,
  host: Pick<HostEnvironment, "defaultTriplet">,
): string {
  return configured || dependencies?.host || host.defaultTriplet
}
