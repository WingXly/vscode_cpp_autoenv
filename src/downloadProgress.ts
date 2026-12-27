import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"

type Download = { name: string; bytes: number; speed?: number; count: number }
export type Log = ((line: string) => void) & {
  write?: (chunk: string) => void
  progress?: (sample?: Download) => void
}

function amount(bytes: number) {
  if (bytes < 1024) return bytes + " B"
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KiB"
  return (bytes / 1048576).toFixed(1) + " MiB"
}

// .part files do not carry a content length. A moving block indicates activity,
// never a percentage. Reserve one terminal cell to avoid automatic wrapping.
export function downloadLine(data: Download, columns: number, frame?: number) {
  const width = columns - 1
  const size = amount(data.bytes)
  if (width < size.length) return ""
  const rate = data.speed === undefined ? "" : "  " + amount(data.speed) + "/s"
  const stats = width >= size.length + rate.length + 12 ? size + rate : size
  const extra = data.count > 1 ? " +" + (data.count - 1) : ""
  const n = Math.min(18, Math.floor(width / 4))
  const room = width - stats.length - n - 3
  if (room < 0) return stats
  const label = "vcpkg " + data.name
  const limit = room - extra.length - 1
  const name =
    limit < 6
      ? ""
      : (label.length <= limit ? label : label.slice(0, limit - 3) + "...") +
        extra +
        " "
  const range = n - 3
  if (frame === undefined || range < 1) return name + stats
  const left = Math.abs((frame % (2 * range)) - range)
  return (
    name +
    "[" +
    "-".repeat(left) +
    "\x1b[36m===\x1b[0m" +
    "-".repeat(range - left) +
    "] " +
    stats
  )
}

export function createTerminalLog(
  output: (chunk: string) => void,
  columns: () => number,
  motion: () => boolean,
) {
  let visible = false
  let lineStart = true
  let timer: ReturnType<typeof setInterval> | undefined
  let frame = 0
  const erase = "\r\x1b[2K"
  function write(chunk: string) {
    if (!chunk) return
    output((visible ? erase : "") + chunk)
    visible = false
    lineStart = chunk.endsWith("\n")
  }
  function progress(data?: Download) {
    clearInterval(timer)
    if (!data) {
      if (visible && columns()) output(erase)
      visible = false
      frame = 0
      return
    }
    const moving = motion()
    function paint() {
      if (!lineStart || !data) return
      const width = columns()
      if (!width) return
      const text = downloadLine(data, width, moving ? frame : undefined)
      if (data.speed !== 0) frame++
      if (text || visible) output(erase + text)
      visible = !!text
    }
    paint()
    if (moving && data.speed !== 0) timer = setInterval(paint, 100)
  }
  return Object.assign((line: string) => write(line + "\n"), {
    write,
    progress,
  })
}

export function downloadSample(
  files: Map<string, number>,
  last: Map<string, number>,
  elapsedMs: number,
): Download | undefined {
  let name = "",
    bytes = 0,
    growth = 0,
    largest = -1
  let measured = false
  for (const [file, size] of files) {
    const previous = last.get(file)
    const delta = previous === undefined ? 0 : Math.max(0, size - previous)
    if (previous !== undefined) measured = true
    bytes += size
    growth += delta
    if (delta > largest) {
      largest = delta
      name = file.replace(/(?:\.\d+)?\.part$/, "")
    }
  }
  if (!files.size) return
  const speed =
    measured && elapsedMs > 0
      ? Math.round((growth * 1000) / elapsedMs)
      : undefined
  return { name, bytes, speed, count: files.size }
}

// Poll the filesystem independently of the animation, including on Remote SSH.
export function watchDownloads(
  o: { vcpkg: string },
  log: Log,
  environment: Readonly<Record<string, string | undefined>>,
) {
  const dir = environment.VCPKG_DOWNLOADS || join(o.vcpkg, "downloads")
  let lastTime = Date.now()
  const start = lastTime
  let idleSince = start
  let last = new Map<string, number>()
  let active = true,
    checking = false,
    warned = false
  const timer = setInterval(async () => {
    if (checking || !active) return
    checking = true
    try {
      const names = (await readdir(dir).catch(() => [] as string[]))
        .filter((name) => /^[\w.+-]+\.part$/.test(name))
        .slice(-50)
      const files = new Map<string, number>()
      for (const file of names) {
        if (!active) return
        const info = await stat(join(dir, file)).catch(() => null)
        if (info?.isFile() && info.mtimeMs >= start) files.set(file, info.size)
      }
      if (!active) return
      const now = Date.now()
      const sample = downloadSample(files, last, now - lastTime)
      if (sample || last.size) log.progress?.(sample)
      if (sample) idleSince = now
      if (!sample && !warned && now - idleSince >= 60000) {
        log(
          "配置中 · 请查看 CMake Tools 输出，检查构建进度或其他 vcpkg 进程是否占用锁",
        )
        warned = true
      }
      last = files
      lastTime = now
    } finally {
      checking = false
    }
  }, 1000)
  return () => {
    active = false
    clearInterval(timer)
    log.progress?.()
  }
}
