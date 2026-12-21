import type { Options } from "./model"

export const assetCaches = [
  ["清华大学镜像站", "https://mirrors.tuna.tsinghua.edu.cn/vcpkg-ce/cache/"],
  ["中国科学技术大学镜像站", "https://mirrors.ustc.edu.cn/vcpkg/assets/"],
] as const

export const proxies = ["https://gh-proxy.com/", "https://ghproxy.net/"]

export function mirrorSource(o: Options) {
  const url = o.assetMirror
  if (!url) return ""
  if (proxies.includes(url)) {
    // vcpkg shell-escapes the positional arguments. Never interpolate user input
    // into the command, or pass private registries / signed query strings on.
    return `x-script,sh -c 'printf "%s\\n" "$1" | grep -Eq "^https://github[.]com/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+/(archive|releases/download|commit)/[a-zA-Z0-9_./+-]+([?]full_index=1)?$" && curl -q -fsSL --proto =https --connect-timeout 8 --max-time 180 --speed-limit 1024 --speed-time 20 --output "$2" "${url}$1"' cpp-plus {url} {dst}`
  }
  if (!/^https:\/\/[a-zA-Z0-9.-]+(:\d+)?(\/[a-zA-Z0-9_.~-]*)*$/.test(url))
    throw Error("请填写 HTTPS 资产缓存地址，不要包含凭据、参数或命令")
  return "x-azurl," + new URL(url).href.replace(/\/?$/, "/") + ",,read"
}
