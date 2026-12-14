import type { AppContext } from "../context.js";
import { DeviceLinks } from "../deviceLink.js";
import { EnvGateway, envFiles } from "../envs/gateway.js";
import { EnvRegistry } from "../envs/registry.js";
import { t } from "../i18n/index.js";
import { sandboxImageFiles } from "../imageTool.js";
import { IosDeviceGateway } from "../iosDevice.js";
import { MacNativeGateway } from "../mac/macNative.js";
import { MacShellGateway } from "../mac/macShell.js";
import { PhoneGateway } from "../phone/phone.js";
import { UserBrowserGateway } from "../userBrowser/userBrowser.js";
import { accounts, gatewayPort, runtimeOf } from "./shared.js";

/** An account's own devices: the Mac it linked with its phone, Chrome and terminal, its iPhone, and the environments over them. */
export function wireDevices(ctx: AppContext) {
  const { usernameOf, userIdOf } = accounts(ctx);
  // Phones: each account's on the Mac it linked (the Mac app dials in).
  const deviceLinks = new DeviceLinks(ctx.db, ctx.cfg, ctx.log);
  ctx.deviceLinks = deviceLinks;
  const phone = new PhoneGateway({ cfg: ctx.cfg, log: ctx.log, links: deviceLinks, userIdOf });
  ctx.phone = phone;
  // The same Mac offers the AI's Chrome on it, next to the sandbox browser.
  const userBrowser = new UserBrowserGateway({
    cfg: ctx.cfg,
    log: ctx.log,
    links: deviceLinks,
    userIdOf,
    vaultFor: async (id) => (await runtimeOf(ctx, id)).vault!,
  });
  ctx.userBrowser = userBrowser;
  // And its terminal, once the person at that Mac turns it on in the app.
  const macShell = new MacShellGateway({ cfg: ctx.cfg, log: ctx.log, links: deviceLinks, userIdOf });
  ctx.macShell = macShell;
  // The executor reaches all three as one MCP server, pa_mac_native.
  const macNative = new MacNativeGateway({
    cfg: ctx.cfg,
    log: ctx.log,
    port: gatewayPort(ctx),
    links: deviceLinks,
    usernameOf,
    userIdOf,
    phone,
    browser: userBrowser,
    shell: macShell,
  });
  // The iPhone app links itself to the account signed in on it: its photos, reminders and calendar, as pa_ios.
  const ios = new IosDeviceGateway({
    cfg: ctx.cfg,
    log: ctx.log,
    port: gatewayPort(ctx),
    links: deviceLinks,
    usernameOf,
    userIdOf,
    workspace: ctx.cfg.sandbox.containerWorkspaceDir,
    filesFor: async (id) => sandboxImageFiles(await runtimeOf(ctx, id)),
  });
  ctx.ios = ios;
  // Every execution environment (docs/EXEC-ENVS.md): the account's devices by what each can do, behind one server, pa_env.
  // With PA_EXEC_ENVS on it stands in for pa_mac_native and pa_ios, whose devices it also reads (envs/legacy.ts).
  // The person left their phone's app while the agent was using it: a notification brings them back, and the call that waited goes on.
  const envAway = async (id: string, name: string) => {
    const m = t((await runtimeOf(ctx, id)).tasks.locale()).http.push;
    await ctx.push?.notify(id, { title: m.envAway, body: m.envAwayBody(name), tag: "env-away" }, { force: true });
  };
  const envRegistry = new EnvRegistry({
    links: deviceLinks,
    log: ctx.log,
    phone,
    browser: userBrowser,
    shell: macShell,
    onAway: (id, env) =>
      void envAway(id, env.name).catch((err) => ctx.log.warn("away notice not sent", { error: String(err) })),
  });
  ctx.envs = envRegistry;
  const envs = new EnvGateway({
    cfg: ctx.cfg,
    log: ctx.log,
    port: gatewayPort(ctx),
    links: deviceLinks,
    registry: envRegistry,
    usernameOf,
    userIdOf,
    workspace: ctx.cfg.sandbox.containerWorkspaceDir,
    filesFor: async (id) => envFiles(await runtimeOf(ctx, id)),
  });
  if (ctx.cfg.execEnvs) {
    envs.provision(ctx.cfg);
    ctx.tasks.setEnvs((id) => envRegistry.snapshot(id));
  } else {
    macNative.provision(ctx.cfg);
    ios.provision(ctx.cfg);
  }
  // A first link gives the account's runtime the Mac (or iPhone) tools; removing the last one takes them away.
  // (pa_env is always there, so with the environments on nothing changes.)
  deviceLinks.onAccountChange = (id) =>
    void (id === ctx.cfg.runtimeUserId ? Promise.resolve(ctx) : ctx.runtimeForUser!(id)).then(
      (rt) => {
        if (rt.cfg.execEnvs) return;
        macNative.refresh(rt.cfg);
        ios.refresh(rt.cfg);
        // Its sandbox Codex allows only the tool servers its policy listed when it started: list them anew, then restart it once idle.
        void rt.container
          .enforceCodexIsolation()
          .catch((err) =>
            ctx.log.warn("sandbox tool policy not rewritten", {
              error: err instanceof Error ? err.message : String(err),
            }),
          )
          .finally(() => rt.agent.reloadTools());
      },
      (err) => ctx.log.warn("Mac tools not refreshed", { error: err instanceof Error ? err.message : String(err) }),
    );
  return { deviceLinks, phone, userBrowser, macNative, ios, envs };
}
