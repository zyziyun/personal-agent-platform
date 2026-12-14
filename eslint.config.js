// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

/**
 * Lint for the TypeScript sources and tests: the recommended JavaScript and typescript-eslint rules,
 * with `any` banned in shipped code. Prettier owns formatting, so no style rules are added here.
 * The rules switched off below would each need edits across many files without catching a bug; the
 * reason is next to each one.
 */
export default tseslint.config(
  { ignores: ["dist/**", "var/**", "node_modules/**", "src/ui/tauri/**", "test-results/**", "playwright-report/**"] },
  {
    files: ["**/*.ts", "**/*.tsx"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    linterOptions: {
      // Some comments disable rules (no-console) this config does not enable; they still speak for editors that do.
      reportUnusedDisableDirectives: "off",
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      // A leading underscore marks a parameter or binding kept on purpose (an interface's signature, a value
      // left out of a rest spread); that is the convention the codebase already follows.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      // Input validation matches control characters on purpose (names, paths, headers must not carry them).
      "no-control-regex": "off",
      // Errors that cross into the API or the logs are rethrown as fixed, secret-free messages; attaching the
      // original as `cause` would carry the URL or token those messages exist to keep out.
      "preserve-caught-error": "off",
      // Flags `let x = fallback` before a try or a branch that reassigns it; rewriting those is churn, not a fix.
      "no-useless-assignment": "off",
      // Redundant escapes in regular expressions and strings are harmless; editing validation regexes is not.
      "no-useless-escape": "off",
      // Byte-order marks and CJK ranges appear in strings, templates and regexes on purpose; elsewhere they still fail.
      "no-irregular-whitespace": ["error", { skipStrings: true, skipTemplates: true, skipRegExps: true }],
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      // Tests read untyped JSON responses and build partial fakes of large interfaces; typing every one of them
      // would rewrite the suite without testing anything new. Shipped code under src/ keeps the ban.
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
