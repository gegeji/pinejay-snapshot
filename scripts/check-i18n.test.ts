import { validateWeatherMapAssets } from './check-i18n.js';
import {
  chronicleChecksCopyDefinitions,
  chronicleChecksCopyResources,
  chronicleChecksCopyZhCN,
  chronicleChecksCopyEn,
} from '../src/shared/i18n/chronicle-checks-copy.js';
import {
  chronicleAuditorCopyDefinitions,
  chronicleAuditorCopyResources,
  chronicleAuditorPluralParameters,
} from '../src/shared/i18n/chronicle-auditor-copy.js';
import { semanticCopyDefinitions } from '../src/shared/i18n/semantic-copy.js';
import { eventDetailDefinitions } from '../src/shared/i18n/event-detail-copy.js';
import {
  problemCopyDefinitions,
  problemCopyPluralParameters,
  problemCopyResources,
} from '../src/shared/i18n/problem-copy.js';
import {
  passkeysCopyDefinitions,
  passkeysResources,
  passkeysCopyZhCN,
  passkeysCopyEn,
} from '../src/shared/i18n/passkeys-copy.js';
import {
  shellDefinitions,
  shellPluralParameters,
  shellResources,
  shellZhCN,
  shellEn,
} from '../src/shared/i18n/shell-copy.js';
import {
  serverLoginDefinitions,
  serverLoginResources,
  serverLoginZhCN,
  serverLoginEn,
} from '../src/shared/i18n/server-login-copy.js';
import { describe, expect, it } from 'vitest';
import { getWritableDb } from '../src/extensions/chronicle/db/connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from '../src/extensions/chronicle/db/test-support.js';
import { translationResources } from '../src/shared/i18n/resources.js';
import type { SupportedLocale } from '../src/shared/i18n/messages.js';
import { chronicleAuditorCopyEn, chronicleAuditorCopyZhCN } from '../src/shared/i18n/chronicle-auditor-copy.js';
import { chronicleFragmentsCopyEn, chronicleFragmentsCopyZhCN } from '../src/shared/i18n/chronicle-fragments-copy.js';
import { chroniclePagesCopyEn, chroniclePagesCopyZhCN } from '../src/shared/i18n/chronicle-pages-copy.js';
import { chronicleTimelineCopyEn, chronicleTimelineCopyZhCN } from '../src/shared/i18n/chronicle-timeline-copy.js';
import { developmentCopyEn, developmentCopyZhCN } from '../src/shared/i18n/development-copy.js';
import { eventDetailEn, eventDetailZhCN } from '../src/shared/i18n/event-detail-copy.js';
import {
  groupCopyDefinitions,
  groupCopyEn,
  groupCopyZhCN,
  groupCopyPluralParameters,
  groupCopyResources,
} from '../src/shared/i18n/group-copy.js';
import {
  productErrorDefinitions,
  productErrorEn,
  productErrorResources,
  productErrorZhCN,
} from '../src/shared/i18n/product-error-copy.js';
import {
  resourceFragments,
  validateCopyGlyphs,
  validateI18nResourceFragment,
  validateI18nResources,
  validateRegisteredResourceFragments,
} from './check-i18n.js';

function copyResources() {
  return structuredClone(translationResources) as Record<SupportedLocale, { translation: Record<string, any> }>;
}

const copyModules: Record<string, Record<'zh-CN' | 'en', object>> = {
  'chronicle-checks-copy': { 'zh-CN': chronicleChecksCopyZhCN, en: chronicleChecksCopyEn },
  'chronicle-auditor-copy': { 'zh-CN': chronicleAuditorCopyZhCN, en: chronicleAuditorCopyEn },
  'chronicle-fragments-copy': { 'zh-CN': chronicleFragmentsCopyZhCN, en: chronicleFragmentsCopyEn },
  'chronicle-pages-copy': { 'zh-CN': chroniclePagesCopyZhCN, en: chroniclePagesCopyEn },
  'chronicle-timeline-copy': { 'zh-CN': chronicleTimelineCopyZhCN, en: chronicleTimelineCopyEn },
  'development-copy': { 'zh-CN': developmentCopyZhCN, en: developmentCopyEn },
  'event-detail-copy': { 'zh-CN': eventDetailZhCN, en: eventDetailEn },
  'group-copy': { 'zh-CN': groupCopyZhCN, en: groupCopyEn },
  'passkeys-copy': { 'zh-CN': passkeysCopyZhCN, en: passkeysCopyEn },
  'shell-copy': { 'zh-CN': shellZhCN, en: shellEn },
  'server-login-copy': { 'zh-CN': serverLoginZhCN, en: serverLoginEn },
  'product-error-copy': { 'zh-CN': productErrorZhCN, en: productErrorEn },
};

function leaves(tree: object, prefix = ''): Array<[string, unknown]> {
  return Object.entries(tree).flatMap(([key, value]) =>
    value && typeof value === 'object'
      ? leaves(value, `${prefix}${key}.`)
      : [[`${prefix}${key}`, value] as [string, unknown]],
  );
}

describe('check:i18n', () => {
  it('accepts the published resources', () => {
    expect(validateI18nResources(copyResources())).toEqual([]);
  });

  it('rejects a missing required key', () => {
    const resources = copyResources();
    delete resources.en.translation.problems.title;
    expect(validateI18nResources(resources)).toContain('en: missing problems.title');
  });

  it('rejects an interpolation contract mismatch', () => {
    const resources = copyResources();
    resources.en.translation.kind['container-exited'] = 'Container ended {{status}}';
    expect(validateI18nResources(resources)).toContain('en: kind.container-exited parameters status do not match code');
  });

  it('rejects a locale-required plural branch', () => {
    const resources = copyResources();
    delete resources.en.translation.time.minutesAgo_one;
    expect(validateI18nResources(resources)).toContain('en: missing time.minutesAgo_one');
  });

  it('keeps each page copy module in its own top-level namespace so no subtree is overwritten', () => {
    const locales = ['zh-CN', 'en'] as const;
    for (const locale of locales) {
      const owner = new Map<string, string>();
      for (const [name, trees] of Object.entries(copyModules)) {
        for (const key of Object.keys(trees[locale])) {
          expect(owner.get(key), `${locale} top-level "${key}" in ${name}`).toBeUndefined();
          owner.set(key, name);
        }
      }
      for (const trees of Object.values(copyModules)) {
        for (const [path, value] of leaves(trees[locale])) {
          const found = path
            .split('.')
            .reduce<any>((node, part) => node?.[part], translationResources[locale].translation);
          expect(found, `${locale} ${path}`).toBe(value);
        }
      }
    }
  });
});

