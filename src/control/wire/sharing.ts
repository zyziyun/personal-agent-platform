import { ClaudeCodeHarness } from "../claudeCode.js";
import type { AppContext } from "../context.js";
import { DecisionGateway } from "../decision.js";
import { pageAccount } from "../auth/suspension.js";
import { pageIdentity } from "../profile.js";
import { ShareStore } from "../share/share.js";
import { SharepageAi } from "../share/sharepageAi.js";
import { SharepageData } from "../share/sharepages.js";
import { SharedKbs } from "../taskKb/shared.js";
import { SharedKbMaintainer } from "../taskKb/sharedMaintainer.js";
import { WidgetStore } from "../widgets/widgets.js";
import { accounts, gatewayPort } from "./shared.js";

/** Sharepages, widgets, shared knowledge bases and decisions: what an account shares with others. */
export function wireSharing(ctx: AppContext) {
  const { usernameOf } = accounts(ctx);
  // Answers counted in an account's own usage: a page's signed-in visitor, a shared library's contributor.
  const ai = new SharepageAi({
    cfg: ctx.cfg,
    log: ctx.log,
    db: ctx.db,
    hostTokens: ctx.hostTokens,
    claude: new ClaudeCodeHarness(ctx.cfg, ctx.log),
    usageDb: async (id) => (id === ctx.cfg.runtimeUserId ? ctx.db : (await ctx.runtimeForUser!(id)).db),
  });
  const share = (ctx.share = new ShareStore({
    cfg: ctx.cfg,
    port: gatewayPort(ctx),
    usernameOf,
    userIdOf: (name) => pageAccount(ctx.db, name),
    // Grants from before public ids move to them, named as each account is to pages now (profile.ts).
    data: new SharepageData(ctx.cfg.dataDir, (id) => pageIdentity(ctx.db, id)),
    // A page's AI answers come from the signed-in visitor's own account, counted in its usage.
    ai,
  }));
  // Shared knowledge bases (docs/SHARED-KB.md): one registry for every runtime, and their maintainer.
  const kbs = (ctx.sharedKb = new SharedKbs({ db: ctx.db, dataDir: ctx.cfg.dataDir, log: ctx.log }));
  const sharedMaintainer = new SharedKbMaintainer({
    kbs,
    log: ctx.log,
    ask: (id, system, prompt) => ai.maintain(id, system, prompt),
    overQuota: (id) => ai.overQuota(id),
  });
  kbs.onPacket = (library, urgent) => sharedMaintainer.nudge(library, urgent);
  ctx.tasks.setSharedLibraries((id) => kbs.librariesOf(id).map((l) => ({ db: kbs.db(l.id), id: l.id, name: l.name })));
  sharedMaintainer.start(ctx.db);
  ctx.tasks.setSharepages((id) => ctx.share!.list(id));
  share.widgets = new WidgetStore(ctx.cfg);
  share.analytics = ctx.analytics;
  ctx.tasks.setWidgets((id) => ctx.share!.widgets!.list(id));
  // The owner sandbox receives its token when refreshSandboxContent seeds it below.
  share.provision(ctx.cfg);
  const decision = new DecisionGateway({
    db: ctx.db,
    jev: ctx.jev!,
    log: ctx.log,
    port: gatewayPort(ctx),
  });
  decision.provision(ctx.cfg);
  // Sharepages' signed-in visitors (and the console's widgets) ask the same decisions, recorded against their own account.
  share.decision = decision;
  return { share, decision, sharedMaintainer };
}
