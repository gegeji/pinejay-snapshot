export class TokenBucket {
  private tokens: number;
  private lastMs: number;

  constructor(private readonly rpmLimit: number) {
    this.tokens = rpmLimit;
    this.lastMs = Date.now();
  }

  consume(): boolean {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  drain(): void {
    this.refill();
    this.tokens = 0;
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastMs;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.rpmLimit, this.tokens + (elapsed / 60_000) * this.rpmLimit);
    this.lastMs = now;
  }
}