describe('Server Login four-language resource contract', () => {
  it('registers independent declarations without turning minutes into a plural selector', () => {
    expect(resourceFragments.find(({ name }) => name === 'serverLogin')).toMatchObject({
      definitions: serverLoginDefinitions,
      pluralParameters: {},
      resources: serverLoginResources,
    });
    expect(serverLoginDefinitions['serverLogin.remaining']).toEqual({ minutes: 'number' });
    for (const { translation } of Object.values(serverLoginResources)) {
      expect(
        leaves(translation)
          .map(([key]) => key)
          .sort(),
      ).toEqual(Object.keys(serverLoginDefinitions).sort());
    }
    expect(validateRegisteredResourceFragments(resourceFragments)).toEqual([]);
  });

  it.each([
    [
      'domain',
      (r: any) => {
        delete r.ja.translation.serverLogin;
      },
      'ja: missing serverLogin.title',
    ],
    [
      'language',
      (r: any) => {
        delete r['zh-HK'];
      },
      'zh-HK: missing or invalid language bundle',
    ],
    [
      'key',
      (r: any) => {
        delete r['zh-HK'].translation.serverLogin.help;
      },
      'zh-HK: missing serverLogin.help',
    ],
    [
      'typo',
      (r: any) => {
        r.en.translation.serverLogin.titel = 'Sign in';
      },
      'en: unexpected serverLogin.titel',
    ],
    [
      'parameter',
      (r: any) => {
        r.ja.translation.serverLogin.remaining = '残り{{count}}分';
      },
      'ja: serverLogin.remaining parameters count do not match minutes',
    ],
    [
      'invalid value',
      (r: any) => {
        r['zh-HK'].translation.serverLogin.title = null;
      },
      'zh-HK: serverLogin.title must be a nonempty string',
    ],
  ])('rejects a damaged %s through the real registry', (_name, damage, error) => {
    const fragment = resourceFragments.find(({ name }) => name === 'serverLogin')!;
    const resources = structuredClone(serverLoginResources);
    damage(resources);
    expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
      'fragment serverLogin: ' + error,
    );
  });
});

function sampleFragment() {
  return {
    definitions: { 'sample.title': {}, 'sample.tool': { tool: 'string' }, 'sample.items': { n: 'number' } },
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: { 'sample.items': 'n' },
    resources: {
      'zh-CN': { translation: { sample: { title: '示例', tool: '{{tool}}', items_other: '{{n}} 项' } } },
      en: {
        translation: {
          sample: { title: 'Sample', tool: '{{tool}}', items_one: '{{n}} item', items_other: '{{n, number}} items' },
        },
      },
      'zh-HK': { translation: { sample: { title: '範例', tool: '{{tool}}', items_other: '{{n}} 項' } } },
      ja: { translation: { sample: { title: 'サンプル', tool: '{{tool}}', items_other: '{{n}} 件' } } },
    } as Record<string, { translation: Record<string, any> }>,
  };
}

