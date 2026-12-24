import { Graph, layout, type Point } from "@dagrejs/dagre"
import type { CmakeGraph, CmakeGraphNode } from "./cmakeGraph"

export const nodeWidth = 218,
  nodeHeight = 70
export const related = (node: CmakeGraphNode) => !!(node.build || node.test)

export function arrange(graph: CmakeGraph, all: boolean, vertical: boolean) {
  const nodes = graph.nodes.filter((n) => all || related(n))
  const byPath = new Map(nodes.map((n) => [n.path, n]))
  const g = new Graph<
    object,
    { width: number; height: number; x?: number; y?: number },
    { points?: Point[] }
  >({ multigraph: true })
  g.setGraph({
    rankdir: vertical ? "TB" : "LR",
    nodesep: 28,
    ranksep: 74,
    edgesep: 18,
    ranker: "longest-path",
  })
  function insert(path: string) {
    if (!g.hasNode(path))
      g.setNode(path, { width: nodeWidth, height: nodeHeight })
  }
  for (const n of nodes) if (related(n)) insert(n.path)
  const edges = graph.edges.filter(
    (e) => byPath.has(e.from) && byPath.has(e.to),
  )
  edges.forEach((e, i) => {
    insert(e.from)
    insert(e.to)
    g.setEdge(e.from, e.to, {}, String(i))
  })
  if (g.nodeCount()) layout(g)
  const loose = nodes.filter((n) => !g.hasNode(n.path))
  const cols = Math.min(vertical ? 2 : 4, loose.length)
  const gridWidth = Math.max(0, cols * (nodeWidth + 20) - 20)
  const main = g.graph() as { width?: number; height?: number }
  const width = Math.max(main.width ?? 0, gridWidth)
  const dx = (width - (main.width ?? 0)) / 2
  const divider = (main.height ?? 0) + (g.nodeCount() ? 32 : 0)
  const height = loose.length
    ? divider + 36 + Math.ceil(loose.length / cols) * (nodeHeight + 16) - 16
    : (main.height ?? 0)
  const boxes = nodes
    .filter((n) => g.hasNode(n.path))
    .map((n) => {
      const p = g.node(n.path)
      return { n, x: p.x! + dx - nodeWidth / 2, y: p.y! - nodeHeight / 2 }
    })
  loose.forEach((n, i) =>
    boxes.push({
      n,
      x: (width - gridWidth) / 2 + (i % cols) * (nodeWidth + 20),
      y: divider + 36 + Math.floor(i / cols) * (nodeHeight + 16),
    }),
  )
  const lines = edges.map((e, i) => {
    const points = g.edge(e.from, e.to, String(i)).points!
    // Keep short branches clear of rounded corners. Retain Dagre's bends
    // for long paths, loops and parallel build/test references.
    if (points.length === 3 && g.outEdges(e.from, e.to)?.length === 1) {
      const a = g.node(e.from),
        b = g.node(e.to)
      const x = a.x! + dx,
        y = a.y!,
        u = b.x! + dx,
        v = b.y!
      if (!vertical && u > x) {
        const mid = (x + u) / 2
        return {
          e,
          d: `M${x + nodeWidth / 2} ${y} C${mid} ${y} ${mid} ${v} ${u - nodeWidth / 2} ${v}`,
        }
      }
      if (vertical && v > y) {
        const mid = (y + v) / 2
        return {
          e,
          d: `M${x} ${y + nodeHeight / 2} C${x} ${mid} ${u} ${mid} ${u} ${v - nodeHeight / 2}`,
        }
      }
    }
    const [start, ...rest] = points
    let d = "M" + (start.x + dx) + " " + start.y
    rest.forEach((p, j) => {
      const next = rest[j + 1]
      d += next
        ? " Q" +
          (p.x + dx) +
          " " +
          p.y +
          " " +
          ((p.x + next.x) / 2 + dx) +
          " " +
          (p.y + next.y) / 2
        : " L" + (p.x + dx) + " " + p.y
    })
    return { e, d }
  })
  return { boxes, lines, width, height, divider, isolated: loose.length }
}
