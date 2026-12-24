import { join } from "node:path"
import { isManagedCmake } from "./cmake"
import { type Change, read, safe } from "./io"
import type { Project } from "./model"

// A failed apply may have replaced the formatting snapshot with a settings
// snapshot. Only reverse that write, never an unrelated successful apply.
export async function discardPlan(
  p: Project,
  snapshot: string,
  failed: boolean,
  backup: string | null = "CMakeLists.txt.bak",
) {
  const file = "CMakeLists.txt"
  const formatted = isManagedCmake(p.cmakeSource ?? "")
  const pending = formatted && !p.managed && p.options.mode === "CMake"
  const data = JSON.parse((await read(snapshot)) ?? "null")
  const changes: Change[] = data?.root === p.root ? data.changes : []
  const formatOnly =
    pending &&
    changes.some(
      (c) =>
        c.file === file &&
        c.before !== null &&
        !isManagedCmake(c.before) &&
        c.after === p.cmakeSource,
    )
  // Compatibility with interrupted takeovers predating the failure flag.
  const createdPreset =
    pending &&
    changes.some(
      (c) =>
        c.file === "CMakePresets.json" &&
        c.before === null &&
        /"name"\s*:\s*"cpp-plus"/.test(c.after ?? ""),
    )
  const rollback = failed || formatOnly || createdPreset
  const plan = rollback
    ? changes
        .filter((c) => !/^CMakeLists\.txt\.bak(?:-|$)/.test(c.file))
        .map((c) => ({ file: c.file, before: c.after, after: c.before }))
    : []
  let restored = formatOnly
  if (backup && formatted && p.options.mode === "CMake") {
    const source = await read(await safe(p.root, backup))
    if (source !== null) {
      const current = await read(join(p.root, file))
      if (current !== p.cmakeSource)
        throw Error("CMakeLists.txt 已变化，请重新检测")
      const change = plan.find((c) => c.file === file)
      if (change) change.after = source
      else if (current !== source)
        plan.push({ file, before: current, after: source })
      restored = true
    }
  }
  return { plan, restored, rollback }
}
