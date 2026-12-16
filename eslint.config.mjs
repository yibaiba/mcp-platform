import tseslint from 'typescript-eslint';
import globals from 'globals';
export default [
  { ignores: ['**/dist/**', '**/node_modules/**', '**/routeTree.gen.ts'] },
  ...tseslint.configs.recommended,
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: [
      'apps/server/**/*.{ts,mts}',
      'packages/**/*.{ts,mts}',
      'integrations/**/*.{ts,mts}',
      'tests/**/*.{ts,mts}',
      'scripts/**/*.{mts,mjs}',
    ],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
];
