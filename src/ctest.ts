import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { read, safe } from "./io"
import { sameHostPath } from "./host/paths"
import { run } from "./host/process"

async function registeredDirectory(build: string, home: string, source: string) {
  const pending = [resolve(build)]
  const seen = new Set<string>()
  while (pending.length) {
    const dir = pending.pop()!
    if (seen.has(dir)) continue
    seen.add(dir)
    const file = await read(join(dir, "CTestTestfile.cmake"))
    if (!file) continue
    const origin = file.match(/^# Source directory: (.+)$/m)?.[1]
    if (origin ? sameHostPath(origin, source) : sameHostPath(dir, build) && sameHostPath(home, source))
      return dir
    // Follow CTest's registered binary directories, including custom add_subdirectory paths.
    for (const match of file.matchAll(/^\s*subdirs\(\s*"([^"]+)"\s*\)/gm)) {
      const child = relative(build, resolve(dir, match[1]))
      if (!child || isAbsolute(child) || child.split(sep === "\\" ? /[\\/]/ : "/").includes("..")) continue
      pending.push(await safe(build, child))
    }
  }
}

export async function testRegistration(source: string, candidates: Iterable<string | undefined>) {
  for (const build of new Set(candidates)) {
    if (!build) continue
    const cache = await read(join(build, "CMakeCache.txt"))
    const home = cache?.match(/^CMAKE_HOME_DIRECTORY:INTERNAL=(.+)$/m)?.[1]
    if (!cache || !home) continue
    const dir = await registeredDirectory(build, resolve(home), resolve(source))
    if (!dir) continue
    const types = cache.match(/^CMAKE_CONFIGURATION_TYPES:\w+=(.*)$/m)?.[1]
    const type = cache.match(/^CMAKE_BUILD_TYPE:\w+=(.*)$/m)?.[1]
    return { dir, configs: (types || type || "").split(";").filter(Boolean) }
  }
  throw Error("未找到此入口的 CTest 注册结果，请先配置包含该入口的工程")
}

export async function runRegisteredTests(dir: string, config?: string, write?: (chunk: string) => void) {
  const args = config ? ["-C", config] : []
  const list = await run(dir, "ctest", [...args, "-N"])
  if (!/Total Tests:\s*[1-9]\d*\b/.test(list)) throw Error("此入口没有注册 CTest 测试")
  return run(dir, "ctest", [...args, "--output-on-failure"], 600000, {}, write)
}
