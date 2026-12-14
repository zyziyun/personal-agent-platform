// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

/** @param {string[]} names @returns {Record<string, "readonly">} */
const readonly = (names) => Object.fromEntries(names.map((name) => [name, "readonly"]));

/** What Node 24 offers every module without an import. */
const nodeGlobals = readonly([
  "process",
  "Buffer",
  "console",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "clearImmediate",
  "queueMicrotask",
  "structuredClone",
  "URL",
  "URLSearchParams",
  "fetch",
  "Headers",
  "Request",
  "Response",
  "FormData",
  "AbortController",
  "AbortSignal",
  "WebSocket",
  "TextEncoder",
  "TextDecoder",
  "atob",
  "btoa",
  "crypto",
  "performance",
]);

/** The page's own names, used by callbacks that run inside a browser tab. */
const pageGlobals = readonly([
  "window",
  "document",
  "location",
  "navigator",
  "getComputedStyle",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "Event",
  "HTMLInputElement",
]);

/** A browser page or the console's service worker. */
const browserGlobals = {
  ...readonly([
    "console",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "queueMicrotask",
    "URL",
    "URLSearchParams",
    "fetch",
    "Headers",
    "Request",
    "Response",
    "FormData",
    "AbortController",
    "addEventListener",
    "caches",
    "self",
    "clients",
    "registration",
    "crypto",
  ]),
  ...pageGlobals,
};

/**
 * Lint for the TypeScript sources and tests: the recommended JavaScript and typescript-eslint rules,
 * with `any` banned in shipped code, and the shipped JavaScript gets the recommended JavaScript rules.
 * Prettier owns formatting, so no style rules are added here. The rules switched off below would each
 * need edits across many files without catching a bug; the reason is next to each one.
 */
export default tseslint.config(
  { ignores: ["dist/**", "var/**", "node_modules/**", "src/ui/tauri/**", "test-results/**", "playwright-report/**"] },
  {
    // The JavaScript that ships as is: the Node commands and bridges (bin/, deploy/, scripts/, src/ui/edge.mjs), the
    // tab and storage servers run inside the browser container (src/control/browser/scripts/*.cjs), and the console's
    // plain browser scripts (src/ui/public/*.js, the service worker among them). The recommended JavaScript rules only.
    files: ["**/*.mjs", "**/*.cjs", "src/ui/public/*.js"],
    extends: [js.configs.recommended],
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    languageOptions: { ecmaVersion: "latest", globals: nodeGlobals },
    rules: {
      // Same convention as the TypeScript code: a leading underscore marks a binding kept on purpose.
      "no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // These scripts hand callbacks to page.evaluate, which run in the page, so the page's names are in scope there.
    files: ["src/control/browser/scripts/*.cjs"],
    languageOptions: { sourceType: "commonjs", globals: { ...nodeGlobals, ...pageGlobals } },
  },
  {
    files: ["src/ui/public/*.js"],
    languageOptions: { sourceType: "script", globals: browserGlobals },
  },
  {
    files: ["**/*.ts", "**/*.tsx"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    linterOptions: {
      reportUnusedDisableDirectives: "error",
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
    // Shipped code is linted with type information, so promises that are dropped or handed to a callback that
    // ignores them are caught. Tests and root config files stay on the syntax-only rules above: they would double
    // the lint time and mostly flag fakes that are untyped on purpose.
    files: ["src/**/*.ts", "src/**/*.tsx"],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // The control plane moves JSON between the sandbox, Codex, browsers and the API; most of it is parsed with
      // JSON.parse or read from res.json() and narrowed by hand where it is used. These rules flag every such hop
      // (hundreds of sites) without pointing at a bug, so they stay off; no-explicit-any above still bans new `any`.
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      // `String(x)` and `${x}` on values typed `unknown` or `{}` are how parsed JSON fields become log and error text;
      // what they print for an object is what the code means to print, and rewriting each would change messages.
      "@typescript-eslint/no-base-to-string": "off",
      "@typescript-eslint/restrict-template-expressions": "off",
      // Many handlers are async without awaiting so they share a Promise-returning signature (route handlers, tool
      // calls, the Workspace API); dropping `async` would turn their rejections into synchronous throws.
      "@typescript-eslint/require-await": "off",
      // Rejections forward what the platform produced unchanged (a caught error, AbortSignal.reason, an IndexedDB or
      // FileReader DOMException); wrapping them would change what callers match on.
      "@typescript-eslint/prefer-promise-reject-errors": "off",
      // Most of what this flags is a `!` on an indexed read, which is a no-op only while noUncheckedIndexedAccess is
      // off; those marks record that the access was checked by hand. Its autofix also drops casts on `any`-typed JSON,
      // which changes the inferred types downstream (it broke the typecheck when tried).
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      // The promise rules stay on: dropped promises are the bugs type information can find here.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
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
