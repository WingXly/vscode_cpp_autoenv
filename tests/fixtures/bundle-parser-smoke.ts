import { initCmakeSyntax, parseCmakeSyntax } from "../../src/cmakeSyntax"

async function main() {
  await initCmakeSyntax()
  const syntax = parseCmakeSyntax(
    [
      "project(app CXX)",
      "if(TRUE)",
      "  add_executable(app main.cpp)",
      "else()",
      "  add_executable(other main.cpp)",
      "endif()",
      "",
    ].join("\n"),
  )
  if (syntax.hasError) throw Error("unexpected syntax error")
  const block = syntax.nodes.find((n) => n.kind === "if")
  if (!block || block.kind !== "if" || block.branches.length !== 2)
    throw Error("if branches were not preserved")
  process.stdout.write("BUNDLE_PARSER_OK\n")
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
