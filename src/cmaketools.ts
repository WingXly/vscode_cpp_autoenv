import * as v from "vscode"
import { resolve } from "node:path"
import { selectPreset, firstConfigurePreset } from "./presets"
import type { Options } from "./model"

type Log = (line: string) => void
type CommandResult = { exitCode: number; stdout?: string; stderr?: string }
function report(result: CommandResult, operation: string, log: Log) {
  if (result.stdout) log(result.stdout.trimEnd())
  if (result.stderr) log(result.stderr.trimEnd())
  if (result.exitCode !== 0)
    throw Error(operation + " failed with code " + result.exitCode)
}
type CMakeProjectApi = {
  configureWithResult?(): Promise<CommandResult>
  buildWithResult?(): Promise<CommandResult>
  configure(): Promise<void>
  build(targets?: string[]): Promise<void>
  getBuildDirectory(): Promise<string | undefined>
  listBuildTargets(): Promise<string[]>
  readonly configurePreset?: { name: string }
}

async function projectApi(root: string): Promise<{
  project: CMakeProjectApi
  folder: v.WorkspaceFolder
  isActive: () => boolean
}> {
  const folder = v.workspace.getWorkspaceFolder(v.Uri.file(root))
  if (!folder || resolve(folder.uri.fsPath) !== resolve(root))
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
        const isActive = () => {
          const path =
            api.getActiveFolderPath?.() ??
            (v.workspace.workspaceFolders?.length === 1
              ? folder.uri.fsPath
              : undefined)
          return !!path && resolve(path) === resolve(root)
        }
        return { project, folder, isActive }
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw Error(
    "CMake Tools 尚未加载此工程，请确认工作区已打开且 CMake Tools 已启用",
  )
}

export async function configureWithCMakeTools(
  root: string,
  o: Options,
  log: Log,
): Promise<string | undefined> {
  const { project, folder, isActive } = await projectApi(root)
  const name = o.preset
    ? "cpp-plus"
    : !project.configurePreset
      ? (await firstConfigurePreset(root))?.name
      : undefined
  if (name)
    await selectPreset(name, root, project, log, isActive, () =>
      v.commands.executeCommand("cmake.setConfigurePreset", name, folder),
    )
  log(
    o.preset
      ? "正在通过 CMake Tools 配置并生成编译数据库…"
      : "正在通过 CMake Tools 按现有配置生成编译数据库…",
  )
  for (let attempt = 0; ; attempt++) {
    try {
      if (project.configureWithResult)
        report(await project.configureWithResult(), "configure", log)
      else await project.configure()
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
    const folder = v.workspace.getWorkspaceFolder(v.Uri.file(root))
    if (!folder || resolve(folder.uri.fsPath) !== resolve(root))
      return undefined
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
  if (project.buildWithResult)
    report(await project.buildWithResult(), "build", log)
  else await project.build()
  const targets = await project.listBuildTargets()
  log("CMake Tools 目标 · " + (targets.join(", ") || "未识别"))
}
