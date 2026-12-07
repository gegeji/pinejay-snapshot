import * as ts from 'typescript-eslint-compiler';

import {
  isPathWithin,
  PANEL_MODULE_PATH_PREFIX,
  slotExtrasProblems,
  slotShapeProblems,
} from '../contracts/shared/panel.js';

export const PANEL_CONTRACT_FILE = 'src/shared/contracts/shared/panel.ts';
export const PANEL_REGISTRY_FILE = 'web/src/panel/registry.ts';
export const PANEL_CORE_ROUTES_FILE = 'web/src/App.tsx';

export interface PanelContractIssue {
  code: string;
  message: string;
}

interface SlotRule {
  sizes: string[];
  route: string;
}

interface PanelContractText {
  slots: string[];
  specs: Map<string, SlotRule>;
  keys: string[];
  keySlots: Map<string, string>;
  coreSlotIds: string[];
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function constInitializers(file: string, text: string): Map<string, ts.Expression> {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = new Map<string, ts.Expression>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) {
        found.set(declaration.name.text, unwrap(declaration.initializer));
      }
    }
  }
  return found;
}

function stringArray(node: ts.Expression | undefined): string[] | null {
  if (!node || !ts.isArrayLiteralExpression(node)) return null;
  const values: string[] = [];
  for (const element of node.elements) {
    const value = unwrap(element);
    if (!ts.isStringLiteralLike(value)) return null;
    values.push(value.text);
  }
  return values;
}

function propertyName(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;
}

function objectEntries(node: ts.Expression | undefined): Map<string, ts.Expression> | null {
  if (!node || !ts.isObjectLiteralExpression(node)) return null;
  const entries = new Map<string, ts.Expression>();
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) return null;
    const name = propertyName(property.name);
    if (name === null) return null;
    entries.set(name, unwrap(property.initializer));
  }
  return entries;
}

function readContract(text: string): PanelContractText | null {
  const constants = constInitializers(PANEL_CONTRACT_FILE, text);
  const slots = stringArray(constants.get('PANEL_SLOTS'));
  const keys = stringArray(constants.get('PANEL_COMPONENT_KEYS'));
  const specEntries = objectEntries(constants.get('PANEL_SLOT_SPECS'));
  const keySlotEntries = objectEntries(constants.get('PANEL_COMPONENT_SLOTS'));
  const coreSlotIds = stringArray(constants.get('CORE_RAIL_SLOT_IDS'));
  if (!slots || !keys || !specEntries || !keySlotEntries || !coreSlotIds) return null;
  const specs = new Map<string, SlotRule>();
  for (const [slot, value] of specEntries) {
    const spec = objectEntries(value);
    const sizes = stringArray(spec?.get('sizes'));
    const route = spec?.get('route');
    if (!sizes || !route || !ts.isStringLiteralLike(route)) return null;
    specs.set(slot, { sizes, route: route.text });
  }
  const keySlots = new Map<string, string>();
  for (const [key, value] of keySlotEntries) {
    if (!ts.isStringLiteralLike(value)) return null;
    keySlots.set(key, value.text);
  }
  return { slots, specs, keys, keySlots, coreSlotIds };
}

interface Declaration {
  file: string;
  line: number;
  slot: string | null;
  component: string | null;
  size: string | null | undefined;
  hasRoute: boolean;
  literal: boolean;
  routePath: string | null;
  subtree: boolean;
  placementAfter: string | null | undefined;
  linkPaths: string[] | null | undefined;
  linkTitlesLiteral: boolean;
}

