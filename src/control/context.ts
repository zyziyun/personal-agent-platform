import type { ShareStore } from "./share/share.js";
import type { Jev } from "./jev.js";
import type { TabRecord, TabServerLike } from "./browser/tabs.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { Logger } from "../common/logger.js";
import type { SessionStore } from "./auth/sessions.js";
import type { TicketStore } from "./auth/tickets.js";
import type { LoginRateLimiter } from "./auth/ratelimit.js";
import type { SandboxContainer } from "./sandbox/container.js";
import type { HostTokenSource } from "./codex/hostTokens.js";
import type { AgentManager, CodexSessionLike } from "./codex/manager.js";
import type { PaClient } from "./pa/client.js";
import type { DocumentService } from "./documents/service.js";
import type { BrowserService } from "./browser/service.js";
import type { BrowserRuntimeLike } from "./browser/lifecycle.js";

import type { TaskService } from "./tasks/taskService/index.js";
import type { SandboxIdle } from "./sandbox/idle.js";
import type { OnDemandPrograms } from "./sandbox/programs.js";
import type { PushService } from "./push.js";
import type { PhoneGateway } from "./phone/phone.js";
import type { UserBrowserGateway } from "./userBrowser/userBrowser.js";
import type { MacShellGateway } from "./mac/macShell.js";
import type { HaCameras } from "./camera/index.js";
import type { DeviceLinks } from "./deviceLink.js";
import type { EnvRegistry } from "./envs/registry.js";
import type { IosDeviceGateway } from "./iosDevice.js";
import type { Vault } from "./vault.js";
import type { Analytics } from "./analytics.js";
import type { TaskKbMaintainer } from "./taskKb/maintainer.js";
import type { SharedKbs } from "./taskKb/shared.js";
import type { SignupCodes } from "./auth/signupCode.js";
import type { AccountCodes } from "./auth/accountCode.js";

export interface AppContext {
  runtimeForUser?: (userId: string) => Promise<AppContext>;
  /** Sharepages (public share pages) and their data: one store, shared by every runtime. */
  share?: ShareStore;
  /** The code emailed before a password registration; absent without a Resend key (registration then asks for none). */
  signupCodes?: SignupCodes;
  /** Codes for binding an email and changing the password; absent like `signupCodes` without a Resend key. */
  accountCodes?: AccountCodes;
  /** Jev structured decisions (host-side key; absent without one). */
  jev?: Jev;
  tasks: TaskService;
  /** Product analytics in the central database, shared by every runtime; absent in runtimes built by hand in tests. */
  analytics?: Analytics;
  /** Phone notifications (Web Push), shared by every account; absent in tests. */
  push?: PushService;
  /** Phones (bin/phone-bridge.mjs on a Mac an account linked); shared by every runtime. */
  phone?: PhoneGateway;
  /** The AI's Chrome on that Mac (bin/user-browser.mjs): its tasks' pages and takeover; shared by every runtime. */
  userBrowser?: UserBrowserGateway;
  /** The terminal on that Mac (bin/mac-shell.mjs): whether it is on; shared by every runtime. */
  macShell?: MacShellGateway;
  /** Home Assistant cameras for camera cards; absent without Home Assistant (the API also checks the account's grant). */
  cameras?: HaCameras;
  /** The Macs accounts linked to offer their phones; shared by every runtime. */
  deviceLinks?: DeviceLinks;
  /** The account's iPhone abilities, reached over its device links (iosDevice.ts). */
  ios?: IosDeviceGateway;
  /** Every execution environment of each account (docs/EXEC-ENVS.md); shared by every runtime. */
  envs?: EnvRegistry;
  /** The account's password vault; absent in runtimes built by hand in tests. */
  vault?: Vault;
  /** True while the vault is signing in for a tab's request (startVaultAutofill): not the person's to answer yet. */
  vaultSigningIn?: (tab: TabRecord) => boolean;
  /** Whole-container idle stop/start; absent when the runtime keeps its container up. */
  idle?: SandboxIdle;
  /** The account's knowledge maintainer (docs/TASK-KB.md). */
  taskKb?: TaskKbMaintainer;
  /** Shared knowledge bases (docs/SHARED-KB.md); one for every runtime, owned by the owner runtime. */
  sharedKb?: SharedKbs;
  /** Editor and notebook servers started on use; absent in runtimes built by hand in tests. */
  programs?: OnDemandPrograms;
  cfg: Config;
  db: Db;
  log: Logger;
  sessions: SessionStore;
  tickets: TicketStore;
  limiter: LoginRateLimiter;
  container: SandboxContainer;
  hostTokens: HostTokenSource;
  codex: CodexSessionLike;
  agent: AgentManager;
  pa: PaClient;
  /** Sandbox document preview/conversion (readiness, bounded render, cache). */
  documents: DocumentService;
  /**
   * Sandbox browser lifecycle: decides when Chromium is released and rebuilds it
   * from a snapshot. Only the browser is ever released - never the container.
   */
  browser: BrowserService;
  /**
   * Container-side helper adapter behind `browser` (provisioning + CLI calls).
   * This is the runtime the service actually uses, so a test override is visible
   * here too instead of only inside `browser`.
   */
  browserRuntime: BrowserRuntimeLike;
  /** Tab-scoped browser tools (null in tests without a real sandbox). */
  tabs: TabServerLike | null;
  startedAt: number;
  /** Last sandbox setup error, surfaced truthfully in status (never a secret). */
  sandboxSetupError: string | null;
  /** Last observed reachability of the sandbox's own web surfaces. */
  sandboxSurfaces: Record<string, boolean> | null;
}
