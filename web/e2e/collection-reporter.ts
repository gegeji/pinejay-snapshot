import type { FullConfig, FullResult, Reporter, Suite, TestError } from '@playwright/test/reporter';

export default class CollectionReporter implements Reporter {
  private count = 0;

  onBegin(_config: FullConfig, suite: Suite) {
    this.count = suite.allTests().length;
  }

  onError(error: TestError) {
    console.error(error.stack ?? error.message ?? error.value);
  }

  async onEnd(result: FullResult): Promise<{ status: FullResult['status'] }> {
    console.log(`Playwright collected ${this.count} tests.`);
    return { status: this.count === 0 ? 'failed' : result.status };
  }
}
