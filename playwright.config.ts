import { defineConfig, devices } from "@playwright/test";

/**
 * UI acceptance runs against a real deployment. Defaults to a LOCAL instance so
 * the public suite never touches anyone's production by accident; override with
 * PA_E2E_BASE (e.g. https://agent.example.com) for an explicit public run.
 */
const baseURL = process.env.PA_E2E_BASE ?? "http://localhost:4991";
const storageState = process.env.PA_E2E_STATE ?? "var/.auth/state.json";

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: /.*\.spec\.ts/,
  // Specs that fully mock the control plane (`page.route`) run under
  // playwright.local.config.ts against the static `dist/ui` build. They must
  // never run against a real deployment: they need no server, and one of them
  // writes visual-QA screenshots to the workspace.
  testIgnore: [
    /analytics\.spec\.ts/,
    /task-retry\.spec\.ts/,
    /draft-reply\.spec\.ts/,
    /support-card\.spec\.ts/,
    /image-zoom\.spec\.ts/,
    /task-detail-paging\.spec\.ts/,
    /gadget-history\.spec\.ts/,
    /browser-auto-open\.spec\.ts/,
    /browser-link\.spec\.ts/,
    /archived-list\.spec\.ts/,
    /conversation-management\.spec\.ts/,
    /chat-motion\.spec\.ts/,
    /menu-qa\.spec\.ts/,
    /vault\.spec\.ts/,
    /register\.spec\.ts/,
  ],
  // Failure artifacts (traces/snapshots) can contain typed secrets such as the
  // owner password, so they are written under the git-ignored var/ directory
  // which the setup creates with 0700 permissions.
  outputDir: "var/.playwright",
  timeout: 150_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  // Live deployments can hiccup; a single retry keeps signal without hiding flakes.
  retries: 1,
  reporter: [["list"]],
  use: {
    baseURL,
    // The specs are written against the Chinese console, which a browser asking for Chinese gets.
    locale: "zh-CN",
    ignoreHTTPSErrors: false,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    storageState,
  },
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/, use: { storageState: { cookies: [], origins: [] } } },
    {
      name: "desktop",
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "mobile",
      dependencies: ["setup"],
      use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    },
  ],
});
