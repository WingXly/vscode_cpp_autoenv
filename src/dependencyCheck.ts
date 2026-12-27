import { vcpkgTargetTriplet } from "./target/facts"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { type CmakeModel, renderCmake } from "./cmake"
import { boostComponents, mapping } from "./deps"
import { buildEnv, cmakeVars, manifestPath, sourceDirectory } from "./generate"
import { type Plan, exists, json, read, safe } from "./io"
import { hostProcess, type ProcessRunner } from "./host/process"
import { currentHost, type HostEnvironment } from "./host/environment"
import { mappingFor } from "./linking"
import { envFolder, type Options, type Project } from "./model"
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
  save: () => Promise<void> = async () => {},
  host: Pick<
    HostEnvironment,
    "arch" | "defaultTriplet" | "hostTriplet"
  > = currentHost(),
  process: ProcessRunner = hostProcess,
  authorizeWrite?: () => void | Promise<void>,
) {
  const added = additions(p, o, doc)
  const usageHost = { defaultTriplet: vcpkgTargetTriplet(o, p.dependencies) ?? host.defaultTriplet }
  if (!added) throw Error("依赖变更已失效，请重新预览")
  // Keep staged installs on the project filesystem for atomic promotion.
  if (o.ports.length) await authorizeWrite?.()
  const dir = await fs.mkdtemp(
    join(o.ports.length ? p.root : tmpdir(), ".cppplus-check-"),
  )
  let retainBackup = false
  try {
    const ports = new Set(added.ports)
    const libs = new Set(added.libs)
    const unresolved: string[] = []
    const names = new Set<string>()
    for (const [name, text] of Object.entries({
      ...p.packageHints,
      ...o.links,
    })) {
      if (!text || o.ports.includes(name)) continue
      const [pkg, ...targets] = text.trim().split(/\s+/)
      if (targets.some((lib) => libs.has(lib))) names.add(pkg)
    }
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
          (ports.has(name) ? await usageFor(p.root, o, name, usageHost) : ""),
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
      host,
    )
    const env = buildEnv(o)
    const { VCPKG_TARGET_TRIPLET: triplet, VCPKG_INSTALLED_DIR: destination } =
      vars
    let installed = destination
    let originalStatus: string | null = null
    let hadEnvironment = false
    if (triplet) {
      const raw =
        plan.changes.find((c) => c.file === manifestPath(p))?.after ??
        p.manifestSource
      if (!raw) throw Error("找不到待检查的 vcpkg 清单")
      const source = join(p.root, sourceDirectory(p))
      const data = json(raw)
      if (data["vcpkg-configuration"])
        localConfig(source, data["vcpkg-configuration"])
      await fs.writeFile(join(dir, "vcpkg.json"), JSON.stringify(data))
      const config = await read(join(source, "vcpkg-configuration.json"))
      if (config)
        await fs.writeFile(
          join(dir, "vcpkg-configuration.json"),
          JSON.stringify(localConfig(source, json(config))),
        )
      originalStatus = await read(await safe(installed, "vcpkg/status"))
      const installedPorts = installedPackages(originalStatus)
      if (
        [...ports].every((name) =>
          installedPorts.some((x) => x.name === name && x.triplet === triplet),
        )
      )
        vars.VCPKG_MANIFEST_INSTALL = "OFF"
      else {
        installed = vars.VCPKG_INSTALLED_DIR = join(dir, envFolder, triplet)
        hadEnvironment = await exists(destination)
        if (hadEnvironment)
          await fs.cp(destination, installed, {
            recursive: true,
            verbatimSymlinks: true,
            mode: fs.constants.COPYFILE_FICLONE,
          })
        else await fs.mkdir(installed, { recursive: true })
        if (!(await exists(await safe(installed, ".cpp-plus"))))
          await fs.writeFile(join(installed, ".cpp-plus"), "1\n", {
            flag: "wx",
          })
      }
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
      const output = await process(dir, "cmake", args, 1800000, env, log.write)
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
        const spec = mapping(
          await usageFor(
            installed === destination ? p.root : dir,
            o,
            name,
            usageHost,
          ),
        )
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
    if (installed === destination) return await save()
    const parent = await safe(p.root, envFolder)
    await safe(p.root, join(envFolder, triplet))
    if (
      (await exists(destination)) !== hadEnvironment ||
      (await read(await safe(destination, "vcpkg/status"))) !== originalStatus
    )
      throw Error("检查期间项目依赖环境已变化，请重新检测")
    // Installation and compilation may have taken long enough for access to
    // change. Check before touching the live environment, then again in save.
    await authorizeWrite?.()
    const created = await fs.mkdir(parent, { recursive: true })
    const backup = join(dir, "previous")
    if (hadEnvironment) await fs.rename(destination, backup)
    let promoted = false
    try {
      await fs.rename(installed, destination)
      promoted = true
      await save()
    } catch (error) {
      retainBackup = hadEnvironment
      if (promoted) await fs.rename(destination, installed)
      if (hadEnvironment) await fs.rename(backup, destination)
      retainBackup = false
      if (created) await fs.rmdir(parent).catch(() => {})
      throw error
    }
  } finally {
    if (retainBackup)
      log("未能还原原依赖目录，已保留备份 · " + join(dir, "previous"))
    else await fs.rm(dir, { recursive: true, force: true })
  }
}
