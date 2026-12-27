import { animate, fullMotion } from "./motion"

// Record disjoint sibling subtrees, including their CSS connectors. Never
// transform the clicked folder or an ancestor used for scroll anchoring.
export function captureBranches(button: HTMLElement) {
  const positions = new Map<Element, number>()
  if (!fullMotion()) return positions
  let branch = button.parentElement!
  while (branch.parentElement?.tagName === "LI") {
    const row = branch.parentElement
    const list = row.parentElement!
    for (const sibling of list.children) {
      if (sibling !== row)
        positions.set(sibling, sibling.getBoundingClientRect().top)
    }
    branch = list.parentElement!
    const parent = branch.firstElementChild!
    positions.set(parent, parent.getBoundingClientRect().top)
  }
  return positions
}

export function moveBranches(positions: Map<Element, number>, zoom: number) {
  const motions: Animation[] = []
  for (const [el, top] of positions) {
    if (!el.isConnected) continue
    const dy = (top - el.getBoundingClientRect().top) / zoom
    if (Math.abs(dy) < 1) continue
    const motion = animate(
      el,
      [{ translate: "0 " + dy + "px" }, { translate: "0 0" }],
      180,
    )
    if (motion) motions.push(motion)
  }
  return motions
}

export function openBranch(button: HTMLElement) {
  const list = button.nextElementSibling
  if (list?.tagName !== "UL") return
  return animate(
    list,
    [
      { opacity: 0, translate: "-8px 0" },
      { opacity: 1, translate: "0 0" },
    ],
    170,
    [{ opacity: 0 }, { opacity: 1 }],
  )
}

// A non-interactive visual copy leaves the real tree free to relayout immediately.
export function closeBranch(button: HTMLElement) {
  const list = button.nextElementSibling
  if (
    !(list instanceof HTMLUListElement) ||
    document.documentElement.dataset.motion === "off" ||
    list.querySelectorAll("li").length > 100
  )
    return
  const copy = list.cloneNode(true) as HTMLElement
  copy.inert = true
  copy.setAttribute("aria-hidden", "true")
  copy
    .querySelectorAll("[data-path]")
    .forEach((node) => node.removeAttribute("data-path"))
  Object.assign(copy.style, {
    position: "absolute",
    top: "50%",
    left: list.offsetLeft + "px",
    transform: "translateY(-50%)",
    margin: "0",
    width: list.offsetWidth + "px",
    pointerEvents: "none",
  })
  button.parentElement!.append(copy)
  const fade = animate(
    copy,
    [{ opacity: 1 }, { opacity: 0, translate: "-6px 0" }],
    110,
    [{ opacity: 1 }, { opacity: 0 }],
  )
  const remove = () => copy.remove()
  if (fade) fade.finished.then(remove, remove)
  else remove()
  return fade
}
