import { isAbsolute, relative } from "node:path"

/**
 * Lexically identify a host path relative to the workspace root.
 *
 * The result uses POSIX separators so it can be compared with graph paths.
 * The root itself is "", and paths outside the root are undefined. This is an
 * identity check only: it does not resolve symlinks and is never write
 * authorisation (writes still go through io.safe and commit prechecks).
 */
export function projectRelative(root: string, full: string): string | undefined {
  const rel = relative(root, full)
  if (rel === "") return ""
  if (isAbsolute(rel)) return undefined
  const normalized = rel.replace(/\\/g, "/")
  if (normalized === ".." || normalized.startsWith("../")) return undefined
  return normalized
}
