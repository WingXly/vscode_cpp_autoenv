import type { HostEventMap } from "./messages"

type Settings = HostEventMap["motion"]
export function resolveMotion({ mode, speed }: Settings, reduced: boolean) {
  return {
    mode: mode === "auto" ? (reduced ? "off" : "full") : mode,
    rate: speed === "fast" ? 0.65 : speed === "slow" ? 1.4 : 1,
  }
}

let settings: Settings = { mode: "auto", speed: "normal" }
let current = resolveMotion(settings, false)

export function configureMotion(next: Settings) {
  settings = next
  const reduced =
    document.body.classList.contains("vscode-reduce-motion") ||
    matchMedia("(prefers-reduced-motion: reduce)").matches
  const resolved = resolveMotion(settings, reduced)
  if (current.mode !== resolved.mode) {
    // Dropping a transition rule does not stop an in-flight CSS transition
    // when the computed property reverts to "all". Stop those as well.
    for (const animation of document.getAnimations()) animation.cancel()
  }
  current = resolved
  const root = document.documentElement
  root.dataset.motion = current.mode
  root.style.setProperty("--duration-factor", String(current.rate))
}

export function watchMotion() {
  const update = () => configureMotion(settings)
  const observer = new MutationObserver(update)
  observer.observe(document.body, { attributeFilter: ["class"] })
  const query = matchMedia("(prefers-reduced-motion: reduce)")
  query.addEventListener("change", update)
  update()
  return () => {
    observer.disconnect()
    query.removeEventListener("change", update)
  }
}

export const fullMotion = () => current.mode === "full"

export function animate(
  el: Element,
  frames: Keyframe[],
  ms: number,
  light?: Keyframe[],
) {
  const steps = fullMotion() ? frames : light
  if (current.mode === "off" || !steps) return
  return el.animate(steps, {
    duration: ms * current.rate,
    easing: "cubic-bezier(.2,.75,.25,1)",
  })
}

export function reveal(el: Element) {
  const fade = [{ opacity: 0 }, { opacity: 1 }]
  return animate(
    el,
    [
      { opacity: 0, translate: "0 4px" },
      { opacity: 1, translate: "0 0" },
    ],
    180,
    fade,
  )
}

export function flash(el: Element, color = "var(--hover)") {
  const frames = [{ backgroundColor: color }, {}]
  return animate(el, frames, 700, frames)
}
