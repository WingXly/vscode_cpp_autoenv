import { pack } from "./model"
export type Status =
  "missing" | "queued" | "installing" | "installed" | "pending" | "failed"
export type Inventory = Record<string, { state: Status; error?: string }>
export class Installer {
  private states: Inventory = {}
  private queue: string[] = []
  private running = 0
  constructor(
    private visible: (id: string) => boolean,
    private install: (id: string) => PromiseLike<unknown>,
    private publish: (items: Inventory) => void,
  ) {}
  refresh() {
    for (const id of Object.keys(pack)) {
      const old = this.states[id]?.state
      if (this.visible(id)) this.states[id] = { state: "installed" }
      else if (!old || old === "installed")
        this.states[id] = { state: "missing" }
    }
    this.publish({ ...this.states })
  }
  request(which: string) {
    this.refresh()
    for (const [id, { state }] of Object.entries(this.states)) {
      if (state !== "missing" && state !== "failed") continue
      if (
        which !== id &&
        which !== "all" &&
        !(which === "retry" && state === "failed")
      )
        continue
      this.states[id] = { state: "queued" }
      this.queue.push(id)
    }
    this.pump()
  }
  private pump() {
    while (this.running < 3 && this.queue.length) {
      const id = this.queue.shift()!
      if (this.visible(id)) {
        this.states[id] = { state: "installed" }
        continue
      }
      this.running++
      this.states[id] = { state: "installing" }
      void this.run(id)
    }
    this.publish({ ...this.states })
  }
  private async run(id: string) {
    try {
      await this.install(id)
      this.states[id] = { state: this.visible(id) ? "installed" : "pending" }
    } catch (e) {
      this.states[id] = this.visible(id)
        ? { state: "installed" }
        : { state: "failed", error: e instanceof Error ? e.message : String(e) }
    } finally {
      this.running--
      this.pump()
    }
  }
}
