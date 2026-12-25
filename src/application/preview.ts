import type { Change } from "../io"
import { join } from "node:path"

/** Pure preview guards shared by the preview/apply command adapter. */

export function assertPreviewSelection(
  preview: Change[],
  omitted: ReadonlySet<string>,
): void {
  if (omitted.size && !preview.some((c) => !omitted.has(c.file)))
    throw Error("请重新预览并至少保留一项更改")
}

/**
 * Compare the files shown in the last preview with the disk before applying.
 * Returns the first file changed externally, so the caller can clear its
 * preview and report the same error as before.
 */
export async function stalePreviewFile(
  root: string,
  preview: Change[],
  omitted: ReadonlySet<string>,
  readText: (file: string) => Promise<string | null>,
): Promise<string | undefined> {
  for (const change of preview.filter((c) => !omitted.has(c.file))) {
    if ((await readText(join(root, change.file))) !== change.before)
      return change.file
  }
  return undefined
}
