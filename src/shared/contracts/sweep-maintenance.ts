export interface SweepMaintenanceContext {
  now: Date;
}

export interface SweepMaintenanceTask {
  componentId: string;
  id: string;
  run(ctx: SweepMaintenanceContext): void | Promise<void>;
  /**
   * Bound the run when set. Absent means the task bounds itself or genuinely
   * has no meaningful ceiling; it does NOT mean "use a default", because a
   * default here would silently cut off a fetcher that was working correctly.
   */
  watchdogMs?: number;
  /**
   * The line logged when the run throws.
   *
   * Declared rather than derived from the id: these strings are operator-facing
   * and predate this contract, so deriving them would silently reword every
   * existing alert and search. Defaults to a qualified-id form for new tasks.
   */
  failureLabel?: string;
}

export interface SweepMaintenanceContribution {
  componentId: string;
  tasks: readonly SweepMaintenanceTask[];
}
