import { build } from "esbuild"
import { copyFile, readFile, writeFile } from "node:fs/promises"
const common = {
  bundle: true,
  minify: process.argv.includes("--release"),
  logLevel: "info",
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
await copyFile(
  "node_modules/web-tree-sitter/tree-sitter.wasm",
  "dist/tree-sitter.wasm",
)
await copyFile(
  "node_modules/@lumis-sh/wasm-cmake/tree-sitter-cmake.wasm",
  "dist/tree-sitter-cmake.wasm",
)
await writeFile("dist/ThirdPartyNotices.txt", attribution.join("\n\n"))
