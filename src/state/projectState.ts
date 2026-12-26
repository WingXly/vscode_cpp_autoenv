import { createHash } from "node:crypto"
import { join } from "node:path"
import type { Options } from "../model"
import type { Scope } from "../scope"
import { isModeId, modeStrategy, type ModeId } from "../build/modes"

/** Minimal VS Code Memento surface; tests can substitute a serialising store. */
export type StateStore = {
  get<T>(key: string): T | undefined
  update(key: string, value: unknown): PromiseLike<void> | void
}

export type EntryRole = "build" | "test"

/**
 * Per-workspace project state. Keys, hashing and sentinel values stay in this
 * module so callers express transitions ("files were committed", "undo") and
 * never construct key suffixes themselves.
 */
export class ProjectStateRepository {
  constructor(
    private readonly store: StateStore,
    private readonly storageDir: string,
  ) {}

  /** Stable hash of the workspace root; old state must remain readable. */
  projectKey(root: string): string {
    return createHash("sha256").update(root).digest("hex")
  }

  private key(root: string, suffix = ""): string {
    return this.projectKey(root) + suffix
  }

  snapshotPath(root: string): string {
    return join(this.storageDir, this.projectKey(root) + ".json")
  }

  options(root: string): Partial<Options> | undefined {
    const saved = this.store.get<Partial<Options>>(this.key(root))
    if (!saved || isModeId(saved.mode)) return saved
    // A missing key lets discover() keep its detected mode. Do not mutate
    // the workspace store or overwrite the detected value with undefined.
    const { mode, ...preferences } = saved
    return preferences
  }

  selectedMode(root: string): ModeId | undefined {
    const stored = this.store.get<string>(this.key(root, ".mode"))
    if (isModeId(stored)) return stored
    const saved = this.options(root)?.mode
    return isModeId(saved) ? saved : undefined
  }

  buildEntry(root: string): string | undefined {
    return this.store.get<string>(this.key(root, ".buildEntry"))
  }

  testEntry(root: string): string | undefined {
    return this.store.get<string>(this.key(root, ".testEntry"))
  }

  ownedFiles(root: string): string[] {
    return this.store.get<string[]>(this.key(root, ".ownedFiles")) ?? []
  }

  verified(root: string): string | undefined {
    return this.store.get<string>(this.key(root, ".verified"))
  }

  builtEntry(root: string): string | undefined {
    return this.store.get<string>(this.key(root, ".builtEntry"))
  }

  needsConfigure(root: string): boolean {
    return !!this.store.get<boolean>(this.key(root, ".needsConfigure"))
  }

  failedWrite(root: string): boolean {
    return !!this.store.get<boolean>(this.key(root, ".failedWrite"))
  }

  backup(root: string): string | undefined {
    return this.store.get<string>(this.key(root, ".backup"))
  }

  before(root: string): Partial<Options> | null | undefined {
    return this.store.get<Partial<Options> | null>(this.key(root, ".before"))
  }

  dependencySource(root: string): string | undefined {
    return this.store.get<string>(this.key(root, ".dependencySource"))
  }

  // ---- scan normalisation -------------------------------------------------

  async clearStaleBuildEntry(root: string): Promise<void> {
    await this.store.update(this.key(root, ".buildEntry"), "")
  }

  async clearStaleTestEntry(root: string): Promise<void> {
    await this.store.update(this.key(root, ".testEntry"), undefined)
  }

  async setOwnedFiles(root: string, files: string[]): Promise<void> {
    await this.store.update(this.key(root, ".ownedFiles"), files)
  }

  async retireBackup(root: string): Promise<void> {
    await this.store.update(this.key(root, ".backup"), undefined)
  }

  // ---- selection and mode -------------------------------------------------

  async setEntry(root: string, role: EntryRole, file: string): Promise<void> {
    await this.store.update(this.key(root, "." + role + "Entry"), file)
  }