describe('declaration-driven resource fragments', () => {
  it('accepts four locales, native plural categories, repeated parameters and unchanged technical names', () => {
    const fragment = sampleFragment();
    fragment.resources.en.translation.sample.tool = '{{tool}} failed; retry {{tool}}';
    for (const resource of Object.values(fragment.resources)) resource.translation.sample.title = 'HTTP';
    expect(validateI18nResourceFragment(fragment)).toEqual([]);
  });

  it.each([
    [
      'language',
      (r: any) => {
        delete r.ja;
      },
      'ja: missing or invalid language bundle',
    ],
    [
      'translation root',
      (r: any) => {
        delete r.ja.translation;
      },
      'ja: missing or invalid translation root',
    ],
    [
      'domain',
      (r: any) => {
        delete r.ja.translation.sample;
      },
      'ja: missing sample.title',
    ],
    [
      'leaf',
      (r: any) => {
        delete r.ja.translation.sample.title;
      },
      'ja: missing sample.title',
    ],
    [
      'English plural',
      (r: any) => {
        delete r.en.translation.sample.items_one;
      },
      'en: missing sample.items_one',
    ],
  ])('reports missing %s without falling back or throwing', (_name, edit, error) => {
    const fragment = sampleFragment();
    edit(fragment.resources);
    expect(validateI18nResourceFragment(fragment)).toContain(error);
  });

  it.each([
    [
      'typo',
      (r: any) => {
        r.en.translation.sample.titel = 'typo';
      },
      'en: unexpected sample.titel',
    ],
    [
      'domain',
      (r: any) => {
        r.en.translation.ghost = { title: 'extra' };
      },
      'en: unexpected ghost',
    ],
    [
      'empty domain',
      (r: any) => {
        r.en.translation.ghost = {};
      },
      'en: unexpected ghost',
    ],
    [
      'nonplural branch',
      (r: any) => {
        r.en.translation.sample.title_one = 'extra';
      },
      'en: unexpected sample.title_one',
    ],
    [
      'Japanese one',
      (r: any) => {
        r.ja.translation.sample.items_one = '{{n}}';
      },
      'ja: unexpected sample.items_one',
    ],
    [
      'unsuffixed plural',
      (r: any) => {
        r.en.translation.sample.items = '{{n}}';
      },
      'en: unexpected sample.items',
    ],
    [
      'locale',
      (r: any) => {
        r['zh-HKK'] = r['zh-HK'];
      },
      'zh-HKK: unexpected locale',
    ],
    [
      'namespace',
      (r: any) => {
        r.en.other = {};
      },
      'en: unexpected bundle key other',
    ],
  ])('rejects an extra %s', (_name, edit, error) => {
    const fragment = sampleFragment();
    edit(fragment.resources);
    expect(validateI18nResourceFragment(fragment)).toContain(error);
  });

  it.each([null, 42, false, [], {}, '', ' \n\t'])('rejects invalid leaf value %j', (value) => {
    const fragment = sampleFragment();
    fragment.resources.en.translation.sample.title = value;
    expect(validateI18nResourceFragment(fragment)).toContain('en: sample.title must be a nonempty string');
  });

  it.each([null, 42, false, [], 'text'])('rejects invalid bundle, root and domain %j', (value) => {
    for (const level of ['bundle', 'root', 'domain']) {
      const fragment = sampleFragment();
      const resources: any = fragment.resources;
      if (level === 'bundle') resources.en = value;
      else if (level === 'root') resources.en.translation = value;
      else resources.en.translation.sample = value;
      expect(validateI18nResourceFragment(fragment).some((error) => error.startsWith('en:'))).toBe(true);
    }
  });

  it('does not read inherited properties as translations', () => {
    const fragment = sampleFragment();
    fragment.resources.en.translation = Object.create({ sample: fragment.resources.en.translation.sample });
    expect(validateI18nResourceFragment(fragment)).toContain('en: missing or invalid translation root');
  });

  it.each([
    ['missing parameter', 'Failed', 'parameters (none) do not match tool'],
    ['wrong parameter', '{{tools}}', 'parameters tools do not match tool'],
    ['extra parameter', '{{tool}} {{other}}', 'parameters other,tool do not match tool'],
    ['numeric formatter on string', '{{tool, number}}', 'number formatter requires numeric parameter tool'],
    ['unknown formatter', '{{tool, date}}', 'unsupported formatter date'],
    ['formatter options', '{{tool, number(minimumFractionDigits: 2)}}', 'invalid interpolation'],
    ['empty interpolation', '{{}}', 'invalid interpolation'],
    ['unclosed interpolation after valid one', '{{tool}} {{tool', 'unclosed or invalid interpolation'],
    ['unopened interpolation', 'tool}}', 'unclosed or invalid interpolation'],
    ['extra brace', '{{tool}}}', 'unclosed or invalid interpolation'],
    ['nested interpolation', '{{{{tool}}}}', 'invalid interpolation'],
  ])('rejects %s', (_name, value, diagnostic) => {
    const fragment = sampleFragment();
    fragment.resources.en.translation.sample.tool = value;
    expect(validateI18nResourceFragment(fragment).some((error) => error.includes(diagnostic))).toBe(true);
  });

  it.each(['not_a_locale', 'xx', ''])('diagnoses invalid or unavailable locale %j', (locale) => {
    expect(validateI18nResourceFragment({ ...sampleFragment(), locales: [locale] })).toContain(
      `${locale}: invalid or unsupported locale`,
    );
  });

  it('rejects invalid declarations before accepting any resources', () => {
    expect(validateI18nResourceFragment({ ...sampleFragment(), definitions: {} })).toContain(
      'definitions must be a nonempty object',
    );
    expect(validateI18nResourceFragment({ ...sampleFragment(), definitions: { 'sample.title': null } })).toContain(
      'sample.title: parameters must be an object',
    );
    expect(
      validateI18nResourceFragment({ ...sampleFragment(), definitions: { 'sample.tool': { tool: 'boolean' } } }),
    ).toContain('sample.tool: invalid parameter declaration tool (boolean)');
    expect(validateI18nResourceFragment({ ...sampleFragment(), pluralParameters: null })).toContain(
      'pluralParameters must be an object',
    );
    for (const parameter of ['tool', 'missing', 1]) {
      expect(
        validateI18nResourceFragment({ ...sampleFragment(), pluralParameters: { 'sample.tool': parameter } }),
      ).toContain(`sample.tool: plural parameter ${parameter} must be declared number`);
    }
    expect(
      validateI18nResourceFragment({ ...sampleFragment(), pluralParameters: { 'sample.unknown': 'n' } }),
    ).toContain('sample.unknown: plural key is not defined');
    expect(validateI18nResourceFragment({ ...sampleFragment(), locales: [] })).toContain('locales must not be empty');
    expect(validateI18nResourceFragment({ ...sampleFragment(), locales: ['en', 'en'] })).toContain(
      'locales must be unique',
    );
    expect(validateI18nResourceFragment({ ...sampleFragment(), resources: null })).toContain(
      'resources must be an object',
    );
  });
});

describe('declaration collisions', () => {
  it('diagnoses malformed descriptor objects and overlapping plural declarations', () => {
    const fragment = sampleFragment();
    expect(
      validateI18nResourceFragment({ ...fragment, definitions: { 'sample.tool': { tool: Object.create(null) } } }),
    ).toContain('sample.tool: invalid parameter declaration tool (object)');
    expect(
      validateI18nResourceFragment({ ...fragment, definitions: { ...fragment.definitions, 'sample.items_one': {} } }),
    ).toContain('en: conflicting declarations for sample.items_one');
  });
});

describe('registered four-language domains', () => {
  it('registers and checks the real product error resources used by the CLI', () => {
    expect(resourceFragments.find(({ name }) => name === 'productError')).toMatchObject({
      definitions: productErrorDefinitions,
      resources: productErrorResources,
    });
    expect(validateRegisteredResourceFragments(resourceFragments)).toEqual([]);
    const fragment = resourceFragments.find(({ name }) => name === 'productError')!;
    const resources: any = structuredClone(productErrorResources);
    delete resources.ja.translation.productError;
    expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
      'fragment productError: ja: missing productError.internal',
    );
    delete resources.ja;
    expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
      'fragment productError: ja: missing or invalid language bundle',
    );
  });

  it('rejects duplicate names and keys, unknown definitions and changed parameter contracts', () => {
    const fragment = resourceFragments.find(({ name }) => name === 'productError')!;
    const errors = validateRegisteredResourceFragments([fragment, fragment]);
    expect(errors).toContain('fragment productError: name must be nonempty and unique');
    expect(errors).toContain('fragment productError: productError.internal already owned by productError');
    expect(validateRegisteredResourceFragments([{ ...fragment, definitions: { 'unknown.title': {} } }])).toContain(
      'fragment productError: unknown.title is not globally defined',
    );
    expect(
      validateRegisteredResourceFragments([
        { ...fragment, definitions: { 'productError.http': { status: 'string' } } },
      ]),
    ).toContain('fragment productError: productError.http parameters differ from global definition');
    expect(validateRegisteredResourceFragments([{ ...fragment, locales: ['en', 'zh-CN'] }])).toContain(
      'fragment productError: must declare all four locales',
    );
  });

  it('requires exactly the global plural declaration, including its numeric parameter', () => {
    const fragment = {
      ...resourceFragments.find(({ name }) => name === 'productError')!,
      definitions: { 'detail.waitingDuration': { seconds: 'number' } },
    };
    for (const pluralParameters of [{}, { 'detail.waitingDuration': 'n' }]) {
      expect(validateRegisteredResourceFragments([{ ...fragment, pluralParameters }])).toContain(
        'fragment productError: detail.waitingDuration plural declaration differs from global declaration',
      );
    }
    expect(
      validateRegisteredResourceFragments([
        {
          ...resourceFragments.find(({ name }) => name === 'productError')!,
          pluralParameters: { 'productError.http': 'status' },
        },
      ]),
    ).toContain('fragment productError: productError.http plural declaration differs from global declaration');
  });
});

