import * as fs from "node:fs/promises"
import { join, resolve } from "node:path"
import { parse } from "jsonc-parser"

export class ConfigurationFailed extends Error {
  constructor(cause: unknown) {
    super("项目配置失败", { cause })
  }
}

export type ConfigureResult = {
  exitCode: number
  resultType?: number
  stdout?: string
  stderr?: string
}

function configuring(result: ConfigureResult) {
  // CMake Tools ConfigureResultType: 1 ForcedCancel, 2 ConfigureInProgress,
  // 3 BuildInProgress. A bare -1 is ambiguous, never use it to restart.
  if (result.resultType !== undefined) return result.resultType === 2
  return (
    result.exitCode === -1 &&
    busyMessage([result.stderr, result.stdout].join(" "))
  )
}

function busyMessage(message: string) {
  return (
    !/cancel|取消|中断|build (?:is )?already/i.test(message) &&
    /already (?:in progress|running)|配置.*进行中|正在(?:进行)?配置/i.test(
      message,
    )
  )
}

export async function configureOnce(
  project: {
    configureWithResult?(): Promise<ConfigureResult>
    configure(): Promise<void>
    onConfigureResult?(callback: (result: ConfigureResult) => void): {
      dispose(): void
    }
  },
  log: (line: string) => void,
  waitMs = 1800000,
) {
  let subscription: { dispose(): void } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // Subscribe first: the automatic configure can finish before the busy
    // response returns. Ignore our own busy event and cache-only misses.
    let complete!: (result: ConfigureResult) => void
    const finished = new Promise<ConfigureResult>((resolve) => {
      complete = resolve
    })
    let observedBusy = false
    subscription = project.onConfigureResult?.((result) => {
      if (configuring(result)) observedBusy = true
      else if (result.resultType !== 4 && result.resultType !== 3)
        complete(result)
    })
    let result: ConfigureResult
    try {
      if (project.configureWithResult)
        result = await project.configureWithResult()
      else {
        await project.configure()
        return
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (
        /cancel|取消|中断/i.test(message) ||
        (!busyMessage(message) && !(observedBusy && /code -1/.test(message)))
      )
        throw e
      result = { exitCode: -1, resultType: 2 }
    }
    if (
      configuring(result) ||
      (observedBusy &&
        result.resultType === undefined &&
        result.exitCode === -1 &&
        !/cancel|取消/i.test(result.stderr ?? ""))
    ) {
      if (!subscription)
        throw Error(
          "当前 CMake Tools 不支持监听正在运行的配置，请在完成后手动检查",
        )
      log("CMake Tools 正在配置，等待当前任务完成…")
      result = await Promise.race([
        finished,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(Error("等待 CMake 配置结果超时")),
            waitMs,
          )
        }),
      ])
    }
    if (result.stdout) log(result.stdout.trimEnd())
    if (result.stderr) log(result.stderr.trimEnd())
    if (result.exitCode !== 0)
      throw Error("configure failed with code " + result.exitCode)
  } catch (e) {
    log(e instanceof Error ? e.message : String(e))
    throw new ConfigurationFailed(e)
  } finally {
    if (timer) clearTimeout(timer)
    subscription?.dispose()
  }
}

export type PresetRefresh = {
  environment: Record<string, string>
  previousKeys: string[]
}
export async function selectPreset(
  presetName: string,
  root: string,
  project: {
    readonly configurePreset?: {
      name: string
      environment?: Record<string, string>
    }
  },
  log: (line: string) => void,
  isActive: () => boolean,
  select: () => PromiseLike<unknown>,
  refresh?: PresetRefresh,
) {
  function ready() {
    const preset = project.configurePreset
    if (preset?.name !== presetName) return false
    if (!refresh || !("environment" in preset)) return true
    const env = preset.environment ?? {}
    return (
      Object.entries(refresh.environment).every(
        ([key, value]) => env[key] === value,
      ) &&
      refresh.previousKeys.every(
        (key) =>
          key in refresh.environment ||
          !env[key] ||
          env[key] === process.env[key],
      )
    )
  }
  if (!refresh && ready()) return
  if (refresh) await new Promise((resolve) => setTimeout(resolve, 500))
  // 刚写入的 CMakePresets.json 需要等 CMake Tools 的文件监听器重新加载；
  // 在它识别到 cpp-plus 之前，设置预设的命令可能被静默忽略。
  for (let attempt = 0; attempt < 40; attempt++) {
    if (!isActive()) {
      if (!refresh && ready()) return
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
    if (ready()) {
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
  preferred?: string,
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
      const available = (data?.configurePresets ?? []).filter(
        (x) =>
          typeof x?.name === "string" &&
          x.hidden !== true &&
          x.condition !== false,
      )
      const preset = available.find(x => x.name === preferred) ?? available[0]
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

/** Read the generator of the plugin-owned configure preset, if present. */
export async function managedPresetGenerator(
  root: string,
): Promise<string | undefined> {
  for (const file of ["CMakePresets.json", "CMakeUserPresets.json"]) {
    try {
      const raw = await fs.readFile(join(root, file), "utf8")
      const data = parse(raw, [], {
        allowTrailingComma: true,
        disallowComments: false,
      }) as {
        configurePresets?: { name?: unknown; generator?: unknown }[]
      }
      const preset = (data?.configurePresets ?? []).find(
        (x) => x?.name === "cpp-plus",
      )
      if (typeof preset?.generator === "string" && preset.generator)
        return preset.generator
    } catch {}
  }
  return undefined
}