  async setMode(root: string, mode: ModeId): Promise<void> {
    await this.store.update(this.key(root, ".mode"), mode)
  }

  async clearMode(root: string): Promise<void> {
    await this.store.update(this.key(root, ".mode"), undefined)
  }

  async clearBuiltEntry(root: string): Promise<void> {
    await this.store.update(this.key(root, ".builtEntry"), undefined)
  }

  // ---- commits ------------------------------------------------------------

  /** Write-ahead record after project files were committed. */
  async recordFilesCommitted(
    root: string,
    previous: Partial<Options> | undefined,
  ): Promise<void> {
    await this.store.update(this.key(root, ".before"), previous ?? null)
    await this.store.update(this.key(root, ".failedWrite"), true)
  }

  /** Local edit records the previous options without marking a failed write. */
  async recordLocalCommit(
    root: string,
    previous: Partial<Options> | undefined,
  ): Promise<void> {
    await this.store.update(this.key(root, ".before"), previous ?? null)
  }

  /**
   * Record the regular post-apply state in the existing order: built entry,
   * verified revision, needsConfigure, options, dependency source, mode.
   */
  async completeApply(
    root: string,
    options: Options,
    state: { scope: Scope; dependencySource: string },
  ): Promise<void> {
    const cmake = modeStrategy(options.mode).cmake
    if (!cmake) await this.clearBuiltEntry(root)
    if (state.scope === "full")
      await this.store.update(this.key(root, ".verified"), undefined)
    if (cmake && state.scope !== "settings")
      await this.store.update(
        this.key(root, ".needsConfigure"),
        state.scope === "dependencies",
      )
    await this.store.update(this.key(root), options)
    if (cmake)
      await this.store.update(
        this.key(root, ".dependencySource"),
        state.dependencySource,
      )
    await this.setMode(root, options.mode)
  }

  async markVerified(root: string, revision: string): Promise<void> {
    await this.store.update(this.key(root, ".verified"), revision)
  }

  async markBuiltEntry(root: string, entry: string): Promise<void> {
    await this.store.update(this.key(root, ".builtEntry"), entry)
  }

  async markNeedsConfigure(root: string, value = true): Promise<void> {
    await this.store.update(this.key(root, ".needsConfigure"), value)
  }

  async clearFailedWrite(root: string): Promise<void> {
    await this.store.update(this.key(root, ".failedWrite"), undefined)
  }

  async setOptions(root: string, options: Options): Promise<void> {
    await this.store.update(this.key(root), options)
  }

  // ---- discard / undo -----------------------------------------------------

  /** Restore the options recorded before the last committed file change. */
  async rollbackOptions(root: string): Promise<void> {
    await this.store.update(
      this.key(root),
      this.before(root) ?? undefined,
    )
  }

  async finishDiscard(
    root: string,
    state: {
      rollback: boolean
      restored: boolean
      /** Invoked after state writes but before mode/builtEntry cleanup, as before. */
      removeSnapshot?: () => Promise<void>
    },
  ): Promise<void> {
    if (state.rollback || state.restored) {
      if (state.rollback) await this.rollbackOptions(root)
      await this.store.update(this.key(root, ".verified"), undefined)
      await this.store.update(this.key(root, ".needsConfigure"), undefined)
      await this.store.update(this.key(root, ".failedWrite"), undefined)
      if (state.restored)
        await this.store.update(this.key(root, ".backup"), undefined)
      if (state.rollback) await state.removeSnapshot?.()
    }
    await this.clearMode(root)
    if (state.rollback) await this.clearBuiltEntry(root)
  }

  async finishUndo(root: string): Promise<void> {
    await this.clearBuiltEntry(root)
    await this.clearFailedWrite(root)
    await this.store.update(this.key(root, ".verified"), undefined)
    await this.clearMode(root)
    await this.store.update(this.key(root, ".needsConfigure"), undefined)
    await this.store.update(this.key(root), this.before(root) ?? undefined)
  }
}
