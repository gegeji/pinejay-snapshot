export class HostShutdownOnce {
  private shutdownPromise: Promise<void> | undefined;

  constructor(private readonly stopAcceptingStarts: () => void) {}

  isRequested(): boolean {
    return this.shutdownPromise !== undefined;
  }

  request(shutdown: () => Promise<void>): Promise<void> {
    this.stopAcceptingStarts();
    if (!this.shutdownPromise) {
      let resolveShutdown!: () => void;
      let rejectShutdown!: (error: unknown) => void;
      this.shutdownPromise = new Promise<void>((resolve, reject) => {
        resolveShutdown = resolve;
        rejectShutdown = reject;
      });
      void Promise.resolve().then(shutdown).then(resolveShutdown, rejectShutdown);
    }
    return this.shutdownPromise;
  }
}
