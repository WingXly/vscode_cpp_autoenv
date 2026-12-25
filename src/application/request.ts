import type { CmakeModel } from "../cmake"
import type { Options, Project } from "../model"
import { preferenceKeys, scopeFor, type Scope } from "../scope"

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
  if ((kind === "preview" || kind === "validate") && options.mode === "Manual") {
    // Never persist a stale build or dependency draft when disabling management.
    const preferences = Object.fromEntries(
      preferenceKeys.map((key) => [key, options[key]]),
    ) as Partial<Options>
    options = { ...p.options, ...preferences, mode: options.mode }
  }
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
