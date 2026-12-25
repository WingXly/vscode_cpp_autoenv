/**
 * Host-independent tool definitions. They describe what each tool is and how
 * the host detects it; installing a tool is a platform adapter concern and
 * lives outside this module.
 */
export const TOOL_IDS = [
  "gcc",
  "g++",
  "clang",
  "clang++",
  "clangd",
  "clang-format",
  "cmake-format",
  "cmake",
  "make",
  "ninja",
  "gdb",
  "bear",
  "pkg-config",
  "vcpkg",
  "git",
  "curl",
  "zip",
  "unzip",
] as const

export type ToolId = (typeof TOOL_IDS)[number]

export type ToolProbe =
  | { readonly kind: "version"; readonly args: readonly string[] }
  | { readonly kind: "vcpkg" }

export type ToolDefinition = {
  readonly id: ToolId
  readonly probe: ToolProbe
}

export const toolDefinitions: readonly ToolDefinition[] = [
  { id: "gcc", probe: { kind: "version", args: ["--version"] } },
  { id: "g++", probe: { kind: "version", args: ["--version"] } },
  { id: "clang", probe: { kind: "version", args: ["--version"] } },
  { id: "clang++", probe: { kind: "version", args: ["--version"] } },
  { id: "clangd", probe: { kind: "version", args: ["--version"] } },
  { id: "clang-format", probe: { kind: "version", args: ["--version"] } },
  { id: "cmake-format", probe: { kind: "version", args: ["--version"] } },
  { id: "cmake", probe: { kind: "version", args: ["--version"] } },
  { id: "make", probe: { kind: "version", args: ["--version"] } },
  { id: "ninja", probe: { kind: "version", args: ["--version"] } },
  { id: "gdb", probe: { kind: "version", args: ["--version"] } },
  { id: "bear", probe: { kind: "version", args: ["--version"] } },
  { id: "pkg-config", probe: { kind: "version", args: ["--version"] } },
  { id: "vcpkg", probe: { kind: "vcpkg" } },
  { id: "git", probe: { kind: "version", args: ["--version"] } },
  { id: "curl", probe: { kind: "version", args: ["--version"] } },
  { id: "zip", probe: { kind: "version", args: ["-v"] } },
  { id: "unzip", probe: { kind: "version", args: ["-v"] } },
]

const byId = new Map<string, ToolDefinition>(
  toolDefinitions.map((definition) => [definition.id, definition]),
)

export function toolById(id: unknown): ToolDefinition | undefined {
  return typeof id === "string" ? byId.get(id) : undefined
}

/** Tools shown in the generic tool list; vcpkg has its own status card. */
export const toolPageDefinitions = toolDefinitions.filter(
  (definition) => definition.probe.kind !== "vcpkg",
)
