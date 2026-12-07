import fs from 'node:fs';
import { weatherMapDefinitions, weatherMapResources } from '../src/shared/i18n/weather-map-copy.js';

import { coursesPluralParameters } from '../src/shared/i18n/courses-copy.js';
import { handbookPluralParameters } from '../src/shared/i18n/handbook-copy.js';
import { coursesCopyDefinitions, coursesResources } from '../src/shared/i18n/courses-copy.js';
import { handbookDefinitions, handbookResources } from '../src/shared/i18n/handbook-copy.js';

import { toolsCopyDefinitions, toolsCopyResources, toolsCopyPluralParameters } from '../src/shared/i18n/tools-copy.js';
import { wordCopyDefinitions, wordCopyResources, wordCopyPluralParameters } from '../src/shared/i18n/word-copy.js';
import { wikiCopyDefinitions, wikiCopyResources, wikiCopyPluralParameters } from '../src/shared/i18n/wiki-copy.js';
import {
  reviewRunsCopyDefinitions,
  reviewRunsCopyPluralParameters,
  reviewRunsCopyResources,
} from '../src/shared/i18n/review-runs-copy.js';
import {
  agentsCopyDefinitions,
  agentsCopyPluralParameters,
  agentsCopyResources,
} from '../src/shared/i18n/agents-copy.js';
import { widgetDetailCopyDefinitions, widgetDetailCopyResources } from '../src/shared/i18n/widget-detail-copy.js';
import {
  developmentCopyDefinitions,
  developmentCopyPluralParameters,
  developmentCopyResources,
} from '../src/shared/i18n/development-copy.js';
import {
  developmentReportDefinitions,
  developmentReportResources,
} from '../src/shared/i18n/development-report-copy.js';
import { sessionsDefinitions, sessionsPluralParameters, sessionsResources } from '../src/shared/i18n/sessions-copy.js';
import {
  sessionReadingDefinitions,
  sessionReadingPluralParameters,
  sessionReadingResources,
} from '../src/shared/i18n/session-reading.js';
import {
  sessionTurnsDefinitions,
  sessionTurnsPluralParameters,
  sessionTurnsResources,
} from '../src/shared/i18n/session-turns-copy.js';
import {
  overviewUsageDefinitions,
  overviewUsagePluralParameters,
  overviewUsageResources,
} from '../src/shared/i18n/overview-usage-copy.js';
import {
  chronicleFragmentsCopyDefinitions,
  chronicleFragmentsCopyZhCN,
  chronicleFragmentsCopyEn,
  chronicleFragmentsCopyPluralParameters,
  chronicleFragmentsCopyZhHK,
  chronicleFragmentsCopyJa,
} from '../src/shared/i18n/chronicle-fragments-copy.js';
import {
  chronicleTimelineCopyDefinitions,
  chronicleTimelineCopyZhCN,
  chronicleTimelineCopyEn,
  chronicleTimelineCopyZhHK,
  chronicleTimelineCopyJa,
  chronicleTimelineCopyPluralParameters,
} from '../src/shared/i18n/chronicle-timeline-copy.js';
import {
  chroniclePagesCopyDefinitions,
  chroniclePagesCopyZhCN,
  chroniclePagesCopyEn,
  chroniclePagesCopyZhHK,
  chroniclePagesCopyJa,
  chroniclePagesCopyPluralParameters,
} from '../src/shared/i18n/chronicle-pages-copy.js';
import {
  chronicleStatementsCopyDefinitions,
  chronicleStatementsCopyZhCN,
  chronicleStatementsCopyEn,
  chronicleStatementsCopyZhHK,
  chronicleStatementsCopyJa,
  chronicleStatementsCopyPluralParameters,
} from '../src/shared/i18n/chronicle-statements-copy.js';
import {
  chronicleDraftsCopyDefinitions,
  chronicleDraftsCopyZhCN,
  chronicleDraftsCopyEn,
  chronicleDraftsCopyZhHK,
  chronicleDraftsCopyJa,
  chronicleDraftsCopyPluralParameters,
} from '../src/shared/i18n/chronicle-drafts-copy.js';
import {
  memoryAuditsCopyDefinitions,
  memoryAuditsCopyResources,
  memoryAuditsCopyPluralParameters,
} from '../src/shared/i18n/memory-audits-copy.js';
import {
  memoryCopyDefinitions,
  memoryCopyResources,
  memorySettingsCopyPluralParameters,
} from '../src/shared/i18n/memory-settings-copy.js';
import {
  chronicleChecksCopyDefinitions,
  chronicleChecksCopyResources,
} from '../src/shared/i18n/chronicle-checks-copy.js';
import {
  chronicleAuditorCopyDefinitions,
  chronicleAuditorCopyResources,
  chronicleAuditorPluralParameters,
} from '../src/shared/i18n/chronicle-auditor-copy.js';
import { commonControlsDefinitions } from '../src/shared/i18n/messages.js';
import { commonControlsResources, commonControlsPluralParameters } from '../src/shared/i18n/resources.js';
import { problemOperationDefinitions, problemOperationsResources } from '../src/shared/i18n/problem-operations.js';
import {
  semanticCopyDefinitions,
  semanticCopyPluralParameters,
  semanticCopyResources,
} from '../src/shared/i18n/semantic-copy.js';
import {
  eventDetailDefinitions,
  eventDetailPluralParameters,
  eventDetailResources,
} from '../src/shared/i18n/event-detail-copy.js';
import {
  problemCopyDefinitions,
  problemCopyPluralParameters,
  problemCopyResources,
} from '../src/shared/i18n/problem-copy.js';
import { groupCopyDefinitions, groupCopyPluralParameters, groupCopyResources } from '../src/shared/i18n/group-copy.js';
import { passkeysCopyDefinitions, passkeysResources } from '../src/shared/i18n/passkeys-copy.js';
import {
  accessRequestsDefinitions,
  accessRequestsPluralParameters,
  accessRequestsResources,
} from '../src/shared/i18n/access-requests-copy.js';
import { serverLoginDefinitions, serverLoginResources } from '../src/shared/i18n/server-login-copy.js';
import { shellDefinitions, shellPluralParameters, shellResources } from '../src/shared/i18n/shell-copy.js';
import { messageDefinitions, supportedLocales } from '../src/shared/i18n/messages.js';
import { pluralMessageParameters, translationResources } from '../src/shared/i18n/resources.js';
import { productErrorDefinitions, productErrorResources } from '../src/shared/i18n/product-error-copy.js';
import {
  runtimeCopyDefinitions,
  runtimeKindDefinitions,
  runtimeCopyPluralParameters,
  runtimeResources,
} from '../src/shared/i18n/runtime-copy.js';

