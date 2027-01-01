// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      'packages/web/dist/**',
      'out/**',
      '.superpowers/**',
      'e2e/test-results/**',
      'e2e/playwright-report/**',
      '**/.stryker-tmp/**',
      '**/reports/**'
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Plain Node scripts (no TypeScript, no bundler): Node's globals.
    files: ['scripts/**/*.mjs', 'packages/*/test/**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        URL: 'readonly',
        setTimeout: 'readonly'
      }
    }
  },
  {
    // A small type-aware guard, on shipped code only (tests are not in the packages' tsconfig).
    // It catches a promise nobody waits for or handles, an await on a non-promise, and a throw of a non-Error.
    files: ['packages/*/src/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      // Event handlers and effects may be async; every other use of a promise as a void callback is checked.
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } }
      ]
    }
  },
  {
    // fast-check is asynchronous: without `await` a property is never checked and the test passes.
    files: ['packages/*/test/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "ExpressionStatement > CallExpression[callee.object.name='fc'][callee.property.name='assert']",
          message: 'await fc.assert: without it the property is never checked'
        }
      ]
    }
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ]
    }
  }
);
