import * as v from "vscode"
import * as fs from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { parse } from "jsonc-parser"
import type { Options } from "./model"

type Log = (line: string) => void
type CMakeProjectApi = {
  configure(): Promise<void>
  build(targets?: string[]): Promise<void>
  getBuildDirectory(): Promise<string | undefined>
  listBuildTargets(): Promise<string[]>
  readonly configurePreset?: { name: string }
}

async function projectApi(
  root: string,
): Promise<{
  project: CMakeProjectApi
  folder: v.WorkspaceFolder
  active: boolean
}> {
  const folder = v.workspace.getWorkspaceFolder(v.Uri.file(root))
  if (!folder)
    throw Error("CMake Tools 只能配置当前工作区内的工程，请将子项目加入工作区")
  const extension = v.extensions.getExtension("ms-vscode.cmake-tools")
  if (!extension) throw Error("未安装 CMake Tools，无法配置或构建 CMake 工程")
  await extension.activate()
  const exports = extension.exports as {
    getApi?: (version: number) => {
      getProject?: (uri: v.Uri) => Promise<CMakeProjectApi | undefined>
      getActiveFolderPath?: () => string
    }
  }
  if (!exports?.getApi) throw Error("当前 CMake Tools 版本不提供扩展 API")
  let api:
    | {
        getProject?: (uri: v.Uri) => Promise<CMakeProjectApi | undefined>
        getActiveFolderPath?: () => string
      }
    | undefined
  for (const version of [5, 4, 3, 2, 1]) {
    try {
      const candidate = exports.getApi(version)
      if (candidate?.getProject) {
        api = candidate
        break
      }
    } catch {}
  }
  if (!api?.getProject) throw Error("当前 CMake Tools 版本不提供工程 API")
  // CMake Tools 加载工程是异步的。新建工程时 CMakeLists.txt 往往刚刚写入，
  // 需要给它一点时间完成工程注册，否则 API 会暂时返回 undefined。
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const project = await api.getProject(v.Uri.file(root))
      if (project) {
        const activeFolderPath =
          api.getActiveFolderPath?.() ??
          (v.workspace.workspaceFolders?.length === 1
            ? folder.uri.fsPath
            : undefined)
        const active =
          !!activeFolderPath && resolve(activeFolderPath) === resolve(root)
        return { project, folder, active }
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw Error("CMake Tools 尚未加载此工程，请确认工作区已打开且 CMake Tools 已启用")
}

async function selectPreset(
  presetName: string,
  root: string,
  folder: v.WorkspaceFolder,
  project: CMakeProjectApi,
  log: Log,
  isActive: boolean,
) {
  if (!isActive) {
    if (project.configurePreset?.name === presetName) {
      log(
        "工程已使用 CMake 预设 " +
          presetName +
          "（非当前活动工程，跳过切换）",
      )
      return
    }
    throw Error(
      "无法安全切换 CMake 预设：请先在 CMake Tools 中将 " +
        root +
        " 设为活动工程后再试",
    )
  }
  let lastError = ""
  let activePreset = ""
  // 刚写入的 CMakePresets.json 需要等 CMake Tools 的文件监听器重新加载；
  // 在它识别到 cpp-plus 之前，设置预设的命令可能被静默忽略。
  for (let attempt = 0; attempt < 40; attempt++) {
    // CMake Tools 1.25.10 的 setConfigurePreset(presetName, folder) 传入 folder
    // 时内部仍操作“当前活动工程”。这里已确认目标工程就是活动工程，因此安全；
    // 绝不使用省略 folder 的形式，那会遍历并修改所有工程。
    try {
      await v.commands.executeCommand(
        "cmake.setConfigurePreset",
        presetName,
        folder,
      )
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
    try {
      activePreset =
        (await v.commands.executeCommand<string>(
          "cmake.activeConfigurePresetName",
        )) ?? ""
    } catch {
      activePreset = ""
    }
    if (
      activePreset === presetName ||
      project.configurePreset?.name === presetName
    ) {
      log("已选择 CMake 预设 " + presetName)
      return
    }
  }
  throw Error(
    "无法让 CMake Tools 使用预设 " +
      presetName +
      "（当前：" +
      (activePreset || project.configurePreset?.name || "未选择") +
      "）" +
      (lastError ? "：" + lastError : ""),
  )
}

/** 读取已有 CMakePresets.json / CMakeUserPresets.json 中第一个可用的配置预设。 */
export async function firstConfigurePreset(root: string): Promise<
  { name: string; binaryDir?: string } | undefined
> {
  for (const file of ["CMakePresets.json", "CMakeUserPresets.json"]) {
    try {
      const raw = await fs.readFile(join(root, file), "utf8")
      const data = parse(raw, [], {
        allowTrailingComma: true,
        disallowComments: false,
      }) as {
        configurePresets?: {
          name?: unknown
          hidden?: unknown
          binaryDir?: unknown
        }[]
      }
      const preset = (data?.configurePresets ?? []).find(
        (x) => typeof x?.name === "string" && x.hidden !== true,
      )
      if (!preset || typeof preset.name !== "string") continue
      let binaryDir: string | undefined
      if (typeof preset.binaryDir === "string") {
        const expanded = preset.binaryDir.replace(/\$\{sourceDir\}/g, root)
        binaryDir = isAbsolute(expanded)
          ? resolve(expanded)
          : resolve(root, expanded)
      }
      return { name: preset.name, binaryDir }
    } catch {}
  }
  return undefined
}

export async function configureWithCMakeTools(
  root: string,
  o: Options,
  log: Log,
): Promise<string | undefined> {
  const { project, folder, active } = await projectApi(root)
  if (o.preset) {
    if (active) {
      // 显式切到 preset 模式，让刚写入的 cpp-plus 被 CMake Tools 重新加载；
      // 仅依赖文件的出现时机时，已有工程可能仍停留在 kit 模式等待选 kit。
      const config = v.workspace.getConfiguration("cmake", folder.uri)
      if (config.get("useCMakePresets") !== "always")
        await config
          .update(
            "useCMakePresets",
            "always",
            v.ConfigurationTarget.Workspace,
          )
          .then(undefined, () => {})
    }
    await selectPreset("cpp-plus", root, folder, project, log, active)
  } else {
    if (!project.configurePreset) {
      const existing = await firstConfigurePreset(root)
      if (existing)
        await selectPreset(existing.name, root, folder, project, log, active)
    }
  }
  log(
    o.preset
      ? "正在通过 CMake Tools 配置并生成编译数据库…"
      : "正在通过 CMake Tools 按现有配置生成编译数据库…",
  )
  for (let attempt = 0; ; attempt++) {
    try {
      await project.configure()
      break
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      // 写入 CMakeLists / Presets 后 CMake Tools 可能已经自行开始配置。
      // 此时 API 会返回 code -1 或“配置已在进行中”，等它结束后重试即可。
      const busy =
        /code -1|already in progress|already running|配置已在进行中/i.test(
          message,
        )
      if (!busy || attempt >= 30) throw e
      if (attempt === 0) log("CMake Tools 已在自动配置，等待其完成…")
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
  const build = await project.getBuildDirectory()
  if (build) log("CMake Tools 构建目录 · " + build)
  return build
}

/** 读取 CMake Tools 当前激活配置实际使用的构建目录；未就绪时返回 undefined。 */
export async function configuredBuildDirectory(
  root: string,
): Promise<string | undefined> {
  try {
    const extension = v.extensions.getExtension("ms-vscode.cmake-tools")
    if (!extension) return undefined
    await extension.activate()
    const exports = extension.exports as {
      getApi?: (version: number) => {
        getProject?: (uri: v.Uri) => Promise<CMakeProjectApi | undefined>
      }
    }
    if (!exports?.getApi) return undefined
    for (const version of [5, 4, 3, 2, 1]) {
      try {
        const api = exports.getApi(version)
        const project = await api?.getProject?.(v.Uri.file(root))
        if (project) return await project.getBuildDirectory()
      } catch {}
    }
  } catch {}
  return undefined
}

export async function buildWithCMakeTools(
  root: string,
  _o: Options,
  log: Log,
): Promise<void> {
  const { project } = await projectApi(root)
  log("正在通过 CMake Tools 构建…")
  await project.build()
  const targets = await project.listBuildTargets()
  log("CMake Tools 目标 · " + (targets.join(", ") || "未识别"))
}