describe('Shell four-language resource contract', () => {
  it('registers the review run pages as their own four-language fragment', () => {
    const fragment = resourceFragments.find(({ name }) => name === 'reviewRuns');
    expect(fragment?.locales).toEqual(['zh-CN', 'en', 'zh-HK', 'ja']);
    expect(Object.keys(fragment?.definitions ?? {}).every((key) => /^reviewRuns?\./.test(key))).toBe(true);
    expect(validateRegisteredResourceFragments(resourceFragments)).toEqual([]);
  });

  it('registers the independent Shell declarations with their real count contract', () => {
    expect(resourceFragments.find(({ name }) => name === 'shell')).toMatchObject({
      definitions: shellDefinitions,
      pluralParameters: shellPluralParameters,
      resources: shellResources,
    });
    expect(Object.keys(shellDefinitions)).toHaveLength(98);
    expect(Object.keys(shellPluralParameters)).toHaveLength(7);
    expect(validateRegisteredResourceFragments(resourceFragments)).toEqual([]);
  });

  it.each([
    [
      'domain',
      (r: any) => {
        delete r.ja.translation.shell;
      },
      'ja: missing shell.nav.overview',
    ],
    [
      'language',
      (r: any) => {
        delete r['zh-HK'];
      },
      'zh-HK: missing or invalid language bundle',
    ],
    [
      'typo',
      (r: any) => {
        r.en.translation.shell.nav.overveiw = 'Overview';
      },
      'en: unexpected shell.nav.overveiw',
    ],
    [
      'parameter',
      (r: any) => {
        r.ja.translation.shell.main.view = '{{label}}';
      },
      'ja: shell.main.view parameters label do not match view',
    ],
    [
      'invalid value',
      (r: any) => {
        r['zh-HK'].translation.shell.theme.dark = null;
      },
      'zh-HK: shell.theme.dark must be a nonempty string',
    ],
    [
      'plural',
      (r: any) => {
        delete r.en.translation.shell.host.healthy_one;
      },
      'en: missing shell.host.healthy_one',
    ],
  ])('rejects a damaged real Shell %s through the CLI registry', (_name, damage, expected) => {
    const fragment = resourceFragments.find(({ name }) => name === 'shell')!;
    const resources = structuredClone(shellResources);
    damage(resources);
    expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain('fragment shell: ' + expected);
  });
});

describe('Passkeys four-language resource contract', () => {
  it('registers the independent 160 declarations without synthesizing keys from a resource', () => {
    const fragment = resourceFragments.find(({ name }) => name === 'passkeys')!;
    expect(fragment.definitions).toBe(passkeysCopyDefinitions);
    expect(fragment.resources).toBe(passkeysResources);
    for (const key of ['passkeys.retryRead', 'passkeys.sdkDiagnostic', 'passkeys.writeConfirmed']) {
      expect(Object.keys(passkeysCopyDefinitions)).toContain(key);
    }
    expect(Object.keys(passkeysCopyDefinitions)).toHaveLength(160);
    expect(fragment.pluralParameters).toEqual({});
    expect(validateRegisteredResourceFragments(resourceFragments)).toEqual([]);
  });

  it.each([
    [
      'domain',
      (r: any) => {
        delete r.ja.translation.passkeys;
      },
      'ja: missing passkeys.retryRead',
    ],
    [
      'language',
      (r: any) => {
        delete r['zh-HK'];
      },
      'zh-HK: missing or invalid language bundle',
    ],
    [
      'typo',
      (r: any) => {
        r.en.translation.passkeys.login.titel = 'Sign in';
      },
      'en: unexpected passkeys.login.titel',
    ],
    [
      'parameter',
      (r: any) => {
        r.ja.translation.passkeys.devices.removeConfirmTitle = '{{device}} {{count}}';
      },
      'ja: passkeys.devices.removeConfirmTitle parameters count,device do not match device,remaining',
    ],
    [
      'invalid value',
      (r: any) => {
        r['zh-HK'].translation.passkeys.enroll.title = null;
      },
      'zh-HK: passkeys.enroll.title must be a nonempty string',
    ],
  ])('rejects a damaged %s through the real registry', (_name, damage, error) => {
    const fragment = resourceFragments.find(({ name }) => name === 'passkeys')!;
    const resources = structuredClone(passkeysResources);
    damage(resources);
    expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain('fragment passkeys: ' + error);
  });
});

