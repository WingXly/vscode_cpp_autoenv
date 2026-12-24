import { test } from "node:test"
import assert from "node:assert/strict"
import { arrange, nodeWidth, nodeHeight } from "../src/graphLayout"
import type { CmakeGraph } from "../src/cmakeGraph"

const graph: CmakeGraph = {
  files: [],
  nodes: [
    { path: "app", build: "entry", test: "entry" },
    { path: "lib", build: "on", test: "on" },
    { path: "include", build: "on" },
    { path: "portable", build: "unknown" },
    { path: "other" },
    { path: "more" },
  ],
  selected: { build: "app", test: "app" },
  diagnostics: [],
  ownedFiles: [],
  edges: [
    { from: "app", to: "lib", line: 1, role: "build", status: "on" },
    { from: "app", to: "lib", line: 1, role: "test", status: "on" },
    { from: "lib", to: "include", line: 2, role: "build", status: "on" },
    { from: "lib", to: "portable", line: 3, role: "build", status: "unknown" },
  ],
}
test("当前关系图保留双入口连线，全部视图将孤立文件单独排列", () => {
  for (const vertical of [true, false]) {
    const current = arrange(graph, false, vertical)
    assert.equal(current.boxes.length, 4)
    assert.equal(current.lines.length, 4)
    assert.notEqual(current.lines[0].d, current.lines[1].d)
    const all = arrange(graph, true, vertical)
    assert.equal(all.isolated, 2)
    for (const { x, y, n } of all.boxes) {
      assert.ok(
        x >= 0 &&
          y >= 0 &&
          x + nodeWidth <= all.width &&
          y + nodeHeight <= all.height,
      )
      assert.equal(y > all.divider, !n.build)
    }
  }
})
test("没有入口或连线时所有文件仍可定位", () => {
  const scene = arrange(
    {
      ...graph,
      selected: {},
      nodes: graph.nodes.map(({ path }) => ({ path })),
      edges: [],
    },
    true,
    false,
  )
  assert.equal(scene.isolated, graph.nodes.length)
  assert.equal(scene.boxes.length, graph.nodes.length)
  assert.ok(scene.height > 0 && scene.width > 0)
})
