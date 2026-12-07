export const FAILURE_CLASSES = ['input', 'upstream-transient', 'upstream-quota', 'config', 'internal'] as const;

export type FailureClass = (typeof FAILURE_CLASSES)[number];

export interface Failure {
  class: FailureClass;
  code: string;
  message: string;
}

export class ExtensionFailure extends Error {
  constructor(
    readonly failureClass: FailureClass,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ExtensionFailure';
  }
}

export function classifyExtensionFailure(error: unknown): FailureClass {
  return error instanceof ExtensionFailure ? error.failureClass : 'internal';
}

export function extensionFailureSeverity(failureClass: FailureClass): 'info' | 'warn' | 'error' {
  switch (failureClass) {
    case 'input':
      return 'info';
    case 'upstream-transient':
      return 'warn';
    case 'upstream-quota':
      return 'warn';
    case 'config':
      return 'error';
    case 'internal':
      return 'error';
  }
}
