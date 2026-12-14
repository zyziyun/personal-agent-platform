import { expect, it, vi } from "vitest";
import { startSandboxRuntime } from "../../src/control/index.js";
import type { AppContext } from "../../src/control/context.js";
import { Logger } from "../../src/common/logger.js";
import { testConfig } from "../helpers/harness.js";

it("replaces an outdated tab server as soon as the sandbox is up, not at the next task", async () => {
  const cfg = testConfig("/tmp/pa-runtime-start", 1, { PA_SANDBOX_AUTOSTART: "1" });
  const ensure = vi.fn(async () => undefined);
  const ctx = {
    cfg,
    log: new Logger("error", undefined, false),
    sandboxSetupError: null,
    sandboxSurfaces: null,
    container: {
      node: { check: async () => ({ ok: true }) },
      ensureRunning: async () => ({ image: "img", healthy: true }),
      alignBrowserIdentity: async () => false,
      surfaces: async () => ({}),
    },
    agent: { ensureSession: async () => undefined },
    tabs: { ensure },
    documents: { ensureProvisioned: async () => undefined },
  } as unknown as AppContext;
  await startSandboxRuntime(ctx);
  expect(ensure).toHaveBeenCalledTimes(1);
  expect(ctx.sandboxSetupError).toBeNull();
});

it("checks the document tools on every start, without waiting for them or failing with them", async () => {
  const cfg = testConfig("/tmp/pa-runtime-start", 1, { PA_SANDBOX_AUTOSTART: "1" });
  let release: (err: Error) => void = () => undefined;
  const ensureProvisioned = vi.fn(
    () =>
      new Promise<void>((_, reject) => {
        release = reject;
      }),
  );
  const order: string[] = [];
  const ctx = {
    cfg,
    log: new Logger("error", undefined, false),
    sandboxSetupError: null,
    sandboxSurfaces: null,
    container: {
      node: { check: async () => ({ ok: true }) },
      ensureRunning: async () => {
        order.push("container");
        return { image: "img", healthy: true };
      },
      alignBrowserIdentity: async () => false,
      surfaces: async () => ({}),
    },
    agent: {
      ensureSession: async () => {
        order.push("session");
      },
    },
    documents: {
      ensureProvisioned: () => {
        order.push("documents");
        return ensureProvisioned();
      },
    },
  } as unknown as AppContext;
  // The install is still running when the start returns, session established.
  await startSandboxRuntime(ctx);
  // The session and the browser/document setup overlap; neither waits for the install.
  expect(order[0]).toBe("container");
  expect([...order].sort()).toEqual(["container", "documents", "session"]);
  expect(ctx.sandboxSetupError).toBeNull();
  release(new Error("apt-get update failed"));
  await new Promise((r) => setTimeout(r, 5));
  expect(ctx.sandboxSetupError).toBeNull();
  await startSandboxRuntime(ctx);
  expect(ensureProvisioned).toHaveBeenCalledTimes(2);
});

it("installs the market data libraries on every start in the background, never failing the start", async () => {
  const cfg = testConfig("/tmp/pa-runtime-start", 1, { PA_SANDBOX_AUTOSTART: "1" });
  let release: (err: Error) => void = () => undefined;
  const ensureMarketLibraries = vi.fn(
    () =>
      new Promise<boolean>((_, reject) => {
        release = reject;
      }),
  );
  const ctx = {
    cfg,
    log: new Logger("error", undefined, false),
    sandboxSetupError: null,
    sandboxSurfaces: null,
    container: {
      node: { check: async () => ({ ok: true }) },
      ensureRunning: async () => ({ image: "img", healthy: true }),
      alignBrowserIdentity: async () => false,
      surfaces: async () => ({}),
      ensureMarketLibraries,
    },
    agent: { ensureSession: async () => undefined },
    documents: { ensureProvisioned: async () => undefined },
  } as unknown as AppContext;
  // The pip install is still running when the start returns.
  await startSandboxRuntime(ctx);
  expect(ensureMarketLibraries).toHaveBeenCalledTimes(1);
  expect(ctx.sandboxSetupError).toBeNull();
  release(new Error("pip failed"));
  await new Promise((r) => setTimeout(r, 5));
  expect(ctx.sandboxSetupError).toBeNull();
});

it("leaves the browser alone when the configured build could not be checked", async () => {
  const cfg = testConfig("/tmp/pa-runtime-start", 1, { PA_SANDBOX_AUTOSTART: "1" });
  cfg.browser.build = {
    packages: [{ url: "https://example.com/chromium.deb", sha256: "a".repeat(64) }],
    arch: "aarch64",
  };
  let fail = true;
  const align = vi.fn(async () => false);
  const ctx = {
    cfg,
    log: new Logger("error", undefined, false),
    sandboxSetupError: null,
    sandboxSurfaces: null,
    container: {
      node: { check: async () => ({ ok: true }) },
      ensureRunning: async () => ({ image: "img", healthy: true }),
      keepBrowserCookies: async () => false,
      patchNoVnc: async () => false,
      surfaces: async () => ({}),
      ensureBrowserBuild: async () => {
        if (fail) throw new Error("curl: (6) Could not resolve host");
        return { binary: "/opt/pa-browser/chromium-x/root/usr/lib/chromium/chromium", libraryPath: "/lib" };
      },
      alignBrowserIdentity: align,
    },
    agent: { ensureSession: async () => undefined },
    documents: { ensureProvisioned: async () => undefined },
  } as unknown as AppContext;
  // A transient failure must not switch the running newer browser back to the image's older one.
  await startSandboxRuntime(ctx);
  expect(align).not.toHaveBeenCalled();
  expect(ctx.sandboxSetupError).toBeNull();
  fail = false;
  await startSandboxRuntime(ctx);
  expect(align).toHaveBeenCalledWith(cfg.browser.timezone, {
    binary: "/opt/pa-browser/chromium-x/root/usr/lib/chromium/chromium",
    libraryPath: "/lib",
  });
});

it("does not provision a container its caller has just brought up again", async () => {
  const cfg = testConfig("/tmp/pa-runtime-start", 1, { PA_SANDBOX_AUTOSTART: "1" });
  const ensureRunning = vi.fn(async () => ({ image: "img", healthy: true }));
  const ensureSession = vi.fn(async () => undefined);
  const ctx = {
    cfg,
    log: new Logger("error", undefined, false),
    sandboxSetupError: null,
    sandboxSurfaces: null,
    container: {
      node: { check: async () => ({ ok: true }) },
      ensureRunning,
      alignBrowserIdentity: async () => false,
      surfaces: async () => ({}),
    },
    agent: { ensureSession },
    documents: { ensureProvisioned: async () => undefined },
  } as unknown as AppContext;
  await startSandboxRuntime(ctx, undefined, { image: "img", healthy: true } as never);
  expect(ensureRunning).not.toHaveBeenCalled();
  expect(ensureSession).toHaveBeenCalledTimes(1);
  expect(ctx.sandboxSetupError).toBeNull();
});