describe('Runtime four-language resource contract', () => {
  it('registers 276 declarations with the three independent numeric plural contracts', () => {
    const fragment = resourceFragments.find(({ name }) => name === 'runtime')!;
    expect(Object.keys(fragment.definitions as object)).toHaveLength(276);
    expect(Object.keys(translationResources).sort()).toEqual(['en', 'ja', 'zh-CN', 'zh-HK']);
    expect(fragment.pluralParameters).toEqual({
      'runtimeCopy.recentCount': 'n',
      'runtimeCopy.probePortCountExplanation': 'n',
      'runtimeCopy.retryCountExplanation': 'n',
    });
    expect(validateRegisteredResourceFragments([fragment])).toEqual([]);
    for (const [locale, bundle] of Object.entries(fragment.resources as Record<string, { translation: object }>)) {
      expect(leaves(bundle.translation)).toHaveLength(locale === 'en' ? 279 : 276);
    }
  });

  it.each([
    [
      'domain',
      (r: any) => {
        delete r.ja.translation.runtimeKinds;
      },
      'ja: missing runtimeKinds.scope.agent',
    ],
    [
      'language',
      (r: any) => {
        delete r['zh-HK'];
      },
      'zh-HK: missing or invalid language bundle',
    ],
    [
      'key',
      (r: any) => {
        delete r.ja.translation.runtimeCopy.killedManual;
      },
      'ja: missing runtimeCopy.killedManual',
    ],
    [
      'extra',
      (r: any) => {
        r.en.translation.runtimeKinds.action.typo = 'Typo';
      },
      'en: unexpected runtimeKinds.action.typo',
    ],
    [
      'parameter',
      (r: any) => {
        r.ja.translation.runtimeCopy.destinationNamed = '{{name}}';
      },
      'ja: runtimeCopy.destinationNamed parameters name do not match toName',
    ],
    [
      'numeric parameter',
      (r: any) => {
        r['zh-HK'].translation.runtimeCopy.containerCode = '{{code, date}}';
      },
      'zh-HK: runtimeCopy.containerCode unsupported formatter date',
    ],
    [
      'English singular',
      (r: any) => {
        delete r.en.translation.runtimeCopy.recentCount_one;
      },
      'en: missing runtimeCopy.recentCount_one',
    ],
    [
      'English plural',
      (r: any) => {
        delete r.en.translation.runtimeCopy.retryCountExplanation_other;
      },
      'en: missing runtimeCopy.retryCountExplanation_other',
    ],
    [
      'Japanese plural',
      (r: any) => {
        delete r.ja.translation.runtimeCopy.probePortCountExplanation_other;
      },
      'ja: missing runtimeCopy.probePortCountExplanation_other',
    ],
    [
      'extra plural',
      (r: any) => {
        r['zh-HK'].translation.runtimeCopy.recentCount_one = '{{n}}';
      },
      'zh-HK: unexpected runtimeCopy.recentCount_one',
    ],
  ])('rejects a damaged %s through the actual runtime registry', (_name, damage, expected) => {
    const fragment = resourceFragments.find(({ name }) => name === 'runtime')!;
    const resources = structuredClone(fragment.resources);
    damage(resources);
    expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
      'fragment runtime: ' + expected,
    );
  });
});

describe('groups four-language contract', () => {
  it('registers all 274 independent declarations and twelve shared plural choices', () => {
    const fragment = resourceFragments.find(({ name }) => name === 'groups')!;
    expect(fragment.definitions).toBe(groupCopyDefinitions);
    expect(fragment.pluralParameters).toBe(groupCopyPluralParameters);
    expect(fragment.resources).toBe(groupCopyResources);
    expect(Object.keys(groupCopyDefinitions)).toHaveLength(274);
    expect(groupCopyPluralParameters).toEqual({
      'groups.detail.containerStatus': 'sessions',
      'groups.detail.containerIdle': 'sessions',
      'groups.statusRunning': 'n',
      'groups.showMore': 'n',
      'groups.rowMeta': 'sessions',
      'groups.detail.routeSummary': 'topics',
      'groups.detail.routeSummaryMore': 'topics',
      'groups.detail.routeSummaryInvalid': 'topics',
      'groups.detail.issueSessionsCell': 'n',
      'groups.configPage.confirmTitle': 'n',
      'groups.configPage.unsaved': 'n',
      'groups.configPage.problems': 'n',
    });
    for (const [locale, bundle] of Object.entries(groupCopyResources)) {
      expect(leaves(bundle.translation)).toHaveLength(locale === 'en' ? 286 : 274);
    }
    expect(validateRegisteredResourceFragments(resourceFragments)).toEqual([]);
    expect(Object.keys(translationResources).sort()).toEqual(['en', 'ja', 'zh-CN', 'zh-HK']);
  });

  it.each([
    [
      'language',
      (r: any) => {
        delete r.ja;
      },
      'ja: missing or invalid language bundle',
    ],
    [
      'domain',
      (r: any) => {
        delete r['zh-HK'].translation.groups;
      },
      'zh-HK: missing groups.title',
    ],
    [
      'key',
      (r: any) => {
        delete r.ja.translation.groups.title;
      },
      'ja: missing groups.title',
    ],
    [
      'extra',
      (r: any) => {
        r.ja.translation.groups.extra = '余分';
      },
      'ja: unexpected groups.extra',
    ],
    [
      'parameter',
      (r: any) => {
        r.ja.translation.groups.deleteDialogTitle = '{{wrong}}';
      },
      'ja: groups.deleteDialogTitle parameters wrong do not match name',
    ],
    [
      'English plural',
      (r: any) => {
        delete r.en.translation.groups.detail.containerStatus_one;
      },
      'en: missing groups.detail.containerStatus_one',
    ],
    [
      'Japanese plural',
      (r: any) => {
        r.ja.translation.groups.detail.containerIdle_one = 'extra';
      },
      'ja: unexpected groups.detail.containerIdle_one',
    ],
  ])('rejects a damaged real groups %s fragment through the registered CLI gate', (_name, mutate, diagnostic) => {
    const fragment = resourceFragments.find(({ name }) => name === 'groups')!;
    const resources = structuredClone(groupCopyResources);
    mutate(resources);
    expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
      'fragment groups: ' + diagnostic,
    );
  });
});

