import { defineConfig, globalIgnores } from 'eslint/config'
import eslint from '@eslint/js'
import tseslint from 'typescript-eslint'
import importPlugin from 'eslint-plugin-import-x'
import stylistic from '@stylistic/eslint-plugin'
import reactHooks from 'eslint-plugin-react-hooks'
import vitest from '@vitest/eslint-plugin'
import eslintReact from '@eslint-react/eslint-plugin'
import jsxA11y from 'eslint-plugin-jsx-a11y'

// The vault library's packages (see docs/vault-extraction.md)
const VAULT_PACKAGES = ['vault-shared', 'vault-client', 'vault-server']

// Flock's migration app, which holds the compatibility code for legacy formats (see "Backwards
// compatibility" in docs/vault-extraction.md). The main app may only use its detection module.
const MIGRATE_PATH = 'src/migrate'

const vaultPackageZones = [
  {
    target: './packages',
    from: './src',
    message: 'Vault library code must not import Flock app code. Inject it instead (see docs/vault-extraction.md).',
  },
  {
    target: './packages/vault-shared',
    from: ['./packages/vault-client', './packages/vault-server'],
    message: '@vault/shared must not depend on the client or server.',
  },
  {
    target: './packages/vault-server',
    from: './packages/vault-client',
    message: '@vault/server must not depend on the client.',
  },
  {
    target: './packages/vault-client/src/keys',
    from: ['./packages/vault-client/src/client', './packages/vault-client/src/worker'],
    message: 'The sync engine builds on keys/, not the reverse. Move what both need to utils/ or shared/.',
  },
  {
    target: './packages/vault-client/src/worker',
    from: './packages/vault-client/src/client',
    message: 'The sync worker must not import main-thread code. Move what both need to utils/ or shared/.',
  },
]

// Specs may borrow worker test utilities, so this zone only applies to source files
const vaultClientNeutralZones = [
  {
    target: ['./packages/vault-client/src/utils', './packages/vault-client/src/shared'],
    from: [
      './packages/vault-client/src/keys',
      './packages/vault-client/src/client',
      './packages/vault-client/src/worker',
    ],
    message: 'utils/ and shared/ are neutral: both sides import them, so they must not import keys/, client/ or worker/.',
  },
]

const vaultPackageImportPatterns = [
  { regex: '^vitest$', allowTypeImports: true },
  { regex: '^src/', message: 'Vault library code must not import Flock app code.' },
]

const vaultClientImportPatterns = [
  ...vaultPackageImportPatterns,
  {
    regex: '^@vault/server$',
    allowTypeImports: true,
    message: '@vault/client may only import types from @vault/server (it is a type-only peer dependency).',
  },
]

// The main thread may share the worker's types, but a value import bundles worker code (and its
// dependencies, such as Automerge) into the page. no-restricted-paths can't allow type imports.
const vaultClientMainThreadImportPatterns = [
  ...vaultClientImportPatterns,
  {
    regex: '^(\\.\\./)+worker(/|$)',
    allowTypeImports: true,
    message: 'Main-thread code may only import types from worker/. Move what both need to utils/ or shared/.',
  },
]

const baseImportPatterns = [
  { regex: '^@mui/[^/]+$' },
  { regex: '^vitest$', allowTypeImports: true },
  { regex: 'docstore/core$', allowTypeImports: true, message: "Import from 'docstore/core' is restricted (functions are internal to docstore module)" },
]

const baseImportPaths = [
  { name: 'react', importNames: ['lazy'], message: "Use `lazy` from 'src/utils/lazy' so tests can wait for lazy loads." },
]

// Automerge belongs to @vault/client. The root package doesn't depend on it, but it's hoisted into
// node_modules, so without this rule an import from Flock would still resolve.
const appImportPatterns = [
  ...baseImportPatterns,
  { regex: '^@automerge/', message: 'Automerge is internal to @vault/client. Use its entry points instead.' },
]

