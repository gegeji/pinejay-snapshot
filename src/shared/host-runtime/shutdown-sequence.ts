export type HostShutdownStep = 'ingress' | 'acceptedWork' | 'background' | 'containers' | 'delivery';

export type HostShutdownStepResults = Readonly<Record<HostShutdownStep, boolean>>;

export interface HostShutdownCoreSteps {
  closeAdmission(): void;
  beginBackgroundStop(): void;
  stopIngress(): Promise<boolean>;
  stopAcceptedWork(): Promise<boolean>;
  awaitBackground(): Promise<boolean>;
  stopContainers(): Promise<boolean>;
  stopDelivery(): Promise<boolean>;
  closeListenersAndStores(results: HostShutdownStepResults): Promise<boolean>;
}

export interface HostShutdownServices {
  seal(moment: 'signal' | 'delivery'): void;
  stopStaged(step: 'ingress' | 'accepted-work' | 'after-delivery', defaultTimeoutMs: number): Promise<boolean>;
}

export interface HostShutdownBounds {
  readonly ingressServiceMs: number;
  readonly acceptedWorkServiceMs: number;
  readonly afterDeliveryServiceMs: number;
}

const DEFAULT_HOST_SHUTDOWN_BOUNDS: HostShutdownBounds = Object.freeze({
  ingressServiceMs: 6_000,
  acceptedWorkServiceMs: 10_000,
  afterDeliveryServiceMs: 15_000,
});

async function settled(step: () => Promise<boolean>, onError: (error: unknown) => void): Promise<boolean> {
  try {
    return await step();
  } catch (error) {
    onError(error);
    return false;
  }
}

export class HostShutdownSequence {
  private signalled = false;
  private running: Promise<boolean> | undefined;

  constructor(
    private readonly core: HostShutdownCoreSteps,
    private readonly services: HostShutdownServices,
    private readonly onStepError: (step: string, error: unknown) => void,
    private readonly bounds: HostShutdownBounds = DEFAULT_HOST_SHUTDOWN_BOUNDS,
  ) {}

  signal(): void {
    if (this.signalled) return;
    this.signalled = true;
    this.guard('close admission', () => this.core.closeAdmission());
    this.guard('seal services', () => this.services.seal('signal'));
    this.guard('begin background stop', () => this.core.beginBackgroundStop());
  }

  run(): Promise<boolean> {
    this.running ??= this.runSteps();
    return this.running;
  }

  private guard(step: string, work: () => void): void {
    try {
      work();
    } catch (error) {
      this.onStepError(step, error);
    }
  }

  private step(name: string, work: () => Promise<boolean>): Promise<boolean> {
    return settled(work, (error) => this.onStepError(name, error));
  }

  private async runSteps(): Promise<boolean> {
    this.signal();
    const [coreIngress, serviceIngress] = await Promise.all([
      this.step('ingress', () => this.core.stopIngress()),
      this.step('ingress services', () => this.services.stopStaged('ingress', this.bounds.ingressServiceMs)),
    ]);
    const coreAccepted = await this.step('accepted work', () => this.core.stopAcceptedWork());
    const serviceAccepted = await this.step('accepted-work services', () =>
      this.services.stopStaged('accepted-work', this.bounds.acceptedWorkServiceMs),
    );
    const background = await this.step('background', () => this.core.awaitBackground());
    const containers = await this.step('containers', () => this.core.stopContainers());
    this.guard('seal delivery services', () => this.services.seal('delivery'));
    const coreDelivery = await this.step('delivery', () => this.core.stopDelivery());
    const serviceDelivery = await this.step('after-delivery services', () =>
      this.services.stopStaged('after-delivery', this.bounds.afterDeliveryServiceMs),
    );
    const results: HostShutdownStepResults = Object.freeze({
      ingress: coreIngress && serviceIngress,
      acceptedWork: coreAccepted && serviceAccepted,
      background,
      containers,
      delivery: coreDelivery && serviceDelivery,
    });
    const final = await this.step('listeners and stores', () => this.core.closeListenersAndStores(results));
    return Object.values(results).every(Boolean) && final;
  }
}