describe('shared semantic and event detail strict four-language fragments', () => {
  it('registers independent definitions and the four existing n plural contracts', () => {
    const semantic = resourceFragments.find(({ name }) => name === 'semantic')!;
    const event = resourceFragments.find(({ name }) => name === 'eventDetail')!;
    expect(semantic.definitions).toBe(semanticCopyDefinitions);
    expect(event.definitions).toBe(eventDetailDefinitions);
    expect(Object.keys(semanticCopyDefinitions)).toHaveLength(147);
    expect(Object.keys(eventDetailDefinitions)).toHaveLength(93);
    expect({ ...(semantic.pluralParameters as object), ...(event.pluralParameters as object) }).toEqual({
      'semanticCopy.tokens': 'n',
      'semanticCopy.items': 'n',
      'semanticCopy.fields': 'n',
      'eventDetail.records': 'n',
      'eventDetail.stageAttempts': 'n',
    });
    expect(validateRegisteredResourceFragments([semantic, event])).toEqual([]);
  });
  it.each(['semantic', 'eventDetail'])(
    'rejects damaged %s resources and declarations at the registered gate',
    (name) => {
      const fragment = resourceFragments.find((entry) => entry.name === name)!;
      const domain = name === 'semantic' ? 'semanticCopy' : 'eventDetail';
      const plain = name === 'semantic' ? 'notProvided' : 'details';
      const parameterized = name === 'semantic' ? 'seconds' : 'table';
      const plural = name === 'semantic' ? 'items' : 'records';
      const check = (mutate: (r: any) => void, expected: string) => {
        const resources: any = structuredClone(fragment.resources);
        mutate(resources);
        expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
          `fragment ${name}: ${expected}`,
        );
      };
      check((r) => {
        delete r.ja;
      }, 'ja: missing or invalid language bundle');
      check((r) => {
        delete r['zh-HK'].translation[domain];
      }, `zh-HK: missing ${domain}.${plain}`);
      check((r) => {
        delete r.ja.translation[domain][plain];
      }, `ja: missing ${domain}.${plain}`);
      check((r) => {
        r.ja.translation[domain].extra = '余分';
      }, `ja: unexpected ${domain}.extra`);
      check(
        (r) => {
          r.ja.translation[domain][parameterized] = '{{wrong}}';
        },
        `ja: ${domain}.${parameterized} parameters wrong do not match ${name === 'semantic' ? 'value' : 'table'}`,
      );
      check((r) => {
        delete r.en.translation[domain][plural + '_one'];
      }, `en: missing ${domain}.${plural}_one`);
      check((r) => {
        r.ja.translation[domain][plural + '_one'] = 'extra';
      }, `ja: unexpected ${domain}.${plural}_one`);
      expect(
        validateRegisteredResourceFragments([
          { ...fragment, definitions: { [`${domain}.${parameterized}`]: {} } },
        ]).some((error) => error.includes('parameters differ from global definition')),
      ).toBe(true);
      expect(
        validateRegisteredResourceFragments([{ ...fragment, pluralParameters: {} }]).some((error) =>
          error.includes('plural declaration differs from global declaration'),
        ),
      ).toBe(true);
    },
  );
});

it('strictly checks the added numeric token plural without changing existing shared string parameters', () => {
  const fragment = resourceFragments.find(({ name }) => name === 'semantic')!;
  const resources: any = structuredClone(fragment.resources);
  delete resources.en.translation.semanticCopy.tokens_one;
  expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
    'fragment semantic: en: missing semanticCopy.tokens_one',
  );
  expect(semanticCopyDefinitions['semanticCopy.tokens']).toEqual({ n: 'number' });
  for (const key of ['semanticCopy.seconds', 'semanticCopy.milliseconds', 'semanticCopy.size'] as const) {
    expect(semanticCopyDefinitions[key]).toEqual({ value: 'string' });
  }
  const damaged: any = structuredClone(fragment.resources);
  damaged.ja.translation.semanticCopy.tokens_other = '{{n}} {{value}}';
  expect(validateRegisteredResourceFragments([{ ...fragment, resources: damaged }])).toContain(
    'fragment semantic: ja: semanticCopy.tokens_other parameters n,value do not match n',
  );
});

describe('problems four-language contract', () => {
  it('registers 260 declarations including recovery exactly once and both seconds plurals', () => {
    const fragment = resourceFragments.find(({ name }) => name === 'problems')!;
    expect(fragment.definitions).toBe(problemCopyDefinitions);
    expect(fragment.pluralParameters).toBe(problemCopyPluralParameters);
    expect(fragment.resources).toBe(problemCopyResources);
    expect(Object.keys(problemCopyDefinitions)).toHaveLength(260);
    expect(problemCopyPluralParameters).toEqual({
      'problemCopy.chatBlocked.diagnosis.taskEnded': 'seconds',
      'problemCopy.chatBlocked.diagnosis.taskActive': 'seconds',
    });
    for (const [locale, bundle] of Object.entries(problemCopyResources))
      expect(leaves(bundle.translation)).toHaveLength(locale === 'en' ? 262 : 260);
    expect(validateRegisteredResourceFragments(resourceFragments)).toEqual([]);
    expect(Object.keys(translationResources).sort()).toEqual(['en', 'ja', 'zh-CN', 'zh-HK']);
  });

  it.each([
    [
      'language',
      (r: any) => {
        delete r.ja;
      },
      'ja: missing or invalid language bundle',
    ],
    [
      'domain',
      (r: any) => {
        delete r['zh-HK'].translation.problemCopy;
      },
      'zh-HK: missing problemCopy.recovery.generic',
    ],
    [
      'key',
      (r: any) => {
        delete r.ja.translation.problemCopy.recovery.generic;
      },
      'ja: missing problemCopy.recovery.generic',
    ],
    [
      'extra',
      (r: any) => {
        r.ja.translation.problemCopy.extra = '余分';
      },
      'ja: unexpected problemCopy.extra',
    ],
    [
      'parameter',
      (r: any) => {
        r.ja.translation.problemCopy.sdkError.title = '{{wrong}}';
      },
      'ja: problemCopy.sdkError.title parameters wrong do not match classification',
    ],
    [
      'English plural',
      (r: any) => {
        delete r.en.translation.problemCopy.chatBlocked.diagnosis.taskEnded_one;
      },
      'en: missing problemCopy.chatBlocked.diagnosis.taskEnded_one',
    ],
    [
      'Japanese plural',
      (r: any) => {
        r.ja.translation.problemCopy.chatBlocked.diagnosis.taskActive_one = '余分';
      },
      'ja: unexpected problemCopy.chatBlocked.diagnosis.taskActive_one',
    ],
  ])('rejects damaged problems %s via the registry', (_name, mutate, diagnostic) => {
    const fragment = resourceFragments.find(({ name }) => name === 'problems')!;
    const resources = structuredClone(problemCopyResources);
    mutate(resources);
    expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
      'fragment problems: ' + diagnostic,
    );
  });
});