export interface I18nResourceFragment {
  definitions: unknown;
  locales: readonly string[];
  pluralParameters: unknown;
  resources: unknown;
}

export interface RegisteredResourceFragment extends I18nResourceFragment {
  name: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function describeValue(value: unknown): string {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    ? Array.isArray(value)
      ? 'array'
      : typeof value
    : String(value);
}

function valueAt(tree: Record<string, unknown>, key: string): unknown {
  return key
    .split('.')
    .reduce<unknown>((node, segment) => (isRecord(node) ? ownValue(node, segment) : undefined), tree);
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function checkTemplate(value: string, parameters: Record<string, unknown>, label: string, errors: string[]): void {
  const names = new Set<string>();
  const remainder = value.replace(/{{([\s\S]*?)}}/g, (template, body: string) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*,\s*([A-Za-z_][A-Za-z0-9_]*))?\s*$/.exec(body);
    if (!match) {
      errors.push(`${label} invalid interpolation ${template}`);
      return '';
    }
    const [, name, formatter] = match;
    names.add(name);
    if (formatter && formatter !== 'number') errors.push(`${label} unsupported formatter ${formatter}`);
    if (formatter === 'number' && ownValue(parameters, name) !== 'number') {
      errors.push(`${label} number formatter requires numeric parameter ${name}`);
    }
    return '';
  });
  if (/[{}]/.test(remainder)) errors.push(`${label} unclosed or invalid interpolation`);
  const actual = [...names].sort();
  const expected = Object.keys(parameters).sort();
  if (!sameMembers(actual, expected)) {
    errors.push(`${label} parameters ${actual.join(',') || '(none)'} do not match ${expected.join(',') || '(none)'}`);
  }
}

