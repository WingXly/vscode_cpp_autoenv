/**
 * Guards for asynchronous host responses. A response may only reach the UI
 * while the same in-memory project is still active; request-numbered replies
 * additionally require the latest request. Project identity is deliberate:
 * a re-scan or switch creates a different object even for the same root.
 */
export function isActiveProject<T extends { root: string }>(
  current: T | undefined,
  expected: T | undefined,
): boolean {
  return !!current && current === expected
}

export function isLatestResponse<T extends { root: string }>(
  request: number,
  latest: number,
  current: T | undefined,
  expected: T | undefined,
  root: string,
): boolean {
  return (
    request === latest &&
    isActiveProject(current, expected) &&
    current!.root === root
  )
}
