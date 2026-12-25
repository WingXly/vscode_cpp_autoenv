/** Pure package-name and APT command validation. */

export const list = (s: string) =>
  s
    .split(/[\n,]+/)
    .map((x) => x.trim())
    .filter(Boolean)

export function checkPort(s: string) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(s)) throw Error("无效 vcpkg 名称 " + s)
  return s
}

export function aptCommand(action: string, name: string) {
  if (
    typeof name !== "string" ||
    !/^[a-z0-9][a-z0-9.+-]+$/.test(name) ||
    /[+-]$/.test(name) ||
    !["install", "remove"].includes(action)
  )
    throw Error("无效 APT 请求")
  return ["sudo", "apt-get", action, name]
}
