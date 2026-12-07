import { describe, expect, test } from 'vitest';

import { analyzeWidgetVisualContract, findWidgetVisualContractViolation } from './visual-contract-validation.js';

const wrapInfographic = (html: string) =>
  `<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="editorial-specimen" style="display:contents">${html}</div>`;

const requiredRoles =
  '<section data-nanoclaw-role="dominant-visual">artifact</section>' +
  '<div data-nanoclaw-role="annotation">a</div>' +
  '<div data-nanoclaw-role="annotation">b</div>' +
  '<div data-nanoclaw-role="inspection-lens" style="border-radius:50%">one</div>' +
  '<div data-nanoclaw-role="inspection-lens" style="border-radius:50%">two</div>';

describe('Agent widget visual contract', () => {
  test('rejects unmarked Agent HTML', () => {
    expect(findWidgetVisualContractViolation('<svg><text>unmarked</text></svg>')).toMatch(/data-nanoclaw-contract/);
  });

  test('rejects sibling payloads outside the declared wrapper', () => {
    const html = wrapInfographic(requiredRoles) + '<div>actual widget outside the contract</div>';
    expect(findWidgetVisualContractViolation(html)).toMatch(/exactly one outer contract wrapper/);
  });

  test('does not count hidden, empty, or commented role markers', () => {
    const fakeRoles =
      '<!-- <div data-nanoclaw-role="dominant-visual">fake</div> -->' +
      '<div hidden data-nanoclaw-role="dominant-visual">hidden</div>' +
      '<i data-nanoclaw-role="inspection-lens" style="border-radius:50%"></i>' +
      '<i data-nanoclaw-role="inspection-lens" style="border-radius:50%"></i>' +
      '<i data-nanoclaw-role="annotation"></i><i data-nanoclaw-role="annotation"></i>';
    expect(findWidgetVisualContractViolation(wrapInfographic(fakeRoles))).toMatch(/visible, non-empty descendants/);
  });

  test('a bare `hidden` attribute hides a role marker, not just `hidden="hidden"`', () => {
    const withHiddenDominant = requiredRoles.replace(
      '<section data-nanoclaw-role="dominant-visual">artifact</section>',
      '<section hidden data-nanoclaw-role="dominant-visual">artifact</section>',
    );
    const analysis = analyzeWidgetVisualContract(wrapInfographic(withHiddenDominant));
    expect(analysis.dominantVisualCount).toBe(0);
    expect(analysis.invalidRoleMarkerCount).toBeGreaterThan(0);
    expect(findWidgetVisualContractViolation(wrapInfographic(withHiddenDominant))).not.toBeNull();
  });

  test('class-based display:none also hides a role marker', () => {
    const html =
      '<style>.gone{display:none}</style>' +
      '<section class="gone" data-nanoclaw-role="dominant-visual">artifact</section>' +
      '<div data-nanoclaw-role="annotation">a</div>' +
      '<div data-nanoclaw-role="annotation">b</div>' +
      '<div data-nanoclaw-role="inspection-lens" style="border-radius:50%">one</div>' +
      '<div data-nanoclaw-role="inspection-lens" style="border-radius:50%">two</div>';
    const analysis = analyzeWidgetVisualContract(wrapInfographic(html));
    expect(analysis.dominantVisualCount).toBe(0);
  });

  test('merges multiple CSS rules for the same class instead of the last one clobbering the first', () => {
    const html =
      '<style>.lens{border-radius:50%;width:40px}@media (max-width:640px){.lens{padding:4px}}</style>' +
      '<section data-nanoclaw-role="dominant-visual">artifact</section>' +
      '<div data-nanoclaw-role="annotation">a</div>' +
      '<div data-nanoclaw-role="annotation">b</div>' +
      '<div class="lens" data-nanoclaw-role="inspection-lens">one</div>' +
      '<div class="lens" data-nanoclaw-role="inspection-lens">two</div>';
    const analysis = analyzeWidgetVisualContract(wrapInfographic(html));
    expect(analysis.circularInspectionLensCount).toBe(2);
    expect(findWidgetVisualContractViolation(wrapInfographic(html))).toBeNull();
  });

  test('rejects the explicit frozen Alma marker', () => {
    expect(
      findWidgetVisualContractViolation(
        '<div data-nanoclaw-contract="1" data-nanoclaw-kind="infographic" data-nanoclaw-style="alma-container"></div>',
      ),
    ).toMatch(/frozen historical reference/);
  });

  test('accepts a structurally declared editorial specimen', () => {
    expect(findWidgetVisualContractViolation(wrapInfographic(requiredRoles))).toBeNull();
  });

  test('rejects rectangular elements mislabeled as inspection lenses', () => {
    const falseLenses = requiredRoles.replaceAll(' style="border-radius:50%"', '');
    expect(findWidgetVisualContractViolation(wrapInfographic(falseLenses))).toMatch(/visibly circular/);
  });

  test('rejects the Graeme-James regression shape even with new markers', () => {
    const cards = `
      <svg viewBox="0 0 900 520">
        <rect x="30" y="20" width="840" height="88" rx="16"/>
        <rect x="50" y="170" width="210" height="220" rx="10"/>
        <rect x="294" y="156" width="312" height="268" rx="12"/>
        <rect x="638" y="170" width="210" height="220" rx="10"/>
      </svg>`;
    const violation = findWidgetVisualContractViolation(wrapInfographic(requiredRoles + cards));
    expect(violation).toMatch(/three or more large rounded SVG panels/);
    expect(analyzeWidgetVisualContract(wrapInfographic(requiredRoles + cards)).largeRoundedSvgPanelCount).toBe(4);
  });

  test('rejects equivalent SVG panels expressed with CSS units and percentages', () => {
    const cards = `
      <svg viewBox="0 0 900 520">
        <rect width="30%" height="120px" rx="12px"/>
        <rect width="30%" height="120px" rx="12px"/>
        <rect width="30%" height="120px" rx="12px"/>
      </svg>`;
    expect(findWidgetVisualContractViolation(wrapInfographic(requiredRoles + cards))).toMatch(
      /three or more large rounded SVG panels/,
    );
  });

  test('rejects repeated rounded HTML cards', () => {
    const cards =
      '<div style="border-radius:12px">a</div>' +
      '<div style="border-radius:12px">b</div>' +
      '<div style="border-radius:12px">c</div>';
    expect(findWidgetVisualContractViolation(wrapInfographic(requiredRoles + cards))).toMatch(/repeated card grid/);
  });

  test('counts rendered elements that reuse one neutrally named rounded CSS class', () => {
    const cards =
      '<style>.module { border-radius: 12px; }</style>' +
      '<div class="module">a</div><div class="module">b</div><div class="module">c</div>';
    expect(findWidgetVisualContractViolation(wrapInfographic(requiredRoles + cards))).toMatch(/repeated card grid/);
  });

  test('rejects rasterized infographic copy', () => {
    const raster = requiredRoles.replace(
      'artifact</section>',
      'artifact<img src="data:image/png;base64,AA==" alt="all labels baked into pixels"></section>',
    );
    expect(findWidgetVisualContractViolation(wrapInfographic(raster))).toMatch(/selectable HTML or SVG text/);
  });

  test('rejects artifact-kind changes on revision', () => {
    const chart = '<div data-nanoclaw-contract="1" data-nanoclaw-kind="chart" data-nanoclaw-style="data-chart"></div>';
    expect(findWidgetVisualContractViolation(chart, 'map')).toMatch(/cannot change/);
  });
});
