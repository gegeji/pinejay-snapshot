import { createRequire } from 'node:module';

import globals from 'globals';
import pluginJs from '@eslint/js';
import noCatchAll from 'eslint-plugin-no-catch-all';

// TypeScript 7 dropped the legacy Compiler API that typescript-eslint 8 loads at
// import time, so `typescript-eslint` throws while merely being imported. The
// project stays on tsc 7; ESLint alone is redirected to the newest compiler the
// plugin supports (aliased as `typescript-eslint-compiler`).
//
// This has to happen before typescript-eslint is evaluated, which is why the
// import below is dynamic — a static import would run before this patch. Doing
// it here rather than in a launcher script means every entry point works:
// `pnpm lint`, a bare `eslint`, and editor integrations that load the config
// directly all get the same behavior.
const require = createRequire(import.meta.url);
const Module = require('node:module');
const loadModule = Module._load;
Module._load = function loadTypeScriptForEslint(request, ...rest) {
  return loadModule.call(this, request === 'typescript' ? 'typescript-eslint-compiler' : request, ...rest);
};
const tseslint = (await import('typescript-eslint')).default;

export default [
  { ignores: ['node_modules/', 'dist/', 'container/', 'groups/', 'web/dist/'] },
  { files: ['src/**/*.{js,ts}'] },
  { languageOptions: { globals: globals.node } },
  // Injected verbatim into a widget iframe (see assets/bridge.js header), so it
  // runs in a browser and legitimately reaches window/document/observers.
  { files: ['src/extensions/widget-renderer/assets/**/*.js'], languageOptions: { globals: globals.browser } },
  pluginJs.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { 'no-catch-all': noCatchAll },
    rules: {
      'preserve-caught-error': ['error', { requireCatchParameter: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          args: 'all',
          argsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      'no-catch-all/no-catch-all': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  // sub-7 §E — `<Severity>` is the sole compliant severity renderer; raw
  // Tailwind palette classes in JSX className bypass the three-channel
  // contract (visual + DOM + AT). This rule blocks the most common
  // bypass shapes. Adding a new severity colour means editing
  // `web/src/index.css` token block; ESLint won't catch that path.
  //
  // Scope is web/ only — Node code can still log "[red]" etc. unchanged.
  {
    files: ['web/src/**/*.{ts,tsx}'],
    ignores: ['web/src/components/ui/Severity.tsx', 'web/src/**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "JSXAttribute[name.name='className'] Literal[value=/(text|bg|border)-(red|amber|emerald|rose|blue|yellow|green|pink|orange|purple|indigo|violet)-[0-9]/]",
          message:
            'Use <Severity> or a sub-7 token-based class (text-sev-*, bg-element, border-border-subtle, …).',
        },
        {
          selector:
            "JSXAttribute[name.name='className'] TemplateElement[value.raw=/(text|bg|border)-(red|amber|emerald|rose|blue|yellow|green|pink|orange|purple|indigo|violet)-[0-9]/]",
          message:
            'Use <Severity> or a sub-7 token-based class — palette colour found in a template literal className.',
        },
      ],
    },
  },
  // The panel reaches Base UI only through its own component layer, so every
  // dialog, menu and tooltip keeps one design-system look. The web tests hold
  // the same rule (panel-design-contract), since `pnpm lint` covers src/ only.
  {
    files: ['web/src/**/*.{ts,tsx}'],
    ignores: ['web/src/components/ui/**', 'web/src/**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@base-ui/react', '@base-ui/react/*'],
              message: 'Use the components in web/src/components/ui (Dialog, ConfirmDialog, Drawer, Menu, ...).',
            },
          ],
        },
      ],
    },
  },
];
