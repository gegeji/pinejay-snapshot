export class InboundStartupAdmission {
  private state: 'starting' | 'open' | 'stopped' = 'starting';
  private release!: () => void;
  private readonly decided = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  openAfterReady(): void {
    if (this.state === 'stopped') throw new Error('Cannot open inbound admission after shutdown');
    if (this.state === 'open') return;
    this.state = 'open';
    this.release();
  }

  stopForShutdown(): void {
    if (this.state === 'stopped') return;
    this.state = 'stopped';
    this.release();
  }

  async waitUntilReadyOrStopped(): Promise<boolean> {
    await this.decided;
    return this.state === 'open';
  }
}