function readDeclarations(file: string, text: string): Declaration[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Declaration[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'contributePanel'
    ) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const argument = node.arguments[0] ? unwrap(node.arguments[0]) : undefined;
      const entries = objectEntries(argument);
      const literal = (name: string): string | null | undefined => {
        const value = entries?.get(name);
        if (value === undefined) return undefined;
        return ts.isStringLiteralLike(value) ? value.text : null;
      };
      const slot = literal('slot');
      const component = literal('component');
      const size = literal('size');
      const route = objectEntries(entries?.get('route'));
      const routePath = route?.get('path');
      const placement = entries?.has('placement') ? objectEntries(entries.get('placement')) : undefined;
      const placementAfter = placement?.get('after');
      const linksNode = entries?.get('links');
      let linkPaths: string[] | null | undefined;
      let linkTitlesLiteral = true;
      if (linksNode !== undefined) {
        linkPaths = [];
        if (!ts.isArrayLiteralExpression(linksNode)) linkPaths = null;
        else {
          for (const element of linksNode.elements) {
            const link = objectEntries(unwrap(element));
            const linkPath = link?.get('path');
            const linkTitle = link?.get('titleKey');
            if (!linkPath || !ts.isStringLiteralLike(linkPath)) linkPaths = null;
            else linkPaths?.push(linkPath.text);
            if (!linkTitle || !ts.isStringLiteralLike(linkTitle)) linkTitlesLiteral = false;
          }
        }
      }
      found.push({
        file,
        line,
        slot: slot ?? null,
        component: component ?? null,
        size,
        hasRoute: entries?.has('route') ?? false,
        routePath: routePath && ts.isStringLiteralLike(routePath) ? routePath.text : null,
        subtree: route?.get('subtree')?.kind === ts.SyntaxKind.TrueKeyword,
        placementAfter:
          placement === undefined
            ? entries?.has('placement')
              ? null
              : undefined
            : placementAfter && ts.isStringLiteralLike(placementAfter)
              ? placementAfter.text
              : null,
        linkPaths,
        linkTitlesLiteral,
        literal: entries !== null && typeof slot === 'string' && typeof component === 'string' && size !== null,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function readRegistryKeys(text: string): string[] | null {
  const entries = objectEntries(constInitializers(PANEL_REGISTRY_FILE, text).get('PANEL_COMPONENT_REGISTRY'));
  return entries ? [...entries.keys()] : null;
}

function isHostSource(file: string): boolean {
  return (
    file.startsWith('src/') && !file.startsWith('src/shared/contracts/') && !file.startsWith('src/shared/workflow/')
  );
}

export function evaluatePanelContract(
  productionFiles: readonly string[],
  fileText: (file: string) => string | null,
): PanelContractIssue[] {
  const contractText = fileText(PANEL_CONTRACT_FILE);
  if (contractText === null || contractText.trim() === '') return [];
  const issues: PanelContractIssue[] = [];
  const contract = readContract(contractText);
  if (!contract) {
    return [
      {
        code: 'panel-contract-unreadable',
        message: `${PANEL_CONTRACT_FILE}: PANEL_SLOTS, PANEL_SLOT_SPECS, PANEL_COMPONENT_KEYS, PANEL_COMPONENT_SLOTS and CORE_RAIL_SLOT_IDS must be plain literals`,
      },
    ];
  }
  const keys = new Set(contract.keys);
  for (const slot of contract.slots) {
    if (!contract.specs.has(slot))
      issues.push({ code: 'panel-slot-without-spec', message: `slot ${slot} has no SlotSpec` });
  }
  for (const key of contract.keys) {
    if (!contract.keySlots.has(key)) {
      issues.push({ code: 'panel-component-without-slot', message: `component key ${key} is bound to no slot` });
    }
  }

  const registryText = fileText(PANEL_REGISTRY_FILE);
  const registryKeys = registryText === null ? null : readRegistryKeys(registryText);
  if (registryKeys === null) {
    issues.push({
      code: 'panel-registry-unreadable',
      message: `${PANEL_REGISTRY_FILE} must define PANEL_COMPONENT_REGISTRY as an object literal`,
    });
  } else {
    for (const key of contract.keys.filter((key) => !registryKeys.includes(key))) {
      issues.push({ code: 'panel-registry-missing-key', message: `component key ${key} has no Web registry entry` });
    }
    for (const key of registryKeys.filter((key) => !keys.has(key))) {
      issues.push({ code: 'panel-registry-unknown-key', message: `Web registry entry ${key} is not a component key` });
    }
  }

  const used = new Set<string>();
  for (const file of productionFiles) {
    if (!isHostSource(file)) continue;
    const text = fileText(file);
    if (text === null || !text.includes('contributePanel(')) continue;
    const declarations = readDeclarations(file, text);
    const pages = declarations
      .filter((declaration) => declaration.slot === 'page' && declaration.routePath !== null)
      .map((declaration) => ({ path: declaration.routePath as string, subtree: declaration.subtree }));
    const owned = (path: string) =>
      pages.some((page) => page.path === path || (page.subtree && isPathWithin(path, page.path)));
    for (const declaration of declarations) {
      const where = `${declaration.file}:${declaration.line}`;
      if (!declaration.literal || declaration.slot === null || declaration.component === null) {
        issues.push({
          code: 'panel-contribution-not-literal',
          message: `${where}: contributePanel needs an object literal with literal slot, component and size`,
        });
        continue;
      }
      const { slot, component, size } = declaration;
      used.add(component);
      if (!keys.has(component)) {
        issues.push({ code: 'panel-unknown-component', message: `${where}: unknown component key ${component}` });
      }
      const spec = contract.specs.get(slot);
      if (!spec || !contract.slots.includes(slot)) {
        issues.push({ code: 'panel-unknown-slot', message: `${where}: unknown slot ${slot}` });
        continue;
      }
      const bound = contract.keySlots.get(component);
      if (bound !== undefined && bound !== slot) {
        issues.push({
          code: 'panel-slot-mismatch',
          message: `${where}: component ${component} renders in ${bound}, not ${slot}`,
        });
      }
      for (const problem of slotShapeProblems(slot, spec, size, declaration.hasRoute)) {
        issues.push({ code: `panel-${problem.kind}-violation`, message: `${where}: ${problem.message}` });
      }
      for (const message of slotExtrasProblems(slot, spec, {
        subtree: declaration.subtree,
        placement: declaration.placementAfter !== undefined,
        links: declaration.linkPaths !== undefined,
      })) {
        issues.push({ code: 'panel-extras-violation', message: `${where}: ${message}` });
      }
      if (declaration.placementAfter === null) {
        issues.push({
          code: 'panel-contribution-not-literal',
          message: `${where}: placement needs an object literal with a literal after`,
        });
      } else if (
        declaration.placementAfter !== undefined &&
        !contract.coreSlotIds.includes(declaration.placementAfter)
      ) {
        issues.push({
          code: 'panel-unknown-core-slot',
          message: `${where}: placement.after ${declaration.placementAfter} is not a core slot`,
        });
      }
      if (declaration.linkPaths === null || !declaration.linkTitlesLiteral) {
        issues.push({
          code: 'panel-contribution-not-literal',
          message: `${where}: links need an array literal of objects with literal path and titleKey`,
        });
      }
      if (spec.route === 'link' && declaration.routePath !== null && !owned(declaration.routePath)) {
        issues.push({
          code: 'panel-link-out-of-pages',
          message: `${where}: route ${declaration.routePath} is neither a page this file contributes nor below its subtree page`,
        });
      }
      for (const linkPath of declaration.linkPaths ?? []) {
        if (!owned(linkPath)) {
          issues.push({
            code: 'panel-link-out-of-pages',
            message: `${where}: link ${linkPath} is neither a page this file contributes nor below its subtree page`,
          });
        }
      }
    }
  }
  const coreRoutes = fileText(PANEL_CORE_ROUTES_FILE);
  const prefix = PANEL_MODULE_PATH_PREFIX.slice(1, -1);
  const reserved = new RegExp(`path=["']/?${prefix}(?:/[^"']*)?["']`, 'g');
  for (const match of coreRoutes?.matchAll(reserved) ?? []) {
    issues.push({
      code: 'panel-core-route-in-module-prefix',
      message: `${PANEL_CORE_ROUTES_FILE}: core route ${match[0]} is under the module page prefix ${PANEL_MODULE_PATH_PREFIX}`,
    });
  }
  for (const key of contract.keys.filter((key) => !used.has(key))) {
    issues.push({
      code: 'panel-unused-component',
      message: `component key ${key} is not used by any Host declaration`,
    });
  }
  return issues;
}
