import { realpath, readdir, stat } from "node:fs/promises"
import { join, isAbsolute } from "node:path"
import { projectRelative } from "./host/paths"

// Webview paths are relative to the active workspace. Check the resolved
// destination too, since a parent directory could have become a symlink.
export async function treePath(root: string, path: string, directory: boolean) {
  if (
    typeof path !== "string" ||
    isAbsolute(path) ||
    path.split("/").includes("..")
  )
    throw Error("路径超出工程范围")
  const base = await realpath(root)
  const file = await realpath(join(base, path))
  if (projectRelative(base, file) === undefined) throw Error("路径超出工程范围")
  const info = await stat(file)
  if (directory ? !info.isDirectory() : !info.isFile())
    throw Error("文件类型已变化")
  return file
}

export async function treeFiles(root: string, path: string) {
  const entries = await readdir(await treePath(root, path, true), {
    withFileTypes: true,
  })
  return entries
    .filter((e) => e.isDirectory() || e.isFile())
    .map((e) => ({ name: e.name, directory: e.isDirectory() }))
    .sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) ||
        a.name.localeCompare(b.name),
    )
}
