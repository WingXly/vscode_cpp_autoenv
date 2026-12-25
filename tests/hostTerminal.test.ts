import { test } from "node:test"
import assert from "node:assert/strict"
import {
  aptSimulation,
  commandDisplay,
  interactiveShell,
  terminalSucceeded,
} from "../src/host/terminal"

test("交互终端命令展示对含空白参数的项加引号，并识别 APT 模拟", () => {
  assert.equal(
    commandDisplay(["sudo", "apt-get", "install", "libfmt-dev"]),
    "sudo apt-get install libfmt-dev",
  )
  assert.equal(
    commandDisplay(["chmod", "u+x", "--", "/opt/vcpkg/vcpkg"]),
    "chmod u+x -- /opt/vcpkg/vcpkg",
  )
  assert.equal(
    commandDisplay(["sudo", "apt-get", "install", "name with space"]),
    'sudo apt-get install "name with space"',
  )
  assert.deepEqual(aptSimulation(["sudo", "apt-get", "install", "fmt"]), {
    action: "install",
    name: "fmt",
  })
  assert.deepEqual(aptSimulation(["sudo", "apt-get", "remove", "fmt"]), {
    action: "remove",
    name: "fmt",
  })
  assert.equal(aptSimulation(["cmake", "--version"]), undefined)
})

test("交互终端通过 bash 参数数组运行命令，退出码与窗口保持规则不变", () => {
  const parts = ["sudo", "apt-get", "install", "fmt"]
  const close = interactiveShell(parts, true)
  assert.equal(close.shellPath, "/bin/bash")
  assert.equal(close.shellArgs[0], "-c")
  assert.match(close.shellArgs[1], /if \[ "\$rc" = 0 \]; then exit 0; fi;/)
  assert.match(close.shellArgs[1], /read -rp "Enter to close"; exit "\$rc"/)
  assert.deepEqual(close.shellArgs.slice(2), ["cpp-plus", ...parts])

  const wait = interactiveShell(parts, false)
  assert.doesNotMatch(wait.shellArgs[1], /then exit 0/)
  assert.deepEqual(wait.shellArgs.slice(2), ["cpp-plus", ...parts])
})

test("终端仅在退出码 0、工作区仍受信且根目录仍打开时继续后续操作", () => {
  assert.equal(terminalSucceeded(0, true, true), true)
  assert.equal(terminalSucceeded(0, false, true), false)
  assert.equal(terminalSucceeded(0, true, false), false)
  assert.equal(terminalSucceeded(1, true, true), false)
  assert.equal(terminalSucceeded(undefined, true, true), false)
})
