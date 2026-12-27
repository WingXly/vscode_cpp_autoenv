import { isAbsolute, relative, sep } from "node:path"

/** Compare native paths, including CMake's forward slashes and VS Code's drive letter casing. */
export function sameHostPath(left: string | undefined, right: string) {
  return !!left && !!right && relative(left, right) === ""
}

/**
 * Lexically identify a host path relative to the workspace root.
 *
 * On Windows the result uses POSIX separators so it can be compared with
 * graph paths. On POSIX hosts a backslash is a legal filename character and
 * is preserved: converting it would silently create a different path.
 * The root itself is "", and paths outside the root are undefined. This is an
 * identity check only: it does not resolve symlinks and is never write
 * authorisation (writes still go through io.safe and commit prechecks).
 */
export function projectRelative(root: string, full: string): string | undefined {
  const rel = relative(root, full)
  if (rel === "") return ""
  if (isAbsolute(rel)) return undefined
  const normalized = sep === "\\" ? rel.replace(/\\/g, "/") : rel
  if (normalized === ".." || normalized.startsWith("../")) return undefined
  return normalized
}
