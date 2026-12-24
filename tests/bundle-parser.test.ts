import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createRequire } from "node:module"
import Module from "node:module"
import { build } from "esbuild"

const require = createRequire(__filename)

test("使用构建配置打包后，Tree-sitter 仍能初始化并解析", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cpp-plus-bundle-"))
  try {
    const outfile = join(dir, "parser-smoke.cjs")
    await build({
      entryPoints: ["tests/fixtures/bundle-parser-smoke.ts"],
      outfile,
      bundle: true,
      platform: "node",
      target: "node20",
      logLevel: "silent",
      alias: { "web-tree-sitter": require.resolve("web-tree-sitter") },
    })
    await copyFile(require.resolve("web-tree-sitter/tree-sitter.wasm"),join(dir,"tree-sitter.wasm"))
    await copyFile("node_modules/@lumis-sh/wasm-cmake/tree-sitter-cmake.wasm",join(dir,"tree-sitter-cmake.wasm"))
    const output = execFileSync(process.execPath, [outfile], {
      cwd: dir,
      encoding: "utf8",
    })
    assert.match(output, /BUNDLE_PARSER_OK/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("实际 dist/extension.js 打包产物可初始化 Tree-sitter", async () => {
  execFileSync(process.execPath, ["build.mjs"], {
    cwd: process.cwd(),
    stdio: "ignore",
  })
  // Only the extension entry point is under test; VS Code APIs are not
  // touched by the diagnostic parser hook.
  const original = (Module as any)._load
  ;(Module as any)._load = function (request: string) {
    if (request === "vscode")
      return new Proxy(
        {},
        {
          get: (_target, key) =>
            key === "__esModule"
              ? true
              : () => {
                  throw Error("unexpected vscode API call in parser test")
                },
        },
      )
    return original.apply(this, arguments)
  }
  try {
    const ext = require(join(process.cwd(), "dist", "extension.js"))
    await ext.__initCmakeSyntaxForTest()
    const syntax = ext.__parseCmakeSyntaxForTest(
      "project(app CXX)\nif(TRUE)\nadd_executable(app main.cpp)\nendif()\n",
    )
    assert.equal(syntax.hasError, false)
    assert.equal(syntax.nodes.some((n: any) => n.kind === "if"), true)
  } finally {
    ;(Module as any)._load = original
  }
})
