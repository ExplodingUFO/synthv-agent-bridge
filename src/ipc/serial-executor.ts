import { BridgeBusyError } from "../errors.js";
import type { IpcBudget } from "./request-context.js";

/** One writer. Waiting callers can leave without releasing the active writer. */
export class SerialExecutor {
  private active = false;
  private readonly waiters = new Set<() => void>();

  public constructor(private readonly capacity = 64) {}

  public async run<T>(budget: IpcBudget, operation: () => Promise<T>): Promise<T> {
    budget.check();
    if (this.active) {
      if (this.waiters.size >= this.capacity) {
        throw new BridgeBusyError("The SynthV request queue is full.");
      }
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          this.waiters.delete(start);
          budget.signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          this.waiters.delete(start);
          reject(budget.interruption());
        };
        this.waiters.add(start);
        budget.signal.addEventListener("abort", cancel, { once: true });
      });
    }
    this.active = true;
    try {
      budget.check();
      return await operation();
    } finally {
      const next = this.waiters.values().next().value;
      if (next) next();
      else this.active = false;
    }
  }
}
