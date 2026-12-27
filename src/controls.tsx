import React, { useId, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { animate } from "./motion"

type PickerProps = {
  display?: React.ReactNode
  label: string
  value: string
  items: (string | string[])[]
  disabled?: boolean
  onChange: (value: string) => void
}

// Keep focus on the trigger. Render in the same document (inside the active
// modal, if any) so opening a list never creates a native popup surface.
export function Picker({
  display,
  label,
  value,
  items,
  disabled,
  onChange,
}: PickerProps) {
  const options = items.map((item) =>
    typeof item === "string" ? [item, item] : item,
  )
  const selected = options.findIndex(([key]) => key === value)
  const text = options[selected]?.[1] ?? value
  const button = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const id = useId()
  const [active, point] = useState(-1)
  const open = active >= 0 && !disabled && options.length > 0
  const cursor = Math.min(active, options.length - 1)
  const typed = useRef({ at: 0, prefix: "" })
  function close() {
    point(-1)
    typed.current.prefix = ""
  }
  function choose(index: number) {
    close()
    if (index !== selected && options[index]) onChange(options[index][0])
  }

  useLayoutEffect(() => {
    if (!open) return
    const anchor = button.current!,
      menu = list.current!
    function position() {
      const r = anchor.getBoundingClientRect()
      const width = document.documentElement.clientWidth
      const height = window.innerHeight
      if (
        anchor.matches(":disabled") ||
        !r.width ||
        r.bottom < 0 ||
        r.top > height
      ) {
        close()
        return
      }
      const gap = 5,
        edge = 8
      menu.style.maxWidth = Math.max(0, width - edge * 2) + "px"
      menu.style.minWidth = Math.min(r.width, width - edge * 2) + "px"
      const above = r.top - edge - gap,
        below = height - r.bottom - edge - gap
      const up = below < Math.min(menu.scrollHeight + 2, 320) && above > below
      menu.style.setProperty("--offset", up ? "var(--menu-offset, 0px)" : "calc(-1 * var(--menu-offset, 0px))")
      menu.style.maxHeight =
        Math.max(0, Math.min(320, up ? above : below)) + "px"
      menu.style.left =
        Math.max(edge, Math.min(r.left, width - edge - menu.offsetWidth)) + "px"
      menu.style.top =
        (up ? r.top - gap - menu.offsetHeight : r.bottom + gap) + "px"
    }
    function outside(event: PointerEvent) {
      const node = event.target as Node
      if (!anchor.contains(node) && !menu.contains(node)) close()
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(anchor)
    observer.observe(menu)
    document.addEventListener("pointerdown", outside, true)
    window.addEventListener("resize", position)
    window.addEventListener("scroll", position, true)
    window.addEventListener("blur", close)
    return () => {
      observer.disconnect()
      document.removeEventListener("pointerdown", outside, true)
      window.removeEventListener("resize", position)
      window.removeEventListener("scroll", position, true)
      window.removeEventListener("blur", close)
    }
  }, [open])
  useLayoutEffect(() => {
    if (open)
      list.current?.children[cursor]?.scrollIntoView({ block: "nearest" })
  }, [open, cursor])

  function keyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey) return
    const last = options.length - 1
    const start = Math.max(0, selected)
    switch (e.key) {
      case "Tab":
        close()
        return
      case "Escape":
        if (!open) return
        close()
        break
      case " ":
      case "Enter":
        if (open) choose(cursor)
        else point(start)
        break
      case "ArrowUp":
        point(open ? Math.max(0, cursor - 1) : start)
        break
      case "ArrowDown":
        point(open ? Math.min(last, cursor + 1) : start)
        break
      case "Home":
        point(0)
        break
      case "End":
        point(last)
        break
      default: {
        if (e.key.length !== 1 || e.altKey) return
        const now = Date.now()
        const prefix =
          (now - typed.current.at < 700 ? typed.current.prefix : "") +
          e.key.toLowerCase()
        typed.current = { at: now, prefix }
        const match = options.findIndex(([, s]) =>
          s.toLowerCase().startsWith(prefix),
        )
        if (match >= 0) point(match)
      }
    }
    e.preventDefault()
    e.stopPropagation()
  }
  return (
    <>
      <button
        type="button"
        className="picker"
        ref={button}
        role="combobox"
        aria-label={label}
        title={text}
        disabled={disabled || !options.length}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-activedescendant={open ? id + "-" + cursor : undefined}
        onBlur={close}
        onKeyDown={keyDown}
        onClick={() => (open ? close() : point(Math.max(0, selected)))}
      >
        <span className="picker-text">{display ?? text}</span>
        <i aria-hidden className="codicon codicon-chevron-down" />
      </button>
      {open &&
        createPortal(
          <div
            id={id}
            ref={list}
            role="listbox"
            aria-label={label}
            className="picker-menu"
            onMouseDown={(e) => e.preventDefault()}
          >
            {options.map(([key, caption], i) => (
              <div
                key={key}
                role="option"
                id={id + "-" + i}
                aria-selected={i === selected}
                className={i === cursor ? "current" : ""}
                onMouseMove={() => point(i)}
                onClick={() => choose(i)}
              >
                <i
                  aria-hidden
                  className={i === selected ? "codicon codicon-check" : ""}
                />
                {caption}
              </div>
            ))}
          </div>,
          button.current!.closest("dialog") ?? document.body,
        )}
    </>
  )
}

export function dismissModal(trigger: HTMLElement, close: () => void) {
  const dialog = trigger.closest("dialog")
  if (!dialog) return close()
  if (dialog.dataset.closing) return
  const exit = animate(dialog,
    [{ opacity: 1, scale: 1 }, { opacity: 0, scale: .98 }], 130,
    [{ opacity: 1 }, { opacity: 0 }])
  if (!exit) return close()
  dialog.dataset.closing = "true"
  dialog.inert = true
  const finish = () => {
    if (dialog.isConnected) close()
  }
  exit.finished.then(finish, finish)
}

export function Modal({
  title,
  onDismiss,
  children,
}: {
  title: string
  onDismiss: () => void
  children: React.ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      className="project-modal"
      ref={dialog}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        dismissModal(e.currentTarget, onDismiss)
      }}
    >
      <div className="row modal-heading">
        <h2 id={id}>{title}</h2>
        <span className="spacer" />
        <button aria-label="关闭" type="button" onClick={(e) => dismissModal(e.currentTarget, onDismiss)}>
          <i className="codicon codicon-close" />
        </button>
      </div>
      {children}
    </dialog>
  )
}