export default defineConfig([
  globalIgnores([
    'node_modules',
    'build',
    'dist',
    'coverage',
    'eslint.config.js',
    'src/setupTests.ts',
    'src/sst-env.d.ts',
    'src/types/react.d.ts',
    'src/vault/types.d.ts',
    'sst-env.d.ts',
  ]),
  eslint.configs.recommended,
  tseslint.configs.eslintRecommended,
  tseslint.configs.recommended,
  importPlugin.flatConfigs.errors,
  importPlugin.flatConfigs.warnings,
  importPlugin.flatConfigs.typescript,
  {
    plugins: {
      '@stylistic': stylistic,
      'react-hooks': reactHooks,
      vitest,
      'jsx-a11y': jsxA11y,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      ...vitest.configs.recommended.rules,
      ...jsxA11y.flatConfigs.recommended.rules,
      'arrow-parens': ['error', 'as-needed'],
      'lines-between-class-members': ['error', 'always', { exceptAfterSingleLine: true }],
      'no-console': ['error', { allow: ['warn', 'error', 'info'] }],
      'no-multiple-empty-lines': ['error', { max: 2, maxEOF: 1 }],
      'no-plusplus': ['error', { allowForLoopAfterthoughts: true }],
      'import-x/no-rename-default': 'off',
      '@stylistic/semi': ['error', 'never'],
      '@stylistic/indent': ['error', 2],
      'no-restricted-imports': ['error', { patterns: baseImportPatterns, paths: baseImportPaths }],
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    extends: [eslintReact.configs['recommended-type-checked']],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        ecmaVersion: 'latest',
      },
    },
    rules: {
      '@typescript-eslint/no-use-before-define': ['error', { functions: false }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_$',
          caughtErrorsIgnorePattern: '^_$',
          ignoreRestSiblings: true,
        },
      ],
      '@typescript-eslint/dot-notation': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-import-type-side-effects': 'error',
      // eslint-plugin-react-hooks (the React team's plugin) already reports these
      '@eslint-react/rules-of-hooks': 'off',
      '@eslint-react/exhaustive-deps': 'off',
      '@eslint-react/error-boundaries': 'off',
      '@eslint-react/purity': 'off',
      '@eslint-react/set-state-in-effect': 'off',
      '@eslint-react/set-state-in-render': 'off',
      '@eslint-react/static-components': 'off',
      '@eslint-react/unsupported-syntax': 'off',
      '@eslint-react/use-memo': 'off',
      // Matches any `createContext()` call, including tRPC's request context in server specs
      '@eslint-react/naming-convention-context-name': 'off',
      // Index-based keys are deliberate where rows have no stable identity of their own
      '@eslint-react/no-array-index-key': 'off',
    },
  },
  {
    files: ['packages/**/*.ts'],
    rules: {
      'import-x/no-restricted-paths': ['error', { zones: vaultPackageZones }],
      'no-restricted-imports': ['error', { patterns: vaultPackageImportPatterns }],
    },
  },
  {
    files: ['packages/vault-client/src/**/*.ts'],
    ignores: ['**/*.spec.ts', '**/__test__/**'],
    rules: {
      'import-x/no-restricted-paths': ['error', { zones: [...vaultPackageZones, ...vaultClientNeutralZones] }],
      'no-restricted-imports': ['error', { patterns: vaultClientImportPatterns }],
    },
  },
  {
    files: ['packages/vault-client/src/client/**/*.ts'],
    ignores: ['**/*.spec.ts', '**/__test__/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: vaultClientMainThreadImportPatterns }],
    },
  },
  ...VAULT_PACKAGES.map(name => ({
    files: [`packages/${name}/**/*.ts`],
    rules: {
      'import-x/no-extraneous-dependencies': ['error', { packageDir: `./packages/${name}` }],
    },
  })),
  {
    files: ['src/**/*.{ts,tsx}', 'cypress/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', { patterns: appImportPatterns, paths: baseImportPaths }],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: [`${MIGRATE_PATH}/**`],
    rules: {
      'import-x/no-restricted-paths': [
        'error',
        {
          zones: [
            {
              target: './src',
              from: `./${MIGRATE_PATH}`,
              except: ['./detection.ts'],
              message: 'The main app may only import the migration app detection module (see docs/vault-extraction.md).',
            },
          ],
        },
      ],
    },
  },
  {
    files: [`${MIGRATE_PATH}/detection.ts`],
    rules: {
      'import-x/no-restricted-paths': [
        'error',
        {
          zones: [
            {
              target: `./${MIGRATE_PATH}/detection.ts`,
              from: `./${MIGRATE_PATH}/legacy`,
              message: 'The main app imports detection.ts, so it must not pull in legacy code.',
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      '**/*.spec.ts',
      '**/*.spec.tsx',
      '**/tests/**/*.ts',
      '**/tests/**/*.tsx',
      '**/__test__/**/*.ts',
      '**/__test__/**/*.tsx',
      '**/__tests__/**/*.ts',
      '**/__tests__/**/*.tsx',
      '**/test/**/*.ts',
      '**/testUtils.ts',
    ],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/dot-notation': 'off',
      // Specs stub hooks with plain functions that must keep the hook's name
      '@eslint-react/no-unnecessary-use-prefix': 'off',
      'vitest/expect-expect': [
        'error',
        {
          assertFunctionNames: ['expect', 'checkA11y'],
        },
      ],
      // Test files share module state (`isolate: false`), so a module mock would leak into
      // whichever files run after it in the same worker
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.object.name='vi'][callee.property.name=/^(mock|doMock)$/]",
          message: 'Test files share module state, so vi.mock leaks between them. Use vi.spyOn on the module namespace '
            + '(or spyOnExports) in beforeEach, or for a package, its mutable copy in the setup file.',
        },
      ],
    },
  },
  {
    files: ['e2e/**/*.e2e.ts'],
    rules: {
      'vitest/expect-expect': ['error', { assertFunctionNames: ['expect', 'expect*'] }],
    },
  },
  {
    // Setup files mock each package that specs spy on once, with a mutable copy that every file shares
    files: ['packages/*/test/setup.ts'],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
])
