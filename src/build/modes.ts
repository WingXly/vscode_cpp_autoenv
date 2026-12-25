/** Single authoritative list of supported build modes. */
export const MODE_IDS = ["CMake", "Make", "Direct", "Active", "Manual"] as const
export type ModeId = (typeof MODE_IDS)[number]

/** How the mode turns project options into files/tasks. */
export type ModePlanKind = "manual" | "cmake" | "direct" | "active" | "make"

/** Which shared preflight checks apply before files are written. */
export type ModePreflightKind = "none" | "safe" | "cmake" | "make"

/** What happens after files are committed. */
export type ModeApplyKind = "manual" | "cmake" | "make" | "databaseOnly"

/** How build artifacts are produced and checked during verify. */
export type ModeVerifyKind = "manual" | "cmake" | "make" | "direct"

export type ModeStrategy = {
  readonly id: ModeId
  /** CMake-specific project features (graph, presets, dependencies, ELF checks). */
  readonly cmake: boolean
  readonly plan: ModePlanKind
  readonly preflight: ModePreflightKind
  readonly apply: ModeApplyKind
  readonly verify: ModeVerifyKind
  /** Direct/Active verification entry selection; omitted for other modes. */
  readonly verifyEntries?: "single" | "all"
}

/**
 * One row per build mode. Keeping the differences in a strategy table avoids
 * a platform x mode x compiler hierarchy: platform facts live in host/target
 * modules and tool adapters; this table only selects build-mode behaviour.
 */
const strategies: Record<ModeId, ModeStrategy> = {
  CMake: {
    id: "CMake",
    cmake: true,
    plan: "cmake",
    preflight: "cmake",
    apply: "cmake",
    verify: "cmake",
  },
  Make: {
    id: "Make",
    cmake: false,
    plan: "make",
    preflight: "make",
    apply: "make",
    verify: "make",
  },
  Direct: {
    id: "Direct",
    cmake: false,
    plan: "direct",
    preflight: "safe",
    apply: "databaseOnly",
    verify: "direct",
    verifyEntries: "single",
  },
  Active: {
    id: "Active",
    cmake: false,
    plan: "active",
    preflight: "safe",
    apply: "databaseOnly",
    verify: "direct",
    verifyEntries: "all",
  },
  Manual: {
    id: "Manual",
    cmake: false,
    plan: "manual",
    preflight: "none",
    apply: "manual",
    verify: "manual",
  },
}

export function modeStrategy(mode: ModeId): ModeStrategy {
  const strategy = Object.hasOwn(strategies, mode)
    ? strategies[mode]
    : undefined
  if (!strategy) throw Error("未知构建模式 " + mode)
  return strategy
}

export function isModeId(value: unknown): value is ModeId {
  return typeof value === "string" && Object.hasOwn(strategies, value)
}

export function assertNever(value: never): never {
  throw Error("未处理的构建模式策略 " + String(value))
}

/** Ordered matrix kept public for the mode regression tests. */
export function allModeStrategies(): readonly ModeStrategy[] {
  return Object.values(strategies)
}
