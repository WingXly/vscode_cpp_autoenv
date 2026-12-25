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

export function assertFileAuthorization(
  trusted: boolean,
  rootStillOpen: boolean,
  owned: readonly string[],
  file: string,
): void {
  if (!trusted || !rootStillOpen || !owned.includes(file))
    throw Error("文件授权已变化")
}
