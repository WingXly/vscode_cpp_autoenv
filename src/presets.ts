import * as fs from "node:fs/promises"
import { join, resolve } from "node:path"
import { parse } from "jsonc-parser"

export class ConfigurationFailed extends Error {
  constructor(cause: unknown) {
    super("项目配置失败", { cause })
  }
}

// CMake Tools also returns -1 on cancellation. Never queue a second configure
// for a busy project: the user may have cancelled the first one meanwhile.
export async function configureOnce(
  project: {
    configureWithResult?(): Promise<{
      exitCode: number
      stdout?: string
      stderr?: string
    }>
    configure(): Promise<void>
  },
  log: (line: string) => void,
) {
  try {
    if (!project.configureWithResult) {
      await project.configure()
      return
    }
    const result = await project.configureWithResult()
    if (result.stdout) log(result.stdout.trimEnd())
    if (result.stderr) log(result.stderr.trimEnd())
    if (result.exitCode !== 0)
      throw Error("configure failed with code " + result.exitCode)
  } catch (e) {
    log(e instanceof Error ? e.message : String(e))
    throw new ConfigurationFailed(e)
  }
}

export async function selectPreset(
  presetName: string,
  root: string,
  project: { readonly configurePreset?: { name: string } },
  log: (line: string) => void,
  isActive: () => boolean,
  select: () => PromiseLike<unknown>,
) {
  if (project.configurePreset?.name === presetName) return
  // 刚写入的 CMakePresets.json 需要等 CMake Tools 的文件监听器重新加载；
  // 在它识别到 cpp-plus 之前，设置预设的命令可能被静默忽略。
  for (let attempt = 0; attempt < 40; attempt++) {
    if (!isActive()) {
      if (project.configurePreset?.name === presetName) return
      throw Error(
        "无法安全切换 CMake 预设：请先在 CMake Tools 中将 " +
          root +
          " 设为活动工程后再试",
      )
    }
    // CMake Tools 1.25.10 的 setConfigurePreset(presetName, folder) 传入 folder
    // 时内部仍操作“当前活动工程”。这里已确认目标工程就是活动工程，因此安全；
    // 绝不使用省略 folder 的形式，那会遍历并修改所有工程。
    // 只等待命令被静默忽略的情况。取消或报错时立即返回给调用方。
    await select()
    await new Promise((resolve) => setTimeout(resolve, 500))
    if (project.configurePreset?.name === presetName) {
      log("已选择 CMake 预设 " + presetName)
      return
    }
  }
  throw Error(
    "无法让 CMake Tools 使用预设 " +
      presetName +
      "（当前：" +
      (project.configurePreset?.name || "未选择") +
      "）",
  )
}

/** 读取已有 CMakePresets.json / CMakeUserPresets.json 中第一个可用的配置预设。 */
export async function firstConfigurePreset(
  root: string,
): Promise<{ name: string; binaryDir?: string } | undefined> {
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
          condition?: unknown
          binaryDir?: unknown
        }[]
      }
      const preset = (data?.configurePresets ?? []).find(
        (x) =>
          typeof x?.name === "string" &&
          x.hidden !== true &&
          x.condition !== false,
      )
      if (!preset || typeof preset.name !== "string") continue
      let binaryDir: string | undefined
      if (typeof preset.binaryDir === "string") {
        const expanded = preset.binaryDir
          .replaceAll("${sourceDir}", () => root)
          .replaceAll("${presetName}", () => String(preset.name))
        if (!/\$(?:p?env)?\{/.test(expanded))
          binaryDir = resolve(root, expanded)
      }
      return { name: preset.name, binaryDir }
    } catch {}
  }
  return undefined
}

/** 读取插件写入的 cpp-plus configure preset 的 cacheVariables，用于恢复编译配置。 */
export async function managedPresetVariables(
  root: string,
): Promise<Record<string, string> | undefined> {
  for (const file of ["CMakePresets.json", "CMakeUserPresets.json"]) {
    try {
      const raw = await fs.readFile(join(root, file), "utf8")
      const data = parse(raw, [], {
        allowTrailingComma: true,
        disallowComments: false,
      }) as {
        configurePresets?: {
          name?: unknown
          cacheVariables?: Record<string, unknown>
        }[]
      }
      const preset = (data?.configurePresets ?? []).find(
        (x) => x?.name === "cpp-plus",
      )
      if (!preset?.cacheVariables) continue
      const vars: Record<string, string> = {}
      for (const [key, value] of Object.entries(preset.cacheVariables))
        if (typeof value === "string") vars[key] = value
      return vars
    } catch {}
  }
  return undefined
}