export function validateI18nResourceFragment(fragment: I18nResourceFragment): string[] {
  const { definitions, locales, pluralParameters, resources } = fragment;
  const errors: string[] = [];
  if (!isRecord(definitions) || Object.keys(definitions).length === 0) return ['definitions must be a nonempty object'];
  if (!isRecord(pluralParameters)) return ['pluralParameters must be an object'];
  const declared = new Map<string, Record<string, unknown>>();
  for (const [key, parameters] of Object.entries(definitions)) {
    if (!key.split('.').every((segment) => /^[A-Za-z0-9_-]+$/.test(segment)))
      errors.push(`invalid definition key ${key}`);
    if (!isRecord(parameters)) {
      errors.push(`${key}: parameters must be an object`);
      continue;
    }
    declared.set(key, parameters);
    for (const [name, type] of Object.entries(parameters)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || (type !== 'string' && type !== 'number')) {
        errors.push(`${key}: invalid parameter declaration ${name} (${describeValue(type)})`);
      }
    }
  }
  for (const [key, parameter] of Object.entries(pluralParameters)) {
    const parameters = declared.get(key);
    if (!parameters) errors.push(`${key}: plural key is not defined`);
    else if (typeof parameter !== 'string' || ownValue(parameters, parameter) !== 'number') {
      errors.push(`${key}: plural parameter ${describeValue(parameter)} must be declared number`);
    }
  }
  if (locales.length === 0) errors.push('locales must not be empty');
  if (new Set(locales).size !== locales.length) errors.push('locales must be unique');
  if (!isRecord(resources)) return [...errors, 'resources must be an object'];
  for (const locale of Object.keys(resources)) {
    if (!locales.includes(locale)) errors.push(`${locale}: unexpected locale`);
  }
  for (const locale of locales) {
    let categories: readonly string[];
    try {
      if (Intl.PluralRules.supportedLocalesOf([locale]).length === 0) throw new RangeError('unsupported locale');
      categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
    } catch {
      errors.push(`${locale}: invalid or unsupported locale`);
      continue;
    }
    const bundle = ownValue(resources, locale);
    if (!isRecord(bundle)) {
      errors.push(`${locale}: missing or invalid language bundle`);
      continue;
    }
    for (const key of Object.keys(bundle)) {
      if (key !== 'translation') errors.push(`${locale}: unexpected bundle key ${key}`);
    }
    const tree = ownValue(bundle, 'translation');
    if (!isRecord(tree)) {
      errors.push(`${locale}: missing or invalid translation root`);
      continue;
    }
    const expected = new Map<string, Record<string, unknown>>();
    const prefixes = new Set<string>();
    for (const [key, parameters] of declared) {
      const forms = Object.hasOwn(pluralParameters, key) ? categories.map((category) => `${key}_${category}`) : [key];
      for (const form of forms) {
        if (expected.has(form)) errors.push(`${locale}: conflicting declarations for ${form}`);
        expected.set(form, parameters);
        const segments = form.split('.');
        for (let i = 1; i < segments.length; i++) prefixes.add(segments.slice(0, i).join('.'));
      }
    }
    for (const [key, parameters] of expected) {
      const value = valueAt(tree, key);
      if (value === undefined) errors.push(`${locale}: missing ${key}`);
      else if (typeof value !== 'string' || !value.trim()) errors.push(`${locale}: ${key} must be a nonempty string`);
      else checkTemplate(value, parameters, `${locale}: ${key}`, errors);
    }
    const visit = (node: Record<string, unknown>, prefix: string): void => {
      for (const [segment, value] of Object.entries(node)) {
        const key = prefix ? `${prefix}.${segment}` : segment;
        if (expected.has(key)) continue;
        if (!prefixes.has(key)) errors.push(`${locale}: unexpected ${key}`);
        else if (!isRecord(value)) errors.push(`${locale}: ${key} must be an object`);
        else visit(value, key);
      }
    };
    visit(tree, '');
  }
  return errors;
}

