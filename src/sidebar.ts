import * as v from "vscode"
import { basename } from "node:path"
import { statSync } from "node:fs"
import {
  Entry,
  Navigation,
  Route,
  Section,
  navigationEntries,
  toolCommands,
} from "./navigation"

export function createSidebar(
  ctx: v.ExtensionContext,
  navigate: (route: Route, add?: boolean) => void,
  remind: () => void,
) {
  const changed = new v.EventEmitter<Entry | undefined>()
  let entries: Entry[] = []
  const parents = new Map<Entry, Entry | undefined>()
  const tree = v.window.createTreeView<Entry>("cppPlus.navigator", {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getChildren: (item) => item?.children ?? (item ? [] : entries),
      getParent: (item) => parents.get(item),
      getTreeItem(entry) {
        const state = !entry.children?.length
          ? v.TreeItemCollapsibleState.None
          : entry.route.target
            ? v.TreeItemCollapsibleState.Collapsed
            : v.TreeItemCollapsibleState.Expanded
        const item = new v.TreeItem(entry.label, state)
        item.id = JSON.stringify(entry.route)
        item.iconPath = new v.ThemeIcon(entry.icon)
        if (entry.count !== undefined) item.description = String(entry.count)
        item.contextValue = entry.context
        item.command = {
          command: "cppPlus.navigate",
          title: entry.label,
          arguments: [entry.route],
        }
        return item
      },
    },
  })
  const toolsChanged = new v.EventEmitter<v.TreeItem | undefined>()
  let manual = false
  const tools = v.window.createTreeView<v.TreeItem>("cppPlus.start", {
    treeDataProvider: {
      onDidChangeTreeData: toolsChanged.event,
      getChildren: () =>
        toolCommands
          .filter(({ id }) => !manual || (id !== "verify" && id !== "batch"))
          .map(({ id, label, icon }) => {
            const item = new v.TreeItem(label)
            item.iconPath = new v.ThemeIcon(icon)
            item.command = { command: "cppPlus." + id, title: label }
            return item
          }),
      getTreeItem: (item) => item,
    },
  })
  let previous = ""
  let selected: Route | undefined
  function highlight() {
    if (!tree.visible || !selected) return
    const { tab, target, section, file } = selected
    const match = [...parents.keys()].find(
      ({ route: r }) =>
        r.tab === tab &&
        r.target === target &&
        r.section === section &&
        r.file === file,
    )
    if (match)
      void tree
        .reveal(match, {
          select: true,
          focus: false,
          expand: !!match.children?.length,
        })
        .then(undefined, () => {
          /* The tree can be hidden or refreshed during reveal. */
        })
  }
  function sync(nav: Navigation, route?: Route) {
    const signature = JSON.stringify(nav)
    const refresh = previous !== signature
    const moved = JSON.stringify(route) !== JSON.stringify(selected)
    selected = route
    if (refresh) {
      previous = signature
      if (manual !== (nav.mode === "Manual")) {
        manual = nav.mode === "Manual"
        toolsChanged.fire(undefined)
      }
      entries = navigationEntries(nav)
      parents.clear()
      function index(nodes: Entry[], parent?: Entry) {
        for (const entry of nodes) {
          parents.set(entry, parent)
          if (entry.children) index(entry.children, entry)
        }
      }
      index(entries)
      tree.description = basename(nav.root)
      changed.fire(undefined)
    }
    if (refresh || moved) highlight()
  }

  // globalState may survive an uninstall. A fresh installation creates a new manifest.
  const key = "cppPlus.openedSidebar"
  const created = statSync(ctx.asAbsolutePath("package.json"), {
    throwIfNoEntry: false,
  })?.birthtimeMs
  const install = JSON.stringify([
    ctx.extensionPath,
    ctx.extension.packageJSON.version,
    created,
  ])
  let visited = ctx.globalState.get(key) === install
  function onVisible() {
    if (!visited && (tree.visible || tools.visible)) {
      visited = true
      remind()
      void ctx.globalState.update(key, install)
    }
    highlight()
  }
  function add(id: string, section?: Section) {
    return v.commands.registerCommand("cppPlus." + id, (entry?: Entry) => {
      if (!entry || !parents.has(entry) || !entry.context) return
      navigate(
        { ...entry.route, section: section ?? entry.route.section },
        true,
      )
    })
  }
  ctx.subscriptions.push(
    changed,
    toolsChanged,
    tree,
    tools,
    v.commands.registerCommand("cppPlus.navigate", (route: Route) =>
      navigate(route),
    ),
    add("addSource", "sources"),
    add("addInclude", "includes"),
    add("addLink", "links"),
    add("addEntry"),
    tree.onDidChangeVisibility(onVisible),
    tools.onDidChangeVisibility(onVisible),
  )
  onVisible()
  return sync
}
