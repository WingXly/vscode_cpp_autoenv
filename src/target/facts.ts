import type { Options } from "../model"
import { currentHost, type HostEnvironment } from "../host/environment"

export type TargetKind = "native" | "cross" | "toolchain"

/**
 * Pure target facts derived from project options. They never come from the
 * client or the host package manager. Fields stay optional where the target
 * is unknown (for example a custom toolchain); each consumer decides how to
 * treat an unknown value.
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

/**
 * Derive target facts from build options. A custom toolchain may select its
 * own system, architecture and compiler later, so those fields are omitted.
 */
export function targetFacts(
  o: TargetInput | undefined,
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> = currentHost(),
): TargetFacts {
  const requested = o?.targetEnv ?? "native"
  const kind: TargetKind =
    requested === "cross" || requested === "toolchain" ? requested : "native"
  if (kind === "toolchain") {
    return {
      kind,
      vcpkgTriplet: (o?.vcpkgTriplet ?? "").trim() || undefined,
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
      vcpkgTriplet: (o?.vcpkgTriplet ?? "").trim() || undefined,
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
    vcpkgTriplet: host.defaultTriplet,
  }
}

/** Resolve the vcpkg target triplet for a project, preserving native overrides. */
export function vcpkgTargetTriplet(
  target: Pick<TargetFacts, "kind" | "vcpkgTriplet">,
  dependencies?: { native?: string },
): string | undefined {
  return target.kind === "native"
    ? (dependencies?.native ?? target.vcpkgTriplet)
    : target.vcpkgTriplet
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
