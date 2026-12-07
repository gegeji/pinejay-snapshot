import { message } from '../../src/shared/i18n/messages';
import type { MessageRef } from '../../src/shared/i18n/messages';
import { webI18n } from './i18n';
import { useTranslation } from 'react-i18next';
import { renderMessage } from '../../src/shared/i18n/render';

message('problems.banner.window', { n: 12 });
message('kind.container-exited', { code: 137 });
message('kind.tool-call-failed', { tool: 'read_file' });
message('runtimeCopy.containerCode', { code: 137 });
// @ts-expect-error event parameters retain their numeric contract.
message('runtimeCopy.containerCode', { code: '137' });
// @ts-expect-error explicit legacy locales must be supported by this application.
renderMessage(webI18n, message('runtimeCopy.containerCode', { code: 137 }), undefined, 'fr');
message('usage.costWithUnpriced', { amount: '$0.0098', n: 2 });
// @ts-expect-error unpriced counts must stay numeric for plural selection.
message('usage.costWithUnpriced', { amount: '$0.0098', n: '2' });
// @ts-expect-error a cost amount cannot silently omit the unpriced count.
message('usage.costWithUnpriced', { amount: '$0.0098' });

const typedReference: MessageRef = { key: 'kind.container-exited', params: { code: 137 } };
void typedReference;

// @ts-expect-error unknown product keys must never silently become fallback text.
message('problems.unknown', {});
// @ts-expect-error required interpolation values cannot be omitted.
message('problems.banner.window', {});
// @ts-expect-error interpolation values use their declared types.
message('kind.container-exited', { code: '137' });
// @ts-expect-error message parameters can also be typed text, not only counts.
message('kind.tool-call-failed', { tool: 42 });
// @ts-expect-error direct references keep the key and parameter type coupled.
const mismatchedReference: MessageRef = { key: 'kind.container-exited', params: { n: 1 } };
void mismatchedReference;

webI18n.t('problems.title');
// @ts-expect-error native Web engine must also reject unknown resource keys.
webI18n.t('problems.unknown');

function publicReactTypeFixture() {
  const { t } = useTranslation();
  t('problems.title');
  // @ts-expect-error react-i18next must inherit the strict resource keys.
  t('problems.unknown');
}
void publicReactTypeFixture;

import { ProductError, productFailure, type ProductFailure } from '../../src/shared/i18n/product-errors';
productFailure('http_error', { status: 503 });
new ProductError('task_cancel_confirm_timeout', {});
// @ts-expect-error Unknown codes cannot become product errors.
productFailure('unknown_error', {});
// @ts-expect-error HTTP status is a required numeric fact.
productFailure('http_error', {});
// @ts-expect-error Pretranslated text cannot replace a numeric fact.
productFailure('http_error', { status: '503' });
// @ts-expect-error A no-parameter error cannot accept arbitrary original copy.
productFailure('internal_error', { raw: 'internal text' });
// @ts-expect-error The registered code and message key must stay correlated.
const invalidProductFailure: ProductFailure = {
  code: 'internal_error',
  message: { key: 'productError.http', params: { status: 500 } },
};
void invalidProductFailure;
