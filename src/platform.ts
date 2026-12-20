import type { Project } from "./model"

// Unknown triplet properties must not silently exclude a dependency.
type Match = boolean | undefined
const systems = new Set(
  "linux windows mingw uwp android ohos osx ios tvos watchos visionos freebsd openbsd netbsd solaris emscripten qnx vxworks".split(
    " ",
  ),
)
const archs = new Set(
  "x86 x64 arm arm64 arm64ec wasm32 mips64 riscv64 loongarch64 s390x ppc64le".split(
    " ",
  ),
)
export function platformMatches(
  expr: string,
  target: string,
  host: string,
): Match {
  const [arch, system, ...flags] = target.split("-")
  function test(id: string): Match {
    if (id === "native") return target === host
    if (id === "arm32") return archs.has(arch) ? arch === "arm" : undefined
    if (id === "arm")
      return archs.has(arch) ? arch === "arm" || arch === "arm64" : undefined
    if (archs.has(id)) return archs.has(arch) ? id === arch : undefined
    if (!systems.has(system)) return undefined
    if (id === "windows") return ["windows", "mingw", "uwp"].includes(system)
    if (id === "apple")
      return ["osx", "ios", "tvos", "watchos", "visionos"].includes(system)
    if (id === "bsd") return system.endsWith("bsd")
    if (systems.has(id)) return id === system
    if (
      (id === "static" || id === "staticcrt") &&
      flags.some(
        (f) => !["static", "dynamic", "md", "release", "musl"].includes(f),
      )
    )
      return undefined
    if (id === "static")
      return flags.includes("dynamic")
        ? false
        : flags.includes("static") || !["windows", "uwp"].includes(system)
    if (id === "staticcrt")
      return (
        flags.includes("static") &&
        !flags.includes("md") &&
        system === "windows"
      )
    if (id === "xbox") return flags.includes("xbox")
    return undefined
  }
  const tokens = (expr.match(/[a-z0-9-]+|\S/g) ?? []).map((token) => {
    switch (token) {
      case "not":
        return "!"
      case "and":
        return "&"
      case ",":
        return "|"
      default:
        return token
    }
  })
  let index = 0
  function atom(): Match {
    const token = tokens[index++]
    if (token === "!") {
      const v = atom()
      return v === undefined ? undefined : !v
    }
    if (token === "(") {
      const v = group()
      if (tokens[index++] !== ")") throw Error()
      return v
    }
    if (!token || !/^[a-z0-9-]+$/.test(token)) throw Error()
    return test(token)
  }
  function group(): Match {
    let value = atom()
    const op = tokens[index]
    while ((op === "|" || op === "&") && tokens[index] === op) {
      index++
      const right = atom()
      const decisive = op === "|"
      value =
        value === decisive || right === decisive
          ? decisive
          : value === undefined || right === undefined
            ? undefined
            : !decisive
    }
    return value
  }
  try {
    const value = group()
    return index === tokens.length ? value : undefined
  } catch {
    return undefined
  }
}

export function portRequirements(
  p: Pick<Project, "portRules">,
  name: string,
  target: string,
  host: string,
) {
  const rules = p.portRules?.filter((r) => r.name === name) ?? []
  const required = new Set<string>()
  const unknown = new Set<string>()
  if (!rules.length) required.add(target)
  for (const rule of rules) {
    const arch = rule.host ? host : target
    const match = rule.platform
      ? platformMatches(rule.platform, target, host)
      : true
    if (match === true) required.add(arch)
    else if (match === undefined) unknown.add(arch)
  }
  for (const arch of required) unknown.delete(arch)
  return { required: [...required], unknown: [...unknown] }
}
