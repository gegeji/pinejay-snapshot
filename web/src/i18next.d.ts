import 'i18next';
import type { translationResources } from '../../src/shared/i18n/resources';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'translation';
    resources: (typeof translationResources)['zh-CN'];
    returnNull: false;
    strictKeyChecks: true;
  }
}