export function validateI18nResources(resources: unknown): string[] {
  return validateI18nResourceFragment({
    definitions: messageDefinitions,
    locales: supportedLocales,
    pluralParameters: pluralMessageParameters,
    resources,
  });
}

export const resourceFragments: readonly RegisteredResourceFragment[] = [
  {
    name: 'courses',
    definitions: coursesCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: coursesPluralParameters,
    resources: coursesResources,
  },
  {
    name: 'handbook',
    definitions: handbookDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: handbookPluralParameters,
    resources: handbookResources,
  },
  {
    name: 'productError',
    definitions: productErrorDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: {},
    resources: productErrorResources,
  },
  {
    name: 'weatherMap',
    definitions: weatherMapDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: {},
    resources: weatherMapResources,
  },
  {
    name: 'shell',
    definitions: shellDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: shellPluralParameters,
    resources: shellResources,
  },
  {
    name: 'passkeys',
    definitions: passkeysCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: {},
    resources: passkeysResources,
  },
  {
    name: 'accessRequests',
    definitions: accessRequestsDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: accessRequestsPluralParameters,
    resources: accessRequestsResources,
  },
  {
    name: 'serverLogin',
    definitions: serverLoginDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: {},
    resources: serverLoginResources,
  },
  {
    name: 'runtime',
    definitions: { ...runtimeCopyDefinitions, ...runtimeKindDefinitions },
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: runtimeCopyPluralParameters,
    resources: runtimeResources,
  },
  {
    name: 'groups',
    definitions: groupCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: groupCopyPluralParameters,
    resources: groupCopyResources,
  },
  {
    name: 'semantic',
    definitions: semanticCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: semanticCopyPluralParameters,
    resources: semanticCopyResources,
  },
  {
    name: 'eventDetail',
    definitions: eventDetailDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: eventDetailPluralParameters,
    resources: eventDetailResources,
  },
  {
    name: 'problems',
    definitions: problemCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: problemCopyPluralParameters,
    resources: problemCopyResources,
  },
  {
    name: 'chronicleChecks',
    definitions: chronicleChecksCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: {},
    resources: chronicleChecksCopyResources,
  },
  {
    name: 'chronicleAuditor',
    definitions: chronicleAuditorCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: chronicleAuditorPluralParameters,
    resources: chronicleAuditorCopyResources,
  },
  {
    name: 'memoryAudits',
    definitions: memoryAuditsCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: memoryAuditsCopyPluralParameters,
    resources: memoryAuditsCopyResources,
  },
  {
    name: 'memory',
    definitions: memoryCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: memorySettingsCopyPluralParameters,
    resources: memoryCopyResources,
  },
  {
    name: 'commonControls',
    definitions: commonControlsDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: commonControlsPluralParameters,
    resources: commonControlsResources,
  },
  {
    name: 'problemOperations',
    definitions: problemOperationDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: {},
    resources: problemOperationsResources,
  },
  {
    name: 'developmentReports',
    definitions: developmentReportDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: {},
    resources: developmentReportResources,
  },
  {
    name: 'development',
    definitions: developmentCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: developmentCopyPluralParameters,
    resources: developmentCopyResources,
  },
  {
    name: 'sessions',
    definitions: sessionsDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: sessionsPluralParameters,
    resources: sessionsResources,
  },
  {
    name: 'sessionReading',
    definitions: sessionReadingDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: sessionReadingPluralParameters,
    resources: sessionReadingResources,
  },
  {
    name: 'sessionTurns',
    definitions: sessionTurnsDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: sessionTurnsPluralParameters,
    resources: sessionTurnsResources,
  },
  {
    name: 'overviewUsage',
    definitions: overviewUsageDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: overviewUsagePluralParameters,
    resources: overviewUsageResources,
  },
  {
    name: 'chronicleDrafts',
    definitions: chronicleDraftsCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: chronicleDraftsCopyPluralParameters,
    resources: {
      'zh-CN': { translation: chronicleDraftsCopyZhCN },
      en: { translation: chronicleDraftsCopyEn },
      'zh-HK': { translation: chronicleDraftsCopyZhHK },
      ja: { translation: chronicleDraftsCopyJa },
    },
  },
  {
    name: 'chronicleStatements',
    definitions: chronicleStatementsCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: chronicleStatementsCopyPluralParameters,
    resources: {
      'zh-CN': { translation: chronicleStatementsCopyZhCN },
      en: { translation: chronicleStatementsCopyEn },
      'zh-HK': { translation: chronicleStatementsCopyZhHK },
      ja: { translation: chronicleStatementsCopyJa },
    },
  },
  {
    name: 'chroniclePages',
    definitions: chroniclePagesCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: chroniclePagesCopyPluralParameters,
    resources: {
      'zh-CN': { translation: chroniclePagesCopyZhCN },
      en: { translation: chroniclePagesCopyEn },
      'zh-HK': { translation: chroniclePagesCopyZhHK },
      ja: { translation: chroniclePagesCopyJa },
    },
  },
  {
    name: 'chronicleTimeline',
    definitions: chronicleTimelineCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: chronicleTimelineCopyPluralParameters,
    resources: {
      'zh-CN': { translation: chronicleTimelineCopyZhCN },
      en: { translation: chronicleTimelineCopyEn },
      'zh-HK': { translation: chronicleTimelineCopyZhHK },
      ja: { translation: chronicleTimelineCopyJa },
    },
  },
  {
    name: 'chronicleFragments',
    definitions: chronicleFragmentsCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: chronicleFragmentsCopyPluralParameters,
    resources: {
      'zh-CN': { translation: chronicleFragmentsCopyZhCN },
      en: { translation: chronicleFragmentsCopyEn },
      'zh-HK': { translation: chronicleFragmentsCopyZhHK },
      ja: { translation: chronicleFragmentsCopyJa },
    },
  },
  {
    name: 'tools',
    definitions: toolsCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: toolsCopyPluralParameters,
    resources: toolsCopyResources,
  },
  {
    name: 'wordPhrases',
    definitions: wordCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: wordCopyPluralParameters,
    resources: wordCopyResources,
  },
  {
    name: 'wiki',
    definitions: wikiCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: wikiCopyPluralParameters,
    resources: wikiCopyResources,
  },
  {
    name: 'agents',
    definitions: agentsCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: agentsCopyPluralParameters,
    resources: agentsCopyResources,
  },
  {
    name: 'reviewRuns',
    definitions: reviewRunsCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: reviewRunsCopyPluralParameters,
    resources: reviewRunsCopyResources,
  },
  {
    name: 'widgetDetail',
    definitions: widgetDetailCopyDefinitions,
    locales: ['zh-CN', 'en', 'zh-HK', 'ja'],
    pluralParameters: {},
    resources: widgetDetailCopyResources,
  },
];

