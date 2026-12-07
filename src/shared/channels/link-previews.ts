import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage<true>();

export function contentDisablesLinkPreviews(content: unknown): boolean {
  return !!content && typeof content === 'object' && (content as { link_preview?: unknown }).link_preview === false;
}

export function deliverWithLinkPreviews<T>(disabled: boolean, send: () => Promise<T>): Promise<T> {
  return disabled ? scope.run(true, send) : send();
}

export function linkPreviewsDisabled(): boolean {
  return scope.getStore() === true;
}
