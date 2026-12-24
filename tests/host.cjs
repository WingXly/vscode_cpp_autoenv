const vscode = require("vscode")
const fs = require("node:fs")
const assert = require("node:assert/strict")
exports.run = async function () {
  const ext = vscode.extensions.getExtension(
    "cpp-workbench.vscode-cpp-autoenv",
  )
  assert(ext)
  await vscode.commands.executeCommand("cppPlus.open")
  assert(ext.isActive)
  assert(
    vscode.window.tabGroups.all.some((g) =>
      g.tabs.some((t) => t.label === "vscode-cpp-autoenv"),
    ),
  )
  console.log("CPPPLUS_HOST_ACTIVATED")
  const stop = process.env.CPPPLUS_TEST_SIGNAL
  for (let i = 0; stop && !fs.existsSync(stop) && i < 150; i++)
    await new Promise((r) => setTimeout(r, 1000))
  if (stop) assert(fs.existsSync(stop))
}