export function validateRegisteredResourceFragments(fragments: readonly RegisteredResourceFragment[]): string[] {
  const errors: string[] = [];
  const names = new Set<string>();
  const owners = new Map<string, string>();
  const globalDefinitions: Record<string, unknown> = messageDefinitions;
  const globalPlurals: Record<string, unknown> = pluralMessageParameters;
  for (const fragment of fragments) {
    const label = `fragment ${fragment.name}`;
    if (!fragment.name.trim() || names.has(fragment.name)) errors.push(`${label}: name must be nonempty and unique`);
    names.add(fragment.name);
    if (!sameMembers([...fragment.locales].sort(), ['en', 'ja', 'zh-CN', 'zh-HK']))
      errors.push(`${label}: must declare all four locales`);
    if (isRecord(fragment.definitions)) {
      for (const [key, parameters] of Object.entries(fragment.definitions)) {
        if (owners.has(key)) errors.push(`${label}: ${key} already owned by ${owners.get(key)}`);
        owners.set(key, fragment.name);
        const global = ownValue(globalDefinitions, key);
        if (!isRecord(global)) errors.push(`${label}: ${key} is not globally defined`);
        else if (
          !isRecord(parameters) ||
          !sameMembers(Object.keys(parameters).sort(), Object.keys(global).sort()) ||
          Object.entries(parameters).some(([name, type]) => ownValue(global, name) !== type)
        ) {
          errors.push(`${label}: ${key} parameters differ from global definition`);
        }
        if (
          isRecord(fragment.pluralParameters) &&
          ownValue(fragment.pluralParameters, key) !== ownValue(globalPlurals, key)
        )
          errors.push(`${label}: ${key} plural declaration differs from global declaration`);
      }
    }
    errors.push(...validateI18nResourceFragment(fragment).map((error) => `${label}: ${error}`));
  }
  return errors;
}

