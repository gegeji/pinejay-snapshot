import i18next from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { productErrorDefinitions, productErrorResources } from './product-error-copy.js';
import { productErrorKeys, type ProductErrorCode, parseProductFailure } from './product-errors.js';
import { renderMessage } from './render.js';
import { supportedLocales } from './messages.js';

describe('four-language product error domain', () => {
  it('has the exact keys and interpolation parameters in each independent translation', async () => {
    expect(supportedLocales).toEqual(['zh-CN', 'en', 'zh-HK', 'ja']);
    const engine = i18next.createInstance();
    await engine.init({
      resources: productErrorResources,
      lng: 'zh-CN',
      fallbackLng: false,
      supportedLngs: Object.keys(productErrorResources),
      interpolation: { escapeValue: false },
    });
    const missing = vi.fn();
    for (const locale of Object.keys(productErrorResources) as Array<keyof typeof productErrorResources>) {
      const resources = productErrorResources[locale].translation.productError;
      expect(
        Object.keys(resources)
          .map((key) => `productError.${key}`)
          .sort(),
      ).toEqual(Object.keys(productErrorDefinitions).sort());
      await engine.changeLanguage(locale);
      for (const code of Object.keys(productErrorKeys) as ProductErrorCode[]) {
        const key = productErrorKeys[code];
        const paramsForCode = Object.fromEntries(
          Object.entries(productErrorDefinitions[key]).map(([name, type]) => [
            name,
            type === 'number' ? 503 : 'g-test',
          ]),
        );
        const failure = parseProductFailure({ code, message: { key, params: paramsForCode } });
        expect(failure).not.toBeNull();
        if (!failure) throw new Error('Invalid registered product failure');
        const leaf = failure.message.key.slice('productError.'.length) as keyof typeof resources;
        const params = [...resources[leaf].matchAll(/{{(\w+)}}/g)].map((match) => match[1]);
        expect(params.sort()).toEqual(Object.keys(productErrorDefinitions[failure.message.key]).sort());
        const rendered = renderMessage(engine, failure.message, missing);
        expect(rendered).not.toContain('{{');
        expect(rendered).not.toBe(failure.message.key);
        if (code === 'http_error' || code === 'nmem_http') expect(rendered).toContain('503');
      }
    }
    expect(missing).not.toHaveBeenCalled();
    const texts = Object.values(productErrorResources).map(
      (resource) => resource.translation.productError.taskCancelConfirmTimeout,
    );
    expect(new Set(texts).size).toBe(4);
  });
});
