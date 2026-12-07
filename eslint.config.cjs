const tencent = require('eslint-config-tencent/flat');
const tencentPrettier = require('eslint-config-tencent/prettier');
const importPlugin = require('eslint-plugin-import');
const prettierPlugin = require('eslint-plugin-prettier');
const globals = require('globals');
const tseslint = require('typescript-eslint');

// eslint-config-tencent/prettier also enables the internal `chalk/chalk`
// warning rule, whose schema is rejected by ESLint 9. Drop it.
const prettierRules = { ...tencentPrettier.rules };
delete prettierRules['chalk/chalk'];

module.exports = tseslint.config(
  {
    ignores: ['node_modules/', 'dist/', 'build/', 'coverage', '.vscode', '.idea', 'i18n/'],
  },
  ...tencent({
    tsconfigRootDir: __dirname,
    project: './tsconfig.json',
  }),
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'off',
    },
    // Plugins are already registered by the Tencent flat configs above
    // (`import`) and by typescript-eslint (`@typescript-eslint`), so only
    // rules and settings are layered here to avoid redefining a plugin.
    plugins: {
      prettier: prettierPlugin,
    },
    languageOptions: {
      ecmaVersion: 2021,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.jest,
      },
    },
    settings: {
      react: {
        pragma: 'React',
        version: '17.0.2',
      },
      'import/extensions': ['.js', '.jsx', '.ts', '.tsx'],
      'import/parsers': {
        '@typescript-eslint/parser': ['.ts', '.tsx'],
      },
      'import/resolver': {
        typescript: {
          alwaysTryTypes: true,
          project: ['./tsconfig.json'],
        },
      },
      polyfills: ['es:all'],
    },
    rules: {
      ...importPlugin.flatConfigs.errors.rules,
      ...importPlugin.flatConfigs.typescript.rules,
      ...prettierRules,
      'import/no-unresolved': 'off',
      'import/order': [
        'error',
        {
          groups: ['builtin', 'external', 'internal', ['parent', 'sibling'], 'index'],
          'newlines-between': 'always',
          alphabetize: {
            order: 'asc',
            caseInsensitive: true,
          },
        },
      ],
    },
  },
);
