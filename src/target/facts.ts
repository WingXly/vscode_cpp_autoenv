import type { Options, DependencyEnvironment } from "../model"
import type { HostEnvironment } from "../host/environment"

type Triplets = Partial<
  Pick<DependencyEnvironment, "native" | "compilerTriplets">
>

export function isWindowsTriple(triple: string) {
  return /mingw|windows|win32|msvc|cygwin/i.test(triple)
}

export function compilerTriplet(o: TargetInput, dependencies?: Triplets) {
  const triplets = dependencies?.compilerTriplets
  if (!triplets) return
  const bins =
    o.compiler === "GCC"
      ? ["gcc", "g++"]
      : o.compiler === "Clang"
        ? ["clang", "clang++"]
        : o.compiler === "MSVC"
          ? ["cl"]
          : [o.cc, o.cxx]
  for (const bin of bins)
    if (bin && Object.hasOwn(triplets, bin)) return triplets[bin]
}

export function usesMsvcAbi(o: TargetInput, dependencies?: Triplets) {
  return (
    o.compiler === "MSVC" ||
    (o.compiler === "Custom" &&
      /(?:^|[\\/])(?:clang-cl|cl)(?:\.exe)?$/i.test(o.cc ?? "")) ||
    /-windows(?:-|$)/.test(compilerTriplet(o, dependencies) ?? "")
  )
}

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
  system?: "Linux" | "Windows"
  /** Target processor when known; native ELF verification uses the host arch. */
  arch?: string
  /** Cross-compilation triple as configured by the user. */
  triple?: string
  /** Compiler family known to the static CMake graph. */
  compilerId?: "GNU" | "Clang" | "MSVC"
  /** vcpkg target triplet derived for the target, not the host. */
  vcpkgTriplet?: string
}

type TargetInput = Pick<
  Options,
  "targetEnv" | "targetTriple" | "compiler" | "vcpkgTriplet"
> &
  Partial<Pick<Options, "cc" | "cxx">>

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
  host: Pick<HostEnvironment, "arch" | "defaultTriplet"> &
    Partial<Pick<HostEnvironment, "os">> &
    Triplets,
  dependencies: Triplets = host,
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
      system: isWindowsTriple(triple) ? "Windows" : "Linux",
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
  const triplet = o && compilerTriplet(o, dependencies)
  return {
    kind: "native",
    system: host.os === "windows" ? "Windows" : "Linux",
    arch: triplet?.split("-")[0] ?? host.arch,
    compilerId:
      o?.compiler === "Custom" && host.os === "windows"
        ? /clang/i.test(o.cc ?? o.cxx ?? "")
          ? "Clang"
          : triplet?.includes("mingw")
            ? "GNU"
            : undefined
        : o?.compiler === "MSVC"
          ? "MSVC"
          : o?.compiler
            ? o.compiler === "Clang"
              ? "Clang"
              : "GNU"
            : undefined,
    vcpkgTriplet: vcpkgTargetTriplet(o, dependencies, host.defaultTriplet),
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
  dependencies?: Triplets,
  fallback?: string,
): string | undefined {
  if (targetKind(o) !== "native")
    return (o?.vcpkgTriplet ?? "").trim() || undefined
  return (
    (o && compilerTriplet(o, dependencies)) ?? dependencies?.native ?? fallback
  )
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
