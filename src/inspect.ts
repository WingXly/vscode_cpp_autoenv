import * as fs from "node:fs/promises"
import {
  join,
  basename,
  dirname,
  isAbsolute,
  relative as fromRoot,
  resolve,
} from "node:path"
import { homedir } from "node:os"
import { run, read, exists, json, relative } from "./io"
import { cmakeSemanticIssues, parseCmakeProject, renderCmake } from "./cmake"
import type { CmakeModel } from "./cmake"
import {
  tools,
  defaults,
  Project,
  Options,
  Target,
  compilerBins,
  cVersions,
  cppVersions,
} from "./model"
export const ignored =
  /^(?:\.|build(?:[-_].*)?$|cmake-build-|bin$|obj$|out$|vendor$|dist$|third_party$|node_modules$|vcpkg(?:_installed)?$|CMakeFiles$)/
export const isC = (file: string) => file.endsWith(".c")
function cmakeEditable(model: CmakeModel) {
  if (model.unsupported.length) return false
  return !model.targets.some((target) =>
    [
      target.sources,
      target.includes,
      target.compileFeatures,
      target.defines,
      target.compileOptions,
      target.linkOptions,
      target.links,
    ].some((list) => list.some((item) => item.dynamic)),
  ) && !model.pkgConfig.some((entry) =>
    entry.modules.some((item) => item.dynamic),
  )
}
export const compilers = compilerBins
export const std = (o: Options, c: boolean) => (c ? "c" + o.c : "c++" + o.cpp)
export async function targets(root: string, dir: string) {
  const build = isAbsolute(dir) ? dir : join(root, relative(dir))
  const folder = join(build, ".cmake/api/v1/reply")
  const names = await fs.readdir(folder).catch(() => [] as string[])
  const idx = names
    .filter((n) => n.startsWith("index-"))
    .sort()
    .pop()
  const result: Target[] = []
  if (!idx) return result
  const index = json(await read(join(folder, idx)))
  // CMake Tools 使用自己的 client-vscode 查询，回复对象统一列在 objects 中；
  // reply 下只会有 client-vscode，不会直接出现 codemodel-v2。
  const ref =
    index.objects?.find((x: any) => x.kind === "codemodel")?.jsonFile ??
    index.reply?.["codemodel-v2"]?.jsonFile
  if (!ref) return result
  const model = json(await read(join(folder, relative(ref))))
  for (const t of model.configurations[0].targets) {
    const data = json(await read(join(folder, relative(t.jsonFile))))
    if (!data.artifacts?.length) continue
    result.push({
      name: t.name,
      program: fromRoot(root, resolve(build, data.artifacts[0].path)),
      type: data.type,
    })
  }
  return result
}
export async function discover(
  root: string,
  saved: Partial<Options> = {},
  folderList = [root],
): Promise<Project> {
  const source: string[] = [],
    entries: string[] = []
  async function walk(sub: string) {
    for (const item of await fs.readdir(join(root, sub), {
      withFileTypes: true,
    })) {
      if (ignored.test(item.name)) continue
      const name = join(sub, item.name)
      if (item.isDirectory() && name !== saved.directory) await walk(name)
      if (item.isFile() && /\.(?:c|C|cpp|cc|cxx)$/.test(item.name)) {
        source.push(name)
        const content = (await read(join(root, name)))?.replace(
          /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
          "",
        )
        if (/\b(?:int|void|auto|signed)\s+main\s*\(/.test(content ?? ""))
          entries.push(name)
      }
    }
  }
  await walk("")
  const parsed = (await exists(join(root, "CMakeLists.txt")))
    ? await parseCmakeProject(root)
    : null
  const cmake = parsed?.text ?? null
  const make = (
    await Promise.all(
      ["Makefile", "makefile", "GNUmakefile"].map((x) => exists(join(root, x))),
    )
  ).some(Boolean)
  const existing = cmake !== null
  if (parsed) {
    const issues = cmakeSemanticIssues(parsed.model)
    if (
      parsed.managed &&
      parsed.text
        .replace(/^\uFEFF/, "")
        .replace(/\r\n?/g, "\n")
        .trimEnd() !== renderCmake(parsed.model).trimEnd()
    )
      issues.push("受管文件与规范输出不一致，手工内容可能丢失，请先核对差异")
    for (const reason of issues)
      parsed.model.unsupported.push({
        file: "CMakeLists.txt",
        line: 0,
        command: "roundtrip",
        reason,
      })
  }
  const presetFiles = [
    await read(join(root, "CMakePresets.json")),
    await read(join(root, "CMakeUserPresets.json")),
  ]
  const hasPresets = presetFiles.some((x) => x !== null)
  const hasCppPlus = presetFiles.some((x) =>
    /"name"\s*:\s*"cpp-plus"/.test(x ?? ""),
  )
  const o = {
    ...defaults,
    name: basename(root).replace(/[^a-zA-Z0-9_-]/g, "_") || "app",
    mode:
      cmake !== null
        ? "CMake"
        : make
          ? "Make"
          : entries.length > 1
            ? "Active"
            : "CMake",
    type: source.length && !entries.length ? "Static" : "Executable",
    ...saved,
  }
  // 已有工程若有自己的 Presets，默认沿用；若没有配置，或原本就使用本插件
  // 的 cpp-plus 预设，则继续由受管预设提供可用的 CMake Tools 配置。
  if (existing && saved.preset === undefined)
    o.preset = !hasPresets || hasCppPlus
  const settings = json(await read(join(root, ".vscode/settings.json")))
  if (typeof settings["clangd.enable"] === "boolean")
    o.clangd = settings["clangd.enable"]
  if (existing && !saved.standardOverride) {
    o.cpp =
      cmake?.match(/(?:CMAKE_CXX_STANDARD\s+|cxx_std_)(\d+)/i)?.[1] ?? o.cpp
    o.c = cmake?.match(/(?:CMAKE_C_STANDARD\s+|c_std_)(\d+)/i)?.[1] ?? o.c
  }
  const manifest = await read(join(root, "vcpkg.json"))
  if (manifest !== null) {
    const data = json(manifest)
    o.ports = [
      ...new Set<string>(
        (data.dependencies ?? []).map((d: any) =>
          typeof d === "string" ? d : d.name,
        ),
      ),
    ]
    const stored = data["$cpp-plus-links"]
    o.links = { ...o.links }
    for (const name of o.ports)
      if (typeof stored?.[name] === "string") o.links[name] = stored[name]
    o.useVcpkg = true
  }
  if (parsed)
    o.system = [
      ...new Set(
        parsed.model.pkgConfig.flatMap((x) =>
          x.modules.filter((m) => !m.dynamic).map((m) => m.value),
        ),
      ),
    ]
  const bin = await run(root, "which", ["vcpkg"]).catch(() => "")
  if (!o.vcpkg)
    o.vcpkg =
      process.env.VCPKG_ROOT ||
      (bin ? dirname(await fs.realpath(bin.trim())) : join(homedir(), "vcpkg"))
  const versions: Record<string, string> = {}
  await Promise.all(
    Object.keys(tools).map(async (t) => {
      const out = await run(
        root,
        t === "vcpkg" ? join(o.vcpkg, "vcpkg") : t,
        [t === "zip" || t === "unzip" ? "-v" : "--version"],
        6000,
      ).catch(() => "")
      versions[t] =
        out.match(/\d+\.\d+(?:\.\d+)?/)?.[0] || out.split("\n")[0].slice(0, 40)
    }),
  )
  const [selectedCC, selectedCXX] = compilers(o)
  const selectedBins = [selectedCC, selectedCXX].filter(Boolean)
  await Promise.all(
    selectedBins.map(async (bin) => {
      if (bin in versions) return
      const out = await run(root, bin, ["--version"], 6000).catch(() => "")
      versions[bin] =
        out.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ||
        out.split("\n")[0].slice(0, 40)
    }),
  )
  if (!saved.generator) {
    const cache = await read(join(root, o.directory, "CMakeCache.txt"))
    const generator = cache?.match(/^CMAKE_GENERATOR:INTERNAL=(.+)$/m)?.[1]
    if (generator === "Ninja" || generator === "Unix Makefiles")
      o.generator = generator
    else if (!versions.ninja) o.generator = "Unix Makefiles"
  }
  const standards: Record<string, string[]> = {}
  await Promise.all(
    [...new Set(["gcc", "g++", "clang", "clang++", ...selectedBins])].map(async (bin) => {
      if (!versions[bin]) return
      const cpp = bin.endsWith("++")
      const valid = []
      const targetFlags: string[] = []
      if (o.mode === "CMake" && o.targetEnv === "cross") {
        if (o.compiler === "Clang" && o.targetTriple)
          targetFlags.push("--target=" + o.targetTriple)
        if (o.sysroot)
          targetFlags.push("--sysroot=" + resolve(root, o.sysroot))
      }
      for (const s of cpp ? cppVersions : cVersions) {
        const lang = cpp ? "c++" : "c"
        try {
          await run(
            root,
            bin,
            [...targetFlags, "-std=" + lang + s, "-x", lang, "-fsyntax-only", "-"],
            4000,
          )
          valid.push(s)
        } catch {}
      }
      standards[bin] = valid
    }),
  )
  return {
    root,
    source: source.sort(),
    entries: entries.sort(),
    targets: await targets(root, o.directory),
    existing,
    make,
    options: o,
    versions,
    standards,
    cmake: parsed?.model,
    cmakeSource: cmake,
    cmakeChildren: parsed?.children,
    manifestSource: manifest,
    hasPresets,
    // 标记只表示“曾经是受管文件”。若它被手工改出了插件无法表达的
    // 命令或表达式，就不应再从面板重写，而是按未托管处理并提示重新生成。
    managed: (parsed?.managed ?? false) && !!parsed && cmakeEditable(parsed.model),
    folders: folderList,
    snap: false,
    env: "Linux",
  }
}
