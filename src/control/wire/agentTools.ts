import { BrowserGateway } from "../browser/gateway.js";
import type { AppContext } from "../context.js";
import { ImageGateway, sandboxImageFiles } from "../imageTool.js";
import { ScheduleGateway } from "../scheduleTool.js";
import { TaskKbGateway } from "../taskKb/gateway.js";
import { TtsGateway, sandboxSpeechFiles } from "../ttsTool.js";
import { gatewayPort, runtimeOf } from "./shared.js";

/** Tools every account's executor gets in its own runtime: schedules, its knowledge base, pictures, speech, the sandbox browser. */
export function wireAgentTools(ctx: AppContext) {
  // Each account's schedules live in its own runtime: the owner's here, a member's in its runtime.
  const schedule = new ScheduleGateway({
    port: gatewayPort(ctx),
    log: ctx.log,
    tasksFor: async (id) => (await runtimeOf(ctx, id)).tasks,
    analytics: ctx.analytics,
  });
  schedule.provision(ctx.cfg);
  // Likewise its personal knowledge base, read by every agent of the account and written only by its kernel, with the past tasks and agreements beside it.
  const taskKb = new TaskKbGateway({
    port: gatewayPort(ctx),
    log: ctx.log,
    runtimeFor: (id) => runtimeOf(ctx, id),
  });
  taskKb.provision(ctx.cfg);
  // Pictures come from the control plane's own ChatGPT login, so only a deployment with one offers them.
  const image = ctx.cfg.hostCodex.enabled
    ? new ImageGateway({
        port: gatewayPort(ctx),
        log: ctx.log,
        hostTokens: ctx.hostTokens,
        chatgptUrl: ctx.cfg.hostCodex.chatgptUrl,
        openaiApiKey: ctx.cfg.openaiApiKey,
        workspace: ctx.cfg.sandbox.containerWorkspaceDir,
        filesFor: async (id) => sandboxImageFiles(await runtimeOf(ctx, id)),
        analytics: ctx.analytics,
      })
    : undefined;
  image?.provision(ctx.cfg);
  // Speech for every account, from the one speech server the deployment names.
  const tts = ctx.cfg.speech.url
    ? new TtsGateway({
        port: gatewayPort(ctx),
        log: ctx.log,
        speechUrl: ctx.cfg.speech.url,
        workspace: ctx.cfg.sandbox.containerWorkspaceDir,
        filesFor: async (id) => sandboxSpeechFiles(await runtimeOf(ctx, id)),
      })
    : undefined;
  tts?.provision(ctx.cfg);
  const browser = new BrowserGateway({
    port: gatewayPort(ctx),
    log: ctx.log,
    readyFor: async (id) => {
      const runtime = await runtimeOf(ctx, id);
      await runtime.agent.ensureSandbox();
      await runtime.browser.withCall("call", () => undefined);
    },
  });
  browser.provision(ctx.cfg);
  return { schedule, taskKb, image, tts, browser };
}