export function validateWeatherMapAssets(template: string, visuals: string): string[] {
  const errors: string[] = [];
  if (
    !template.includes('WEATHER_COPY') ||
    !template.includes('WEATHER_LOCALE') ||
    !template.includes('WEATHER_BADGES')
  )
    errors.push('weather map template must consume request copy, locale and typed badges');
  if (/[\u3400-\u9fff]/u.test(template)) errors.push('weather map template contains untranslated owned copy');
  if (/label:\s*['"][^'"]*[\u3400-\u9fff]/u.test(visuals) || /label:\s*[^;\n]*['"][^'"]*[\u3400-\u9fff]/u.test(visuals))
    errors.push('weather visuals contain untranslated display labels');
  if (!visuals.includes('weather-map-resources.json'))
    errors.push('weather visuals must share the authoritative resource defaults');
  return errors;
}

export const COPY_GLYPHS = /[·→←↑↓↗↘⇒›‹»«▸▾▶▼◀▲✓✔✗✕×•●○◦★☆≈⚠ℹ⋯]/u;

export interface GlyphAllowlist {
  allowed: ReadonlyArray<{ key: string; reason: string }>;
  pending: readonly string[];
}

function leafStrings(tree: unknown, prefix: string, out: Map<string, string>): void {
  if (typeof tree === 'string') out.set(prefix, tree);
  else if (isRecord(tree))
    for (const [key, value] of Object.entries(tree)) leafStrings(value, prefix ? `${prefix}.${key}` : key, out);
}

export function validateCopyGlyphs(resources: unknown, allowlist: GlyphAllowlist): string[] {
  const errors: string[] = [];
  const exempt = new Set([...allowlist.allowed.map(({ key }) => key), ...allowlist.pending]);
  const used = new Set<string>();
  for (const { key, reason } of allowlist.allowed)
    if (!reason.trim()) errors.push(`glyph allowlist: ${key} needs a reason`);
  if (!isRecord(resources)) return ['glyph check: resources must be an object'];
  for (const [locale, bundle] of Object.entries(resources)) {
    const leaves = new Map<string, string>();
    leafStrings(isRecord(bundle) ? bundle.translation : undefined, '', leaves);
    for (const [key, value] of leaves) {
      const glyph = COPY_GLYPHS.exec(value)?.[0];
      if (!glyph) continue;
      if (exempt.has(key)) used.add(key);
      else errors.push(`${locale}: ${key} uses "${glyph}"; draw an icon or separate by layout or a sentence`);
    }
  }
  for (const key of exempt)
    if (!used.has(key)) errors.push(`glyph allowlist: ${key} no longer uses a glyph; remove it`);
  return errors;
}

if (process.argv[1]?.endsWith('check-i18n.ts')) {
  const errors = [
    ...validateWeatherMapAssets(
      fs.readFileSync(new URL('../src/extensions/weather-alerts/assets/map.html', import.meta.url), 'utf8'),
      fs.readFileSync(new URL('../src/extensions/weather-alerts/assets/visuals.mjs', import.meta.url), 'utf8'),
    ),
    ...validateI18nResources(translationResources),
    ...validateRegisteredResourceFragments(resourceFragments),
    ...validateCopyGlyphs(
      translationResources,
      JSON.parse(
        fs.readFileSync(new URL('../config/i18n-glyph-allowlist.json', import.meta.url), 'utf8'),
      ) as GlyphAllowlist,
    ),
  ];
  if (errors.length) {
    console.error(`i18n resource check failed:\n${errors.map((error) => `- ${error}`).join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log(
      `i18n resource check passed for published locales ${supportedLocales.join(', ')}; four-language fragments: ${resourceFragments.map(({ name }) => name).join(', ')}.`,
    );
  }
}
