import { build } from "esbuild"
import { copyFile, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
// web-tree-sitter's ESM entry calls createRequire(import.meta.url), which is
// lost when bundled as CommonJS. Point esbuild at its CommonJS entry instead.
const webTreeSitterCjs = require.resolve("web-tree-sitter")
const common = {
  bundle: true,
  minify: process.argv.includes("--release"),
  logLevel: "info",
  alias: { "web-tree-sitter": webTreeSitterCjs },
}
await build({
  ...common,
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  mainFields: ["module", "main"],
  platform: "node",
  external: ["vscode"],
  target: "node20",
})
await build({
  ...common,
  entryPoints: ["src/web.tsx"],
  outfile: "dist/web.js",
  loader: { ".ttf": "file" },
  assetNames: "[name]",
  define: { "process.env.NODE_ENV": '"production"' },
})
const attribution = [
  "Microsoft Codicons — https://github.com/microsoft/vscode-codicons (unmodified font, bundled CSS)",
  "web-tree-sitter — https://github.com/tree-sitter/tree-sitter (MIT, WASM runtime)",
  "tree-sitter-cmake — https://github.com/uyha/tree-sitter-cmake (MIT grammar)",
  "@lumis-sh/wasm-cmake — https://github.com/leandrocp/lumis (MIT, prebuilt CMake WASM)",
]
for (const file of [
  "@dagrejs/dagre/LICENSE",
  "@dagrejs/graphlib/LICENSE",
  "@vscode/codicons/LICENSE",
  "@vscode/codicons/LICENSE-CODE",
  "jsonc-parser/LICENSE.md",
  "react/LICENSE",
  "react-dom/LICENSE",
  "scheduler/LICENSE",
  "web-tree-sitter/LICENSE",
  "@lumis-sh/wasm-cmake/LICENSE",
]) {
  attribution.push(file, await readFile("node_modules/" + file, "utf8"))
}
attribution.push(
  "tree-sitter-cmake upstream license (Uy Ha)",
  await readFile("third_party/tree-sitter-cmake-LICENSE", "utf8"),
)
await copyFile(
  "node_modules/web-tree-sitter/tree-sitter.wasm",
  "dist/tree-sitter.wasm",
)
await copyFile(
  "node_modules/@lumis-sh/wasm-cmake/tree-sitter-cmake.wasm",
  "dist/tree-sitter-cmake.wasm",
)
await writeFile("dist/ThirdPartyNotices.txt", attribution.join("\n\n"))
