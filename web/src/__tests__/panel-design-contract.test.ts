import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import * as ts from 'typescript-eslint-compiler';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

function sourceFiles(dir: string): string[] {
  const absolute = resolve(process.cwd(), dir);
  return readdirSync(absolute).flatMap((name) => {
    const path = join(absolute, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(relative(process.cwd(), path));
    return /\.(tsx?|css)$/.test(name) && !/\.test\./.test(name) ? [relative(process.cwd(), path)] : [];
  });
}

function themeTokens(theme: 'light' | 'dark'): Record<string, string> {
  const css = read('web/src/index.css');
  const opener = theme === 'light' ? ":root,\n[data-theme='light'] {" : "[data-theme='dark'] {";
  const start = css.indexOf(opener);
  if (start < 0) throw new Error(`missing ${theme} theme block`);
  const body = css.slice(start + opener.length, css.indexOf('\n}', start));
  return Object.fromEntries(
    [...body.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].map((match) => [match[1], match[2].trim()]),
  );
}

function floatingRoots(): Array<{ at: string; large: boolean }> {
  const roots: Array<{ at: string; large: boolean }> = [];
  for (const file of sourceFiles('web/src').filter((path) => path.endsWith('.tsx'))) {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attribute = (name: string) =>
          node.attributes.properties.find(
            (prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && prop.name.getText() === name,
          );
        const role = attribute('role')?.initializer?.getText() ?? '';
        const className = attribute('className')?.initializer?.getText() ?? '';
        const floats =
          /\b(?:absolute|fixed)\b/.test(className) &&
          /\bz-/.test(className) &&
          /\bborder\b/.test(className) &&
          /\bbg-(?:surface|canvas)\b/.test(className);
        if (/^["'{]*(?:dialog|alertdialog|menu)["'}]*$/.test(role) || floats) {
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          roots.push({ at: `${file}:${line}`, large: /\brounded-lg\b/.test(className) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return roots;
}

describe('panel design contract', () => {
  it('pins the design-system dark token values (board 01)', () => {
    expect(themeTokens('dark')).toMatchObject({
      '--bg-canvas': '#181825',
      '--bg-sidebar': '#11111b',
      '--bg-inset': 'transparent',
      '--inset-border': 'var(--border)',
      '--inset-selected': 'var(--bg-hover)',
      '--bg-surface': '#1e1e2e',
      '--bg-hover': '#282839',
      '--border': '#313244',
      '--border-strong': '#45475a',
      '--text': '#cdd6f4',
      '--text-secondary': '#bac2de',
      '--text-muted': '#a6adc8',
      '--text-disabled': '#6c7086',
      '--text-placeholder': '#9399b2',
      '--danger-text': '#f38ba8',
      '--accent': '#cba6f7',
      '--accent-text': '#cba6f7',
      '--action': '#5b4a86',
      '--action-border': '#8370bf',
      '--action-hover': '#65538f',
      '--action-active': '#52427a',
      '--item-current': '#4a4163',
      '--positive': '#a6e3a1',
      '--warning': '#eac673',
      '--danger': '#f38ba8',
      '--info': '#74c7ec',
      '--idle': '#7f849c',
      '--link': '#89b4fa',
      '--positive-soft': '#364143',
      '--warning-soft': '#413d43',
      '--danger-soft': '#443244',
      '--info-soft': '#2c394c',
      '--chart-1': '#3987e5',
      '--chart-2': '#d55181',
      '--chart-3': '#c98500',
      '--chart-other': '#45475a',
    });
  });

  it('pins the design-system light token values (board 01)', () => {
    expect(themeTokens('light')).toMatchObject({
      '--bg-canvas': '#faf9fb',
      '--bg-sidebar': '#f3f1f6',
      '--bg-inset': '#f3f1f6',
      '--inset-border': 'transparent',
      '--inset-selected': '#ffffff',
      '--bg-surface': '#ffffff',
      '--bg-hover': '#f3f1f6',
      '--border': '#e5e1ea',
      '--border-strong': '#d5d0dd',
      '--text': '#1c1a22',
      '--text-secondary': '#3d3a46',
      '--text-muted': '#5e5a68',
      '--text-disabled': '#a6a2ae',
      '--text-placeholder': '#716d7a',
      '--danger-text': '#a6383c',
      '--accent': '#8c6fd2',
      '--accent-text': '#6e4fb0',
      '--action': '#d6c8f5',
      '--action-border': '#a88ee0',
      '--action-border-disabled': '#e0d6f6',
      '--action-hover': '#cdbdf2',
      '--action-active': '#c2afee',
      '--item-current': '#e4dbf6',
      '--positive': '#479c4d',
      '--warning': '#b37900',
      '--danger': '#d55759',
      '--info': '#0095c1',
      '--idle': '#7f8793',
      '--link': '#1959d5',
      '--positive-soft': '#e8f7e8',
      '--warning-soft': '#fbf0e0',
      '--danger-soft': '#ffecea',
      '--info-soft': '#e1f6ff',
      '--chart-1': '#2a78d6',
      '--chart-2': '#e87ba4',
      '--chart-3': '#eda100',
      '--chart-other': '#d5d0dd',
    });
  });

  it('keeps insets off the sidebar ground so dark inner layers never go darker', () => {
    const offenders = sourceFiles('web/src').filter(
      (file) =>
        file !== 'web/src/pages/ServerLoginPage.tsx' &&
        /(?<![-\w])bg-sidebar\b|var\(--color-sidebar\)/.test(read(file)),
    );
    expect(offenders).toEqual([]);
  });

  it('defines the type, spacing and radius scales of board 01', () => {
    const css = read('web/src/index.css');
    for (const declaration of [
      '--text-h1: 600 22px/28px',
      '--text-h2: 600 17px/24px',
      '--text-body: 400 14px/22px',
      '--text-row: 400 13px/18px',
      '--text-meta: 400 12px/16px',
      '--text-caption: 400 11px/14px',
      '--text-mono: 400 12px/16px',
      '--radius-xs: 6px',
      '--spacing: 4px',
    ]) {
      expect(css, declaration).toContain(declaration);
    }
  });

  it('keeps retired token names out of the source', () => {
    const retired =
      /(?<![\w-])(?:bg|text|border|ring|outline|fill|stroke|from|to|via|decoration|divide|shadow|accent)-(?:bg-(?:primary|surface|elevated)|text-(?:primary|strong|faint|subtle)|element(?:-hover|-active)?|card|subtle|selected(?:-strong)?|canvas-hover|border-subtle|accent-soft-text|action-contrast|sev-[a-z-]+|cat-[a-z-]+|zebra|bubble-user|invalid(?:-bg)?|status-success(?:-bg)?|alert-(?:surface|border)|metric|link-soft)(?![\w-])/;
    const retiredGrounds = /(?<![\w-])(?:bg|border|ring|fill|stroke)-row(?![\w-])/;
    const retiredVar =
      /var\(--(?:bg-(?:subtle|element(?:-hover|-active)?)|text-(?:strong|faint)|border-subtle|sev-[a-z-]+|accent-soft-text|action-contrast|cat-[a-z-]+|bubble-user|link-soft|metric-label|solid)\b/;
    for (const file of sourceFiles('web/src')) {
      const source = read(file);
      expect(source, file).not.toMatch(retired);
      expect(source, file).not.toMatch(retiredGrounds);
      expect(source, file).not.toMatch(retiredVar);
    }
  });

  it('keeps the design-system radii', () => {
    const css = read('web/src/index.css');
    for (const declaration of ['--radius-xs: 6px', '--radius-sm: 8px', '--radius-md: 10px', '--radius-lg: 16px']) {
      expect(css).toContain(declaration);
    }
  });

  it('drops the amber accent and keeps status colours apart from the accent', () => {
    const css = read('web/src/index.css').toLowerCase();
    for (const amber of ['#d2a85b', '#8a6318', '#e5c98f', '#7a5714']) expect(css).not.toContain(amber);
    for (const theme of ['light', 'dark'] as const) {
      const tokens = themeTokens(theme);
      expect(tokens['--warning'], theme).not.toBe(tokens['--accent']);
      expect(tokens['--warning'], theme).not.toBe(tokens['--accent-text']);
      expect(tokens['--info'], theme).not.toBe(tokens['--link']);
    }
  });

  it('keeps accent text on the text-safe token and off white', () => {
    for (const file of sourceFiles('web/src')) {
      const source = read(file);
      expect(source, file).not.toMatch(/\btext-accent(?![-\w])/);
      expect(source, file).not.toMatch(/\btext-white\b/);
    }
  });

  it('draws every primary button from the shared Button styles', () => {
    const css = read('web/src/index.css');
    expect(css).toMatch(/\.btn-primary \{\s*background: var\(--action\);\s*border-color: var\(--action-border\);/);
    expect(css).toMatch(/\.btn-primary:disabled \{[^}]*var\(--action-border-disabled\)/);
    expect(css).toMatch(/\.btn-danger-solid \{[^}]*border-color: transparent/);
    for (const file of sourceFiles('web/src')) {
      expect(read(file), file).not.toMatch(/(?<![-\w:])bg-action(?![-\w])/);
    }
  });

  it('draws the usage chart on the shared chart ramp', () => {
    for (const mode of ['light', 'dark'] as const) {
      const tokens = themeTokens(mode);
      expect(tokens).toHaveProperty('--chart-1');
      expect(tokens).toHaveProperty('--chart-2');
      expect(tokens).toHaveProperty('--chart-3');
      expect(tokens).toHaveProperty('--chart-other');
      expect(Object.keys(tokens).filter((name) => name.startsWith('--usage-'))).toEqual([]);
    }
    const usage = read('web/src/pages/UsagePage.tsx');
    expect(usage).toContain("const SERIES_COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)'];");
    expect(usage).toContain("const OTHER_COLOR = 'var(--chart-other)';");
    expect(usage).not.toMatch(/var\(--usage-/);
    expect(usage).not.toMatch(/font-mono|fontFamily/);
  });

  it('keeps every font size at 11px or more', () => {
    for (const file of sourceFiles('web/src')) {
      const source = read(file);
      expect(source, file).not.toMatch(/text-\[(?:[0-9]|10)(?:\.\d+)?px\]/);
      expect(source, file).not.toMatch(/fontSize=\{?["']?(?:[0-9]|10)(?:\.\d+)?["']?\}?(?![\d.])/);
      expect(source, file).not.toMatch(/fontSize:\s*["']?(?:[0-9]|10)(?:\.\d+)?(?:px)?["']?\s*[,}]/);
      expect(source, file).not.toMatch(/(?<![-\w])text-xs(?![-\w])/);
    }
    const css = read('web/src/index.css');
    expect(css).toMatch(/\.text-caption \{\n\s+font: var\(--text-caption\)/);
    expect(css).toMatch(/\.text-meta \{\n\s+font: var\(--text-meta\)/);
    expect(css).toMatch(/\.text-mono \{\n\s+font: var\(--text-mono\)/);
    expect(css).toMatch(/@layer components \{\n\s+\.text-h1 \{/);
    expect(css).not.toMatch(/font(?:-size)?:[^;\n]*\b(?:[0-9]|10)px/);
  });

  it('keeps short status pills on one line', () => {
    expect(read('web/src/components/ui/StatusPill.tsx')).toMatch(
      /inline-flex min-h-\[22px\] items-center whitespace-nowrap/,
    );
    expect(read('web/src/components/ui/Pill.tsx')).toMatch(/whitespace-nowrap/);
    expect(read('web/src/components/ui/TabCount.tsx')).toMatch(/whitespace-nowrap/);
    const problems = read('web/src/pages/ProblemsPage.tsx');
    expect(problems).not.toContain('rounded-pill');
    expect(problems).toContain('StatusDot');
  });

  it('draws the user bubble on the neutral hover ground', () => {
    const conversation = read('web/src/pages/sessions/ConversationView.tsx');
    const bubble = conversation.match(/const USER_BUBBLE =\s*'([^']+)'/)?.[1] ?? '';
    expect(bubble).toContain('bg-hover');
    expect(bubble).not.toContain('bg-accent-soft');
  });

  it('marks the current navigation slot with the strong selected surface and an accent glyph', () => {
    const sidebar = read('web/src/components/AppSidebar.tsx');
    expect(sidebar.match(/bg-nav-current/g)?.length).toBeGreaterThanOrEqual(5);
    expect(sidebar.match(/text-accent-text/g)?.length).toBeGreaterThanOrEqual(5);
    expect(sidebar).not.toContain('bg-item-current');
  });

  it('draws selections on the rail or the page ground with the current-item fill', () => {
    const segment = read('web/src/components/ui/Segment.tsx');
    expect(segment).toContain(
      'inline-flex gap-[2px] rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] p-[3px]',
    );
    expect(segment).toContain(
      'bg-inset-selected font-semibold text-text shadow-[inset_0_0_0_1px_var(--border-strong)] dark:shadow-none',
    );
    expect(read('web/src/pages/handbook/HandbookPage.tsx')).toMatch(/\? 'bg-item-current font-semibold text-text'/);
    expect(read('web/src/pages/chronicle/statementRead.tsx')).toMatch(
      /'hovered' \? 'bg-accent-soft' : 'bg-item-current'\} text-text/,
    );
    expect(read('web/src/pages/sessions/TranscriptView.tsx')).toMatch(
      /open:bg-inset open:shadow-\[inset_0_0_0_1px_var\(--inset-border\)\]/,
    );
  });

  it('keeps the current-item fill to body text', () => {
    for (const file of sourceFiles('web/src')) {
      expect(read(file), file).not.toMatch(/(?<![-\w])bg-(?:selected|selected-strong|element-active)(?![-\w])/);
    }

    const handbook = read('web/src/pages/handbook/HandbookPage.tsx');
    expect(handbook).toMatch(/current \? 'text-text' : 'text-text-muted'/);
  });

  it('reads course conversations through the shared markdown text with a speaker label', () => {
    const course = read('web/src/pages/courses/CourseMessages.tsx');
    expect(course).toContain("from '../../components/ui/MarkdownText'");
    expect(course).toMatch(/courses\.ui\.learner/);
    expect(course).not.toMatch(/prose-blockquote:bg-item-current/);
  });

  it('lets the statement page use the global theme tokens', () => {
    expect(read('web/src/pages/chronicle/statementRead.css')).not.toMatch(/^\s*--[\w-]+\s*:/m);
  });

  it('keeps detail evidence typography distinct while the list uses the six-column reading model', () => {
    const css = read('web/src/index.css');
    const problems = read('web/src/pages/ProblemsPage.tsx');
    const detail = read('web/src/pages/ProblemDetailPage.tsx');
    expect(css).toMatch(
      /\.runtime-secondary\s*\{\s*color: var\(--text-secondary\);\s*font: 400 13px\/18px var\(--font-sans\);/,
    );
    expect(css).toMatch(
      /\.runtime-muted\s*\{\s*color: var\(--text-muted\);\s*font: 400 12px\/16px var\(--font-mono\);/,
    );
    expect(problems).toContain('data-problems-table');
    expect(problems).toContain("mode === 'history' ? 'col.groupsPast' : 'col.groups'");
    expect(problems).toContain("mode === 'history' ? issue.affectedAgentGroupIds : issue.activeAgentGroupIds");
    expect(problems).not.toContain("{ label: '原文'");
    expect(problems).not.toContain("{ label: '执行中'");
    expect(problems).not.toContain("{ label: '规模'");
    expect(detail).not.toContain('runtime-muted');
    expect(detail).not.toContain('runtime-secondary');
    expect(detail).toContain('function IdText');
  });

  it('keeps the seven core slots with per-slot secondary page groups, Chronicle coming from its extension', () => {
    const sidebar = read('web/src/components/AppSidebar.tsx');
    for (const key of ['overview', 'ops', 'groups', 'development', 'handbook', 'widgets', 'other']) {
      expect(sidebar).toContain(`message('shell.nav.${key}', {})`);
    }
    for (const id of ['ops', 'development', 'other']) {
      expect(sidebar, `slot ${id} must own a secondary page group`).toMatch(new RegExp(`^  ${id}: \\{$`, 'm'));
    }
    expect(sidebar).not.toContain('slotGroupNote');
    expect(sidebar).toContain('shadow-menu');
    expect(read('web/src/index.css')).toContain('--shadow-overlay: var(--overlay-shadow);');
    expect(sidebar).toContain("to: '/problems'");
    expect(sidebar).toContain("to: '/agents'");
    expect(sidebar).not.toContain("{ to: '/groups', label");
    expect(sidebar).toContain("to: '/development/approvals'");
    expect(sidebar).toContain("{ to: '/docs', label: message('shell.nav.handbook', {}) }");
    expect(sidebar).toContain(
      "{ id: 'serverLogin', to: '/server-login', label: message('serverLogin.title', {}), icon: LogIn }",
    );
    expect(sidebar).toContain('w-[64px]');
    expect(sidebar).toContain('size-[40px]');
    expect(sidebar).toContain('data-slot-group-panel');
    expect(sidebar).not.toContain('data-other-pages-panel');
    expect(sidebar).not.toContain('OTHER_GROUPS');
    expect(sidebar).not.toContain('shell.productOverview');
    expect(sidebar).not.toContain("{ to: '/tasks'");
    expect(sidebar).not.toContain('/chronicle');
    const contribution = read('src/extensions/chronicle/extension.ts');
    expect(contribution).toContain("{ path: '/m/chronicle/chat', titleKey: 'shell.nav.chronicleChat' }");
    expect(contribution).toContain("{ path: '/m/chronicle/clarifications', titleKey: 'shell.nav.clarifications' }");
    expect(contribution).not.toContain("path: '/m/chronicle/audit'");
    expect(sidebar).not.toContain("to: '/group-config'");
  });

  it('removes explainer copy and divider strips from the shared page scaffold', () => {
    const scaffold = read('web/src/components/ui/PageScaffold.tsx');
    expect(scaffold).not.toContain('PageIntro');
    expect(scaffold).not.toMatch(/border-[yt]/);
    expect(scaffold).toContain('rounded-md border border-border bg-surface');
  });

  it('draws corners only from the four radius tokens the design file uses', () => {
    const literal = /rounded(?:-[trblse]{1,2})?-\[(?:8|10|16|28)px\]|border-radius:\s*(?:8|10|16|28)px/;
    const offenders = sourceFiles('web/src').filter((file) => literal.test(read(file)));
    expect(offenders).toEqual([]);
  });

  it('separates group detail and overview blocks by spacing and puts lists in panels', () => {
    for (const path of ['web/src/pages/groups/GroupDetailPage.tsx', 'web/src/pages/OverviewPage.tsx']) {
      const source = read(path);
      expect(source, path).not.toMatch(/border-t border-border-subtle|space-y-\d/);
      expect(source, path).toContain('<Panel');
      if (path.endsWith('GroupDetailPage.tsx')) expect(source, path).toContain('data-group-section');
    }
    expect(read('web/src/components/ui/Panel.tsx')).toContain('rounded-md border border-border bg-surface');
    expect(read('web/src/components/runtime-board/SessionRow.tsx')).not.toContain('border-l');
  });

  it('keeps drawers flush right at full height with rounded left corners over a scrim', () => {
    const drawer = read('web/src/components/ui/Drawer.tsx');
    expect(drawer).toContain('inset-y-0 right-0');
    expect(drawer).toContain('rounded-l-[12px]');
    expect(drawer).toContain('bg-scrim');
    expect(drawer.match(/border-l\b/g)).toHaveLength(1);
    expect(drawer).toMatch(/!modal &&\s+'rounded-none border-l border-border/);
    expect(drawer).toContain('max-md:bottom-[calc(70px+env(safe-area-inset-bottom))]');
    expect(read('web/src/components/AppSidebar.tsx')).toContain('bottom-0 z-[60] grid h-[70px]');
  });

  it('keeps dialogs and drawers on the large radius', () => {
    const dialog = read('web/src/components/ui/Dialog.tsx');
    expect(dialog).toContain('fixed z-50 flex flex-col rounded-lg border border-border bg-surface');
    expect(dialog).toContain('fixed inset-0 z-40');
    expect(dialog).toContain("center: 'bg-scrim'");
    expect(dialog).toContain("sheet: 'bg-scrim'");
    expect(dialog).toContain("fullscreen: 'bg-black/60'");
    expect(dialog.match(/bg-black\/60/g)).toHaveLength(1);
    expect(dialog).toContain('w-[min(400px,calc(100vw-32px))]');
    for (const file of [
      'web/src/components/ui/ConfirmDialog.tsx',
      'web/src/components/runtime-board/KbdCheatSheet.tsx',
      'web/src/pages/DevelopmentApprovalsPage.tsx',
    ]) {
      expect(read(file), file).toMatch(/from '(?:\.{1,2}\/)+(?:components\/)?(?:ui\/)?Dialog'/);
    }
    expect(read('web/src/pages/DevelopmentPage.tsx')).toContain("from '../components/ui/Drawer'");
    expect(read('web/src/pages/DevelopmentPage.tsx')).not.toContain('fixed bottom-5 right-5 top-5');
  });

  it('reaches Base UI only through the shared component layer', () => {
    const direct = sourceFiles('web/src').filter(
      (path) =>
        /\.tsx?$/.test(path) && !path.startsWith('web/src/components/ui/') && /['"]@base-ui\/react/.test(read(path)),
    );
    expect(direct).toEqual([]);
  });

  it('draws every floating dialog, menu and popover with the large radius', () => {
    const roots = floatingRoots();
    const at = roots.map((root) => root.at.replace(/:\d+$/, ''));
    for (const file of [
      'web/src/components/ui/Dialog.tsx',
      'web/src/components/AppSidebar.tsx',
      'web/src/pages/chronicle/statementRead.tsx',
      'web/src/pages/chronicle/FragmentsPage.tsx',
    ]) {
      expect(at, `${file} must expose a floating root to the scan`).toContain(file);
    }
    expect(
      roots
        .filter((root) => !root.large && !root.at.startsWith('web/src/components/ui/Drawer.tsx:'))
        .map((root) => root.at),
    ).toEqual([]);
  });

  it('uses the handbook rail and article typography without the retired narrow reader', () => {
    const handbook = read('web/src/pages/handbook/HandbookPage.tsx');
    const css = read('web/src/index.css');
    expect(handbook).toContain('w-[320px]');
    expect(handbook).toContain('lg:px-[48px] lg:pb-[48px] lg:pt-[32px]');
    expect(handbook).toContain("from '../../components/ui/MarkdownText'");
    expect(read('web/src/components/ui/MarkdownText.tsx')).toContain('text-[15px] leading-7');
    expect(handbook).not.toContain('max-w-[780px]');
    expect(handbook).not.toContain('handbook-reading');
  });

  it('pins every approved board to a production information-architecture marker', () => {
    const requiredMarkers: Array<[string, string[]]> = [
      ['web/src/pages/agents/AgentsLayout.tsx', ['data-agents-workbench']],
      ['web/src/pages/agents/AgentsNav.tsx', ['data-agents-nav', 'bg-nav-current']],
      ['web/src/pages/agents/AgentConversationPage.tsx', ['data-read-only-conversation']],
      ['web/src/pages/sessions/ConversationView.tsx', ['data-turn-technical-summary']],
      ['web/src/pages/sessions/TranscriptView.tsx', ['data-conversation-trace']],
      ['web/src/pages/chronicle/ChronicleChatPage.tsx', ['data-chronicle-chat-workbench']],
      ['web/src/components/AppSidebar.tsx', ['data-host-status']],
      ['web/src/components/ui/ThemeMenu.tsx', ['data-theme-menu']],
      ['web/src/pages/chronicle/TimelinePage.tsx', ['data-timeline-workbench']],
      ['web/src/pages/chronicle/TimelinePage.tsx', ['timeline-table']],
      ['web/src/pages/chronicle/EntityListPage.tsx', ['data-entity-table']],
      ['web/src/pages/chronicle/AuditPage.tsx', ['data-clarification-group', 'data-clarification-row']],
      ['web/src/pages/chronicle/OccurrencePage.tsx', ['StatementTable', 'relatedStatements']],
      ['web/src/pages/courses/CoursesPage.tsx', ['data-course-usage-summary']],
      ['web/src/pages/courses/CourseDetailPage.tsx', ['data-course-mode']],
      ['web/src/pages/courses/CourseMapCanvas.tsx', ['data-learning-map']],
      ['web/src/pages/handbook/HandbookPage.tsx', ['data-handbook-search-results']],
    ];

    for (const [path, markers] of requiredMarkers) {
      const source = read(path);
      for (const marker of markers) expect(source, `${path} must expose ${marker}`).toContain(marker);
    }
  });

  it('keeps PageHeader explainer copy out of approved board implementations', () => {
    for (const path of [
      'web/src/pages/chronicle/AuditPage.tsx',
      'web/src/pages/chronicle/EntityListPage.tsx',
      'web/src/pages/chronicle/TimelinePage.tsx',
      'web/src/pages/courses/CoursesPage.tsx',
      'web/src/pages/courses/CourseDetailPage.tsx',
      'web/src/pages/handbook/HandbookPage.tsx',
      'web/src/pages/agents/AgentConversationPage.tsx',
      'web/src/pages/UsagePage.tsx',
      'web/src/pages/chronicle/ChronicleChatPage.tsx',
    ]) {
      expect(read(path), `${path} must not add PageHeader.description`).not.toContain('description=');
    }
  });

  it('keeps the primary read-only conversation workbench free of write actions', () => {
    for (const path of ['web/src/pages/agents/AgentConversationPage.tsx', 'web/src/pages/agents/AgentsNav.tsx']) {
      const source = read(path);
      expect(source).not.toMatch(/divide-y/);
      expect(source).not.toContain('新对话');
      expect(source).not.toContain('aria-label="发送"');
      expect(source).not.toContain('bg-item-current');
    }
  });

  it('sizes the agents and usage boards in px rather than rem utilities', () => {
    const remUtility =
      /(?<![\w[:-])-?(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|leading|size|w|h|min-h)-(?:0\.5|1|1\.5|2|2\.5|3|3\.5|4|5|6|8|10|12|14|16|44)(?![\w.[-])/;
    for (const path of [
      'web/src/pages/agents/AgentsNav.tsx',
      'web/src/pages/agents/AgentConversationPage.tsx',
      'web/src/pages/agents/AgentRunsPage.tsx',
      'web/src/pages/agents/AgentRunPage.tsx',
      'web/src/pages/agents/AgentInfoPanel.tsx',
      'web/src/pages/UsagePage.tsx',
      'web/src/components/ui/FilterSelect.tsx',
    ]) {
      const source = read(path);
      expect(source, `${path} must not contain NUL bytes`).not.toContain(String.fromCharCode(0));
      const classNames = source.match(/className=(?:"[^"]*"|\{[^}]*\})|'[^'\n]*'/g) ?? [];
      for (const value of classNames) expect(value, `${path} uses a rem utility`).not.toMatch(remUtility);
    }
  });

  it('keeps removed navigation destinations out of the global keyboard map', () => {
    const keyboardMap = read('web/src/hooks/useKeyboardMap.ts');
    const cheatSheet = read('web/src/components/runtime-board/KbdCheatSheet.tsx');
    expect(keyboardMap).not.toContain("navigateTo('/tasks')");
    expect(keyboardMap).toContain("navigateTo('/agents')");
    expect(keyboardMap).not.toContain("navigateTo('/chronicle/chat')");
    expect(keyboardMap).not.toContain("navigateTo('/m/chronicle/chat')");
    expect(cheatSheet).not.toContain('任务页');
    expect(read('web/src/pages/courses/CourseDetailPage.tsx')).not.toContain('to="/sessions"');
  });
});
