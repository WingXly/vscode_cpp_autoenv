import { lstat, realpath } from "node:fs/promises"
import { basename, join, relative } from "node:path"

/**
 * Per-operation write guard checks. Trust, workspace membership and file
 * authorisation must be re-read from the adapter at the moment they matter;
 * callers pass current values rather than caching them in project state.
 */

export function assertWorkspaceAccess(
  trusted: boolean,
  rootStillOpen: boolean,
  message = "工作区或信任状态已变化，已取消操作",
): void {
  if (!trusted || !rootStillOpen) throw Error(message)
}

// Batch selection only enumerates direct, non-symlink children. Recheck after
// the picker and at each write, since the selected directory may be replaced.
export async function assertBatchChild(parent: string, child: string) {
  const name = basename(child)
  const [base, actual, info] = await Promise.all([
    realpath(parent),
    realpath(child),
    lstat(child),
  ])
  if (
    !name || relative(parent, child) !== name ||
    !info.isDirectory() || info.isSymbolicLink() ||
    relative(join(base, name), actual) !== ""
  )
    throw Error("子项目已不属于所选工作区，已取消操作")
}

export function assertFileAuthorization(
  trusted: boolean,
  rootStillOpen: boolean,
  owned: readonly string[],
  file: string,
): void {
  if (!trusted || !rootStillOpen || !owned.includes(file))
    throw Error("文件授权已变化")
}
