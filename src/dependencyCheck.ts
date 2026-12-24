import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { type CmakeModel, renderCmake } from "./cmake"
import { boostComponents, mapping } from "./deps"
import { buildEnv, cmakeVars } from "./generate"
import { type Plan, json, read, run, safe } from "./io"
import { mappingFor } from "./linking"
import type { Options, Project } from "./model"
import { installedPackages, usageFor } from "./packages"
import { additions } from "./scope"
import type { Log } from "./engine"

// Temporary manifests must resolve relative overlays against the real project.
function localConfig(root: string, config: Record<string, any>) {
  for (const key of ["overlay-ports", "overlay-triplets"])
    if (Array.isArray(config[key]))
      config[key] = config[key].map((s: string) => resolve(root, s))
  for (const registry of [
    config["default-registry"],
    ...(config.registries ?? []),
  ])
    if (registry?.kind === "filesystem")
      registry.path = resolve(root, registry.path)
  return config
}

export async function checkAdditions(
  p: Project,
  o: Options,
  doc: CmakeModel,
  plan: Plan,
  log: Log,
) {
  const added = additions(p, o, doc)
  if (!added) throw Error("依赖变更已失效，请重新预览")
  const dir = await fs.mkdtemp(join(tmpdir(), "cppplus-check-"))
  try {
    const ports = new Set(added.ports)
    const libs = new Set(added.libs)
    const unresolved: string[] = []
    const names = new Set<string>()
    const packages = doc.packages.filter(
      (pkg) =>
        added.libs.some((lib) => lib.startsWith(pkg.name + "::")) ||
        !p.cmake?.packages.some(
          (prev) => JSON.stringify(prev) === JSON.stringify(pkg),
        ),
    )
    const pkgConfig = doc.pkgConfig.filter((pc) =>
      libs.has("PkgConfig::" + pc.prefix),
    )
    if (pkgConfig.length) names.add("PkgConfig")
    for (const name of o.ports) {
      const spec = mapping(
        mappingFor(p, o, name) ||
          (ports.has(name) ? await usageFor(p.root, o, name) : ""),
      )
      if (!spec) {
        if (ports.has(name)) unresolved.push(name)
        continue
      }
      const linked = spec.libs.some((lib) => libs.has(lib))
      if (!ports.has(name) && !linked) continue
      ports.add(name)
      names.add(spec.pkg)
      if (!linked) {
        // Installation without a project link: test the known usage in isolation.
        for (const lib of spec.libs) libs.add(lib)
        const components = boostComponents(spec)
        if (
          !packages.some(
            (pkg) =>
              pkg.name === spec.pkg &&
              components.every((c) => pkg.args.includes(c)),
          )
        )
          packages.push({
            name: spec.pkg,
            required: true,
            args: [
              "REQUIRED",
              ...(components.length ? ["COMPONENTS", ...components] : []),
            ],
          })
      }
    }
    for (const pkg of doc.packages)
      if (names.has(pkg.name) && !packages.includes(pkg)) packages.push(pkg)
    const vars = cmakeVars(
      p,
      ports.size ? o : { ...o, useVcpkg: false, ports: [] },
    )
    const env = buildEnv(o)
    const { VCPKG_TARGET_TRIPLET: triplet, VCPKG_INSTALLED_DIR: installed } =
      vars
    if (triplet) {
      const raw =
        plan.changes.find((c) => c.file === "vcpkg.json")?.after ??
        p.manifestSource
      if (!raw) throw Error("找不到待检查的 vcpkg 清单")
      const data = json(raw)
      if (data["vcpkg-configuration"])
        localConfig(p.root, data["vcpkg-configuration"])
      await fs.writeFile(join(dir, "vcpkg.json"), JSON.stringify(data))
      const config = await read(join(p.root, "vcpkg-configuration.json"))
      if (config)
        await fs.writeFile(
          join(dir, "vcpkg-configuration.json"),
          JSON.stringify(localConfig(p.root, json(config))),
        )
      const installedPorts = installedPackages(
        await read(await safe(installed, "vcpkg/status")),
      )
      if (
        [...ports].every((name) =>
          installedPorts.some((x) => x.name === name && x.triplet === triplet),
        )
      )
        vars.VCPKG_MANIFEST_INSTALL = "OFF"
    }
    const file =
      doc.languages.includes("CXX") || !doc.languages.length
        ? "main.cpp"
        : "main.c"
    const render = () =>
      renderCmake({
        ...doc,
        project: "cppplus_check",
        projectArgs: [],
        packages,
        pkgConfig,
        targets: [
          {
            name: "check_dependency",
            type: "EXECUTABLE",
            sources: [{ value: file, scope: "PRIVATE" }],
            includes: [],
            defines: [],
            compileFeatures: [],
            compileOptions: [],
            linkOptions: [],
            links: [...libs].map((value) => ({ value, scope: "PRIVATE" })),
          },
        ],
      })
    await fs.writeFile(join(dir, "CMakeLists.txt"), render())
    await fs.writeFile(join(dir, file), "int main(void) { return 0; }\n")
    log("仅检查新增依赖 · " + [...ports, ...libs].join("、"))
    const execute = async (args: string[]) => {
      log("$ cmake " + args.join(" "))
      const output = await run(dir, "cmake", args, 1800000, env, log.write)
      if (!log.write && output) log(output)
    }
    const configure = () =>
      execute([
        "-S",
        ".",
        "-B",
        "build",
        "-G",
        o.generator,
        ...Object.entries(vars).map(([k, v]) => "-D" + k + "=" + v),
      ])
    await configure()
    if (triplet && ports.size) {
      const status = await read(await safe(installed, "vcpkg/status"))
      const have = installedPackages(status)
      for (const name of ports) {
        if (!have.some((x) => x.name === name && x.triplet === triplet))
          throw Error("项目环境未安装 " + name + ":" + triplet)
      }
      // Some ports only expose their imported targets after installation.
      const count = libs.size
      for (const name of unresolved) {
        const spec = mapping(await usageFor(p.root, o, name))
        if (!spec) {
          log("已确认安装，未发现可自动检查的导入目标 · " + name)
          continue
        }
        packages.push({ name: spec.pkg, required: true, args: ["REQUIRED"] })
        for (const lib of spec.libs) libs.add(lib)
      }
      if (libs.size !== count) {
        vars.VCPKG_MANIFEST_INSTALL = "OFF"
        await fs.writeFile(join(dir, "CMakeLists.txt"), render())
        await configure()
      }
    }
    if (libs.size) {
      await execute([
        "--build",
        "build",
        "--target",
        "check_dependency",
        "--config",
        o.build,
      ])
      log("✓ 新增依赖已通过独立编译和链接检查")
    } else log("✓ 已确认安装状态，未指定导入目标，无链接可检查")
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
