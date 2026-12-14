import { toolName } from "../analytics.js";
import { sandboxClipFiles } from "../camera/index.js";
import type { AppContext } from "../context.js";
import { HaGateway } from "../ha/ha.js";
import { HaDashboard } from "../ha/haDashboard.js";
import { HaHistory } from "../ha/haHistory.js";
import { t } from "../i18n/index.js";
import { KbGateway } from "../kb.js";
import { OpsGateway } from "../opsTool.js";
import { PrinterGateway, sandboxPrintFiles } from "../printer/gateway.js";
import { accounts, gatewayPort, runtimeOf } from "./shared.js";

/** The owner's own services offered to the accounts it lists: knowledge base, Home Assistant, printer, statistics. */
export function wireHome(ctx: AppContext) {
  const { usernameOf, userIdOf } = accounts(ctx);
  const clipFiles = async (name: string) => {
    const id = userIdOf(name);
    if (!id) throw new Error(`no account ${name}`);
    return sandboxClipFiles(await runtimeOf(ctx, id));
  };
  const kb = new KbGateway({
    cfg: ctx.cfg,
    log: ctx.log,
    port: gatewayPort(ctx),
    usernameOf,
    files: clipFiles,
    // Once per tool and account every 10 minutes: an executor searches the knowledge base many times in one task.
    onToolCall: (name, tool) => {
      const id = userIdOf(name);
      if (id)
        ctx.analytics?.trackOnce(`kb:${id}:${toolName(tool)}`, 10 * 60_000, "kb_use", {
          userId: id,
          props: { via: "agent", tool: toolName(tool) },
        });
    },
  });
  kb.provision(ctx.cfg);
  const haDashboard = HaDashboard.from(ctx.cfg, ctx.log);
  const ha = new HaGateway({
    cfg: ctx.cfg,
    log: ctx.log,
    port: gatewayPort(ctx),
    usernameOf,
    cameras: ctx.cameras,
    history: HaHistory.from(ctx.cfg, ctx.log, haDashboard),
    dashboard: haDashboard,
    clipFiles,
  });
  ha.provision(ctx.cfg);
  const printer = new PrinterGateway({
    port: gatewayPort(ctx),
    log: ctx.log,
    db: ctx.db,
    printerUri: ctx.cfg.printing.printerUri,
    accounts: ctx.cfg.printing.accounts,
    workspace: ctx.cfg.sandbox.containerWorkspaceDir,
    usernameOf,
    filesFor: async (id) => sandboxPrintFiles(await runtimeOf(ctx, id)),
    // Low ink goes to the account's devices in its own language, even with the console on screen.
    alerts: {
      devices: (id) => ctx.push?.count(id) ?? 0,
      send: async (id, low, threshold) => {
        const m = t((await runtimeOf(ctx, id)).tasks.locale()).http.push;
        return (
          (await ctx.push?.notify(
            id,
            {
              title: m.inkLow,
              body: m.inkLowBody(
                low.map((ink) => m.inkLevel(ink.name, ink.level)),
                threshold,
              ),
              tag: "printer-ink",
            },
            { force: true },
          )) ?? 0
        );
      },
    },
  });
  printer.provision(ctx.cfg);
  printer.start();
  // The statistics page's figures, for the owner's executors only.
  const ops = ctx.analytics
    ? new OpsGateway({
        cfg: ctx.cfg,
        db: ctx.db,
        analytics: ctx.analytics,
        log: ctx.log,
        port: gatewayPort(ctx),
        website: ctx.cfg.siteStats,
      })
    : undefined;
  ops?.provision(ctx.cfg);
  return { kb, ha, printer, ops };
}