describe('Chronicle checks and auditor four-language contracts', () => {
  it('registers the independent 177 + 13 declarations without plurals', () => {
    expect(Object.keys(chronicleChecksCopyDefinitions)).toHaveLength(177);
    expect(Object.keys(chronicleAuditorCopyDefinitions)).toHaveLength(13);
    expect(Object.keys(chronicleAuditorPluralParameters)).toHaveLength(0);
    for (const [name, definitions, resources, plurals, count] of [
      ['chronicleChecks', chronicleChecksCopyDefinitions, chronicleChecksCopyResources, {}, 177],
      [
        'chronicleAuditor',
        chronicleAuditorCopyDefinitions,
        chronicleAuditorCopyResources,
        chronicleAuditorPluralParameters,
        13,
      ],
    ] as const) {
      const fragment = resourceFragments.find((fragment) => fragment.name === name)!;
      expect(fragment.definitions).toBe(definitions);
      expect(fragment.resources).toBe(resources);
      expect(fragment.pluralParameters).toEqual(plurals);
      for (const [locale, bundle] of Object.entries(resources))
        expect(leaves(bundle.translation), locale).toHaveLength(count);
    }
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      const checks = chronicleChecksCopyResources[locale].translation;
      const auditor = chronicleAuditorCopyResources[locale].translation;
      expect(Object.keys(checks).filter((root) => root in auditor)).toEqual([]);
      const merged = { ...checks, ...auditor };
      for (const [key, value] of [...leaves(checks), ...leaves(auditor)])
        expect(key.split('.').reduce<any>((node, part) => node[part], merged)).toBe(value);
    }
    expect(validateRegisteredResourceFragments(resourceFragments)).toEqual([]);
  });

  it.each(['chronicleChecks', 'chronicleAuditor'])(
    'rejects broken %s resources without another domain masking them',
    (name) => {
      const fragment = resourceFragments.find((fragment) => fragment.name === name)!;
      const source = fragment.resources as Record<string, { translation: Record<string, any> }>;
      const firstKey = name === 'chronicleChecks' ? 'chronicleChecks.title' : 'chronicleAuditor.loading';
      const [root, key] = firstKey.split('.');
      const cases: Array<[(r: typeof source) => void, string]> = [
        [
          (r) => {
            delete r.ja;
          },
          'ja: missing or invalid language bundle',
        ],
        [
          (r) => {
            delete r['zh-HK'].translation[root];
          },
          `zh-HK: missing ${firstKey}`,
        ],
        [
          (r) => {
            delete r.ja.translation[root][key];
          },
          `ja: missing ${firstKey}`,
        ],
        [
          (r) => {
            r.ja.translation[root].extra = '余分';
          },
          `ja: unexpected ${root}.extra`,
        ],
        [
          (r) => {
            r.ja.translation[root][key] = '{{wrong}}';
          },
          `ja: ${firstKey} parameters wrong do not match (none)`,
        ],
        [
          (r) => {
            r.ja.translation[root][key] = 12;
          },
          `ja: ${firstKey} must be a nonempty string`,
        ],
      ];
      for (const [mutate, diagnostic] of cases) {
        const resources = structuredClone(source);
        mutate(resources);
        expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
          `fragment ${name}: ${diagnostic}`,
        );
      }
    },
  );

  it('keeps string quantities string and rejects number formatting them', () => {
    const fragment = resourceFragments.find(({ name }) => name === 'chronicleChecks')!;
    const resources = structuredClone(chronicleChecksCopyResources);
    (resources.ja.translation.chronicleChecks as any).related.summary = '{{n, number}}';
    expect(validateRegisteredResourceFragments([{ ...fragment, resources }])).toContain(
      'fragment chronicleChecks: ja: chronicleChecks.related.summary number formatter requires numeric parameter n',
    );
  });
});

describe('Chronicle symbols and semantic boundaries', () => {
  it('permits only the exact existing symbol at each declared symbol key', () => {
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      const exceptions = {
        'chronicleChecks.detail.quoteOpen': locale === 'en' ? '“' : '「',
        'chronicleChecks.detail.quoteClose': locale === 'en' ? '”' : '」',
        'chronicleChecks.detail.sep': locale === 'en' ? ', ' : locale === 'ja' ? '、' : '，',
      };
      const all = [
        ...leaves(chronicleChecksCopyResources[locale].translation),
        ...leaves(chronicleAuditorCopyResources[locale].translation),
      ];
      expect(Object.fromEntries(all.filter(([, value]) => !/[\p{L}\p{N}]/u.test(String(value))))).toEqual(exceptions);
    }
  });
});

describe('shared controls and problem operations four-language contracts', () => {
  it.each(['commonControls', 'problemOperations'])(
    'validates the independent %s inventory and rejects missing copy or changed parameters',
    (name) => {
      const fragment = resourceFragments.find((entry) => entry.name === name)!;
      expect(fragment.locales).toEqual(['zh-CN', 'en', 'zh-HK', 'ja']);
      expect(validateI18nResourceFragment(fragment)).toEqual([]);
      const resources = structuredClone(fragment.resources) as Record<string, { translation: Record<string, any> }>;
      if (name === 'commonControls') {
        delete resources.ja.translation.common.cancel;
        resources['zh-HK'].translation.operationDetails.resourceCpu += ' {{invented}}';
        delete resources.en.translation.tasks.time.secondsAgo_one;
      } else {
        delete resources.ja.translation.operation.confirm.stopContainer;
        resources['zh-HK'].translation.operation.result.groupRebuild += ' {{invented}}';
      }
      const errors = validateI18nResourceFragment({ ...fragment, resources });
      expect(errors.some((entry) => entry.includes('ja: missing'))).toBe(true);
      expect(errors.some((entry) => entry.includes('invented'))).toBe(true);
      if (name === 'commonControls') expect(errors.some((entry) => entry.includes('secondsAgo_one'))).toBe(true);
      expect(validateRegisteredResourceFragments(resourceFragments)).toEqual([]);
    },
  );
});

describe('memory audit four-language fragment', () => {
  it('registers the independent 15 + 22 + 28 existing declarations with complete four-language product controls', async () => {
    const {
      memoryAuditsCopyDefinitions: definitions,
      memoryAuditsCopyResources: resources,
      memoryAuditsCopyPluralParameters: plurals,
    } = await import('../src/shared/i18n/memory-audits-copy.js');
    const fragment = resourceFragments.find(({ name }) => name === 'memoryAudits')!;
    expect(fragment.definitions).toBe(definitions);
    expect(fragment.resources).toBe(resources);
    expect(fragment.pluralParameters).toBe(plurals);
    expect(fragment.locales).toEqual(['zh-CN', 'en', 'zh-HK', 'ja']);
    for (const [prefix, n] of [
      ['auditLabels.', 15],
      ['taskAudit.', 22],
      ['memoryAudits.', 28],
    ] as const)
      expect(Object.keys(definitions).filter((key) => key.startsWith(prefix))).toHaveLength(n);
    expect(validateRegisteredResourceFragments([fragment])).toEqual([]);
    const missing = structuredClone(resources) as any;
    delete missing['zh-HK'].translation.auditUi.unknownReceipt;
    expect(validateRegisteredResourceFragments([{ ...fragment, resources: missing }]).join('\n')).toContain(
      'auditUi.unknownReceipt',
    );
    const surplus = structuredClone(resources) as any;
    surplus.ja.translation.auditUi.extra = 'extra';
    expect(validateRegisteredResourceFragments([{ ...fragment, resources: surplus }]).join('\n')).toContain(
      'auditUi.extra',
    );
  });
});

