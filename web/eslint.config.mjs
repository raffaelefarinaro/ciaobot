import js from '@eslint/js'
import ts from '@typescript-eslint/eslint-plugin'
import tsParser from '@typescript-eslint/parser'
import globals from 'globals'
import vue from 'eslint-plugin-vue'

export default [
  { ignores: ['dist/', 'e2e/fixture/harness-dist/'] },
  ...[
    js.configs.recommended,
    ...ts.configs['flat/recommended'],
    // Keep the first adoption focused on correctness. The full recommended
    // preset also enforces thousands of formatting rules against the existing
    // templates, drowning out actionable findings.
    ...vue.configs['flat/essential'],
    {
      languageOptions: {
        globals: { ...globals.browser, ...globals.node },
      },
      rules: {
        'vue/multi-word-component-names': 'off',
        // `alert`, `confirm` and `prompt` are silent no-ops inside Ciaobot.app:
        // wry's WKUIDelegate implements no JS dialog panels, so WebKit shows
        // nothing and the call returns the default (undefined / false / null)
        // immediately. Code guarded on the result therefore aborts without telling
        // the user anything, which is how "+ New Project" became a dead button.
        // Use askConfirm / askPrompt (lib/) or a toast instead.
        'no-alert': 'error',
        // Existing legacy patterns stay advisory so `npm run lint` and the
        // pre-commit hook are usable while the baseline is paid down gradually.
        'no-empty': ['warn', { allowEmptyCatch: true }],
        'no-irregular-whitespace': 'warn',
        'no-constant-condition': 'warn',
        'no-extra-semi': 'warn',
        'no-inner-declarations': 'warn',
        'no-useless-assignment': 'warn',
        'preserve-caught-error': 'warn',
        'vue/no-ref-as-operand': 'warn',
        '@typescript-eslint/no-empty-object-type': 'warn',
        '@typescript-eslint/no-unused-expressions': 'warn',
        '@typescript-eslint/no-explicit-any': 'warn',
        '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      },
    },
  ].map(config => ({ files: ['**/*.ts', '**/*.vue'], ...config })),
  {
    files: ['**/*.vue'],
    languageOptions: { parserOptions: { parser: tsParser } },
  },
  {
    // Specs legitimately print measurement output, so `no-console` is not an
    // option here. A line tagged `[DEBUG…]` is scaffolding from someone's
    // investigation and must not ride into a commit.
    files: ['e2e/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error',
        {
          selector: "CallExpression[callee.object.name='console'] > Literal[value=/^\\[DEBUG/]",
          message: 'Remove [DEBUG…] logging before committing.',
        },
        {
          selector: "CallExpression[callee.object.name='console'] > TemplateLiteral > TemplateElement[value.raw=/^\\[DEBUG/]",
          message: 'Remove [DEBUG…] logging before committing.',
        },
      ],
    },
  },
]
