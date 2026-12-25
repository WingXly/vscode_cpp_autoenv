import type { CmakeModel } from "../cmake"
import type { Options, Project } from "../model"
import { preferenceKeys, scopeFor, type Scope } from "../scope"
import { modeStrategy } from "../build/modes"

export type RequestKind = "preview" | "validate" | "apply"

export type RequestDraft = {
  options: Options
  cmake?: CmakeModel
}

export type RequestDecision = {
  kind: RequestKind
  /** Effective options; preview/validate in Manual drop stale build drafts. */
  options: Options
  /** Scope implied by the draft, used by preview and as the execution input. */
  requested: Scope
  /** Scope actually executed for validate/apply. */
  execution: Scope
  pendingConfigure: boolean
}

/**
 * Strip stale build/dependency drafts when working in Manual mode. Shared by
 * all non-apply messages so the sidebar, search and preview see the same
 * effective options as the old entry gate.
 */
export function manualDraftOptions(p: Project, options: Options): Options {
  if (modeStrategy(options.mode).plan !== "manual") return options
  const preferences = Object.fromEntries(
    preferenceKeys.map((key) => [key, options[key]]),
  ) as Partial<Options>
  return { ...p.options, ...preferences, mode: options.mode }
}

/**
 * Interpret a preview/validate/apply request without touching files or state.
 * Preview is display-only; apply is the explicit environment-restore entry,
 * so only apply promotes none/settings to configure. Validate promotes a
 * pending configuration to full and otherwise executes the requested scope.
 */
export function decideRequest(
  kind: RequestKind,
  p: Project,
  draft: RequestDraft,
): RequestDecision {
  let options = draft.options
  if (kind === "preview" || kind === "validate")
    options = manualDraftOptions(p, options)
  const requested = scopeFor(p, options, draft.cmake)
  const pendingConfigure =
    kind === "validate" &&
    requested === "none" &&
    !!p.managed &&
    !!p.needsConfigure
  const execution =
    kind === "apply" && (requested === "none" || requested === "settings")
      ? "configure"
      : pendingConfigure
        ? "full"
        : requested
  return { kind, options, requested, execution, pendingConfigure }
}

/** Preview plans its requested scope; validate/apply plan the executed scope. */
export function planScope(decision: RequestDecision): Scope {
  return decision.kind === "preview" ? decision.requested : decision.execution
}

/**
 * The standalone verify command re-applies when an already managed/built
 * project is waiting for configuration; otherwise it only verifies.
 */
export function verifyRequiresFull(
  p: Pick<Project, "managed" | "buildReady" | "needsConfigure">,
): boolean {
  return (!!p.managed || !!p.buildReady) && !!p.needsConfigure
}
