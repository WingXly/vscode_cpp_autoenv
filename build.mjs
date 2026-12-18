import { build } from "esbuild"
import { readFile, writeFile } from "node:fs/promises"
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
]
for (const file of [
  "@vscode/codicons/LICENSE",
  "@vscode/codicons/LICENSE-CODE",
  "jsonc-parser/LICENSE.md",
  "react/LICENSE",
  "react-dom/LICENSE",
  "scheduler/LICENSE",
]) {
  attribution.push(file, await readFile("node_modules/" + file, "utf8"))
}
await writeFile("dist/ThirdPartyNotices.txt", attribution.join("\n\n"))
