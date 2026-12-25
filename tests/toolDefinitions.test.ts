import { test } from "node:test"
import assert from "node:assert/strict"
import {
  TOOL_IDS,
  toolById,
  toolDefinitions,
  toolPageDefinitions,
} from "../src/tools"
import { linuxToolInstaller, linuxToolPackages } from "../src/host/tools"
import { aptCommand } from "../src/packages/commands"

test("工具定义独立描述检测方式，前端清单不含 vcpkg 独立卡片", () => {
  assert.deepEqual(toolDefinitions.map((definition) => definition.id), [...TOOL_IDS])
  assert.equal(new Set(TOOL_IDS).size, TOOL_IDS.length)
  for (const definition of toolDefinitions) {
    if (definition.probe.kind === "version") {
      assert.ok(definition.probe.args.length > 0)
      if (definition.id === "zip" || definition.id === "unzip")
        assert.deepEqual(definition.probe.args, ["-v"])
      else assert.deepEqual(definition.probe.args, ["--version"])
    } else {
      assert.equal(definition.id, "vcpkg")
    }
  }
  assert.ok(toolPageDefinitions.every((definition) => definition.id !== "vcpkg"))
  assert.equal(toolPageDefinitions.length, toolDefinitions.length - 1)
  assert.equal(toolById("cmake")?.id, "cmake")
  assert.equal(toolById("vcpkg")?.probe.kind, "vcpkg")
  assert.equal(toolById("constructor"), undefined, "不读取原型继承键")
  assert.equal(toolById("unknown"), undefined)
})

test("Linux 安装适配器按工具标识选择 Debian 通道，不依赖定义模块的安装字段", () => {
  for (const id of TOOL_IDS) {
    const pkg = linuxToolPackages[id]
    assert.ok(pkg, id + " 应有 Linux 安装映射")
    assert.equal(linuxToolInstaller.packageFor(id), pkg)
    assert.deepEqual(
      linuxToolInstaller.installCommand(id),
      aptCommand("install", pkg),
    )
  }
  assert.equal(linuxToolInstaller.packageFor("constructor" as never), undefined)
  assert.equal(linuxToolInstaller.installCommand("constructor" as never), undefined)
  // 工具定义本身不携带 Debian 包名；安装渠道通过适配器提供。
  assert.ok(
    toolDefinitions.every(
      (definition) => !("apt" in definition) && !("package" in definition),
    ),
  )
})
