import type { CmakeModel } from "./cmake"
import type { LinkChoice } from "./model"
import { mapping } from "./deps"

// Show only the selected package from the model produced by bindDependency.
// Existing partial library mappings may have different scopes on each target.
export function dependencyPreview(
  model: CmakeModel,
  module: string,
  value: string,
  choices: LinkChoice[],
) {
  const entry = module
    ? model.pkgConfig.find((e) => e.modules.some((m) => m.value === module))
    : undefined
  if (module && !entry) throw Error("无法解析 pkg-config 模块")
  const spec = entry
    ? { pkg: "PkgConfig", libs: ["PkgConfig::" + entry.prefix] }
    : mapping(value)
  if (!spec) return ""
  const lines = model.packages
    .filter((p) => p.name === spec.pkg)
    .map((p) => "find_package(" + [p.name, ...p.args].join(" ") + ")")
  if (entry)
    lines.push(
      "pkg_check_modules(" +
        entry.prefix +
        " REQUIRED IMPORTED_TARGET " +
        module +
        ")",
    )
  const selected = new Set(choices.map((c) => c.target))
  for (const t of model.targets) {
    if (!selected.has(t.name)) continue
    const links = t.links.filter(
      (l) => !l.dynamic && spec.libs.includes(l.value),
    )
    if (!links.length) continue
    const groups = links.map(
      (l, i) =>
        (links[i - 1]?.scope === l.scope ? " " : "\n  " + l.scope + " ") +
        l.value,
    )
    lines.push("target_link_libraries(" + t.name + groups.join("") + "\n)")
  }
  return lines.join("\n")
}
