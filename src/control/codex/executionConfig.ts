import { tabThreadConfig, type BrowserTask } from "../browser/tabs.js";
import { decisionThreadServers } from "../decision.js";
import { kbThreadServers } from "../kb.js";
import { haThreadServers } from "../ha/ha.js";
import { macNativeThreadServers } from "../mac/macNative.js";
import { iosThreadServers } from "../iosDevice.js";
import { envThreadServers } from "../envs/gateway.js";
import { scheduleThreadServers } from "../scheduleTool.js";
import { taskKbThreadServers } from "../taskKb/gateway.js";
import { imageThreadServers } from "../imageTool.js";
import { printerThreadServers } from "../printer/gateway.js";
import { ttsThreadServers } from "../ttsTool.js";
import { opsThreadServers } from "../opsTool.js";
import type { Config } from "../config.js";

/** An execution thread (one with a task identity) gets its tab tools, the decision and schedule tools and the knowledge base. */
export function executionThreadConfig(
  cfg: Config,
  task: BrowserTask | undefined,
): { config?: Record<string, unknown> } {
  if (!task) return {};
  const tabs = tabThreadConfig(task) as { mcp_servers: Record<string, unknown> };
  return {
    config: {
      ...tabs,
      mcp_servers: {
        ...tabs.mcp_servers,
        ...decisionThreadServers(cfg),
        ...scheduleThreadServers(cfg),
        ...taskKbThreadServers(cfg),
        ...imageThreadServers(cfg),
        ...ttsThreadServers(cfg),
        ...kbThreadServers(cfg),
        ...haThreadServers(cfg),
        ...printerThreadServers(cfg),
        ...opsThreadServers(cfg),
        ...macNativeThreadServers(cfg, task),
        ...iosThreadServers(cfg),
        ...envThreadServers(cfg, task),
      },
    },
  };
}