describe('overview and usage four-language inventory', () => {
  it('keeps 102 independent declarations and 20 plural selectors, rejecting missing locale/key/parameters/plurals', () => {
    const fragment = resourceFragments.find((entry) => entry.name === 'overviewUsage')!;
    expect(Object.keys(fragment.definitions as object)).toHaveLength(102);
    expect(Object.keys(fragment.pluralParameters as object)).toHaveLength(20);
    expect(validateI18nResourceFragment(fragment)).toEqual([]);
    const resources = structuredClone(fragment.resources) as Record<string, { translation: Record<string, any> }>;
    delete resources.ja.translation.overview.title;
    resources['zh-HK'].translation.usage.inputValue += '{{invented}}';
    delete resources.en.translation.usage.cacheSummary_one;
    const errors = validateI18nResourceFragment({ ...fragment, resources });
    expect(errors.some((error) => error.includes('ja: missing'))).toBe(true);
    expect(errors.some((error) => error.includes('invented'))).toBe(true);
    expect(errors.some((error) => error.includes('cacheSummary_one'))).toBe(true);
    delete resources.ja;
    expect(validateI18nResourceFragment({ ...fragment, resources }).some((error) => error.includes('ja'))).toBe(true);
    expect(
      validateRegisteredResourceFragments([{ ...fragment, definitions: { 'usage.cacheSummary': { n: 'string' } } }])
        .length,
    ).toBeGreaterThan(0);
  });
  it('retains loaded-subset and amount-source boundaries in the four source corrections', async () => {
    const { overviewUsageResources } = await import('../src/shared/i18n/overview-usage-copy.js');
    expect(overviewUsageResources['zh-CN'].translation.overview.description).not.toMatch(/视觉|分族/);
    expect(overviewUsageResources.en.translation.overview.errors24h).not.toContain('loaded');
    expect(overviewUsageResources['zh-CN'].translation.overview.emptyActivity).toContain('已载入');
    expect(overviewUsageResources.en.translation.usage.estimatedNote).not.toContain('authoritative');
    expect(overviewUsageResources.ja.translation.usage.estimatedNote).toContain('情報源は特定できません');
  });
  it('renders every plural for 0/1/2/large values using all four native plural rules', async () => {
    const { default: i18next } = await import('i18next');
    const { overviewUsageResources, overviewUsageDefinitions, overviewUsagePluralParameters } =
      await import('../src/shared/i18n/overview-usage-copy.js');
    const { renderMessage } = await import('../src/shared/i18n/render.js');
    const engine = i18next.createInstance();
    await engine.init({ resources: overviewUsageResources, fallbackLng: false, lng: 'zh-CN' });
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      for (const [key, selector] of Object.entries(overviewUsagePluralParameters)) {
        for (const n of [0, 1, 2, 12003]) {
          const params = Object.fromEntries(
            Object.entries(overviewUsageDefinitions[key as keyof typeof overviewUsageDefinitions]).map(
              ([param, type]) => [param, type === 'number' ? n : 'demo'],
            ),
          );
          const value = renderMessage(engine, { key, params } as never);
          expect(value).not.toContain('{{');
          expect(value).not.toBe(key);
          expect(value).toContain(new Intl.NumberFormat(locale).format(params[selector] as number));
        }
      }
    }
  });
});

describe('Chronicle reading independent four-language fragments', () => {
  it.each(['chronicleStatements', 'chroniclePages', 'chronicleTimeline', 'chronicleFragments'])(
    'rejects missing native copy in %s',
    (name) => {
      const fragment = resourceFragments.find((entry) => entry.name === name)!;
      expect(fragment.locales).toEqual(['zh-CN', 'en', 'zh-HK', 'ja']);
      expect(validateI18nResourceFragment(fragment)).toEqual([]);
      const resources = structuredClone(fragment.resources) as Record<string, { translation: Record<string, unknown> }>;
      delete resources.ja.translation[Object.keys(resources.ja.translation)[0]];
      expect(
        validateI18nResourceFragment({ ...fragment, resources }).some((error) => error.includes('ja: missing')),
      ).toBe(true);
    },
  );
});

describe('owned weather raster surface', () => {
  it('rejects literal copy and missing explicit request language in HTML and mjs', () => {
    const template = 'WEATHER_COPY WEATHER_LOCALE WEATHER_BADGES';
    const visuals = "import resources from 'weather-map-resources.json'";
    expect(validateWeatherMapAssets(template, visuals)).toEqual([]);
    expect(validateWeatherMapAssets(template + '<title>天气地图</title>', visuals)).not.toEqual([]);
    expect(validateWeatherMapAssets(template, visuals + ";const risk = { label: '大雨' };")).not.toEqual([]);
    expect(validateWeatherMapAssets('WEATHER_COPY', visuals)).not.toEqual([]);
  });
});

describe('copy glyphs', () => {
  const resources = {
    'zh-CN': { translation: { a: { link: '时间线 →', count: '50 / 120', saving: '保存中…' }, b: { joined: 'x · y' } } },
  };

  it('rejects a glyph used as an icon or separator unless it is listed', () => {
    expect(validateCopyGlyphs(resources, { allowed: [], pending: [] })).toEqual([
      'zh-CN: a.link uses "→"; draw an icon or separate by layout or a sentence',
      'zh-CN: b.joined uses "·"; draw an icon or separate by layout or a sentence',
    ]);
    expect(
      validateCopyGlyphs(resources, { allowed: [{ key: 'a.link', reason: '示例' }], pending: ['b.joined'] }),
    ).toEqual([]);
  });

  it('keeps the lists honest: reasons are required and cleaned keys must leave', () => {
    expect(
      validateCopyGlyphs(resources, { allowed: [{ key: 'a.link', reason: ' ' }], pending: ['b.joined', 'a.count'] }),
    ).toEqual(['glyph allowlist: a.link needs a reason', 'glyph allowlist: a.count no longer uses a glyph; remove it']);
  });
});
