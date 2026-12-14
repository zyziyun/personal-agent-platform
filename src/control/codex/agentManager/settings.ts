import { isMember, MEMBER_EFFORT, MEMBER_EFFORTS, MEMBER_MODEL, SCHEDULE_MODEL } from "../../auth/policy.js";
import { AUTO_EFFORT_LEVELS, type AutoEffort } from "../../tasks/effort.js";
import { CHATGPT_PROVIDER_ID } from "../../bridgeModel.js";
import { t } from "../../i18n/index.js";
import {
  effectiveAgentSettings,
  readAgentSettings,
  validateAgentSettings,
  writeAgentSettings,
  type AgentSettings,
  type SettingsValidation,
  type ValidatableModel,
} from "../../settings.js";
import type { CodexModel } from "../sandboxCodex.js";
import type { SubmitTurnInput } from "./shared.js";
import type { AgentStore } from "./store.js";

/** Which model and effort a turn runs on: the owner's unified settings, a member's assigned ones, and the model catalog. */
export class TurnSettings {
  /**
   * Last observed model catalog. Kept so a synchronous submit can validate and
   * resolve the unified owner settings without an extra round trip to Codex.
   * Refreshed by `listModels()` (the settings page loads it) and best-effort at
   * init; an empty cache simply skips effort re-validation.
   */
  #modelCatalog: CodexModel[] = [];
  constructor(private readonly store: AgentStore) {}

  /**
   * Owner-level unified settings (model + reasoning effort) applied to every
   * later message regardless of which conversation or device sent it.
   */
  agentSettings(): AgentSettings {
    return readAgentSettings(this.store.db);
  }

  /**
   * Persist the unified settings after validating them against the model catalog
   * the caller supplied (the settings page reads `/api/models` first). Storing an
   * unvalidated value is refused so a later turn can never fail on it.
   */
  saveAgentSettings(input: { model?: unknown; effort?: unknown }, models: ValidatableModel[]): SettingsValidation {
    const result = validateAgentSettings(input, models);
    if (!result.ok) return result;
    writeAgentSettings(this.store.db, result.settings);
    return result;
  }

  /**
   * Resolve the model and effort a freshly submitted turn should freeze.
   *
   * The unified owner settings are authoritative for every later message: when
   * they are unset the configured default model applies, never the conversation's
   * own stale model. A per-turn override is only honoured for internal callers
   * (the HTTP route never forwards client model/effort), so the config page is the
   * single source of truth the UI exposes.
   */
  memberSettings(): { model: string; effort: string } {
    const model = this.store.cfg.memberModel ?? MEMBER_MODEL;
    if (!this.memberRuns(model)) throw new Error(t().agent.turn.serviceUnavailable);
    return { model, effort: this.store.cfg.memberEffort ?? MEMBER_EFFORT };
  }

  /**
   * Fail closed: an unavailable member model never falls back to the ChatGPT account,
   * and a GPT member runs only while the control plane has its own ChatGPT login.
   */
  private memberRuns(model: string): boolean {
    return (
      !!this.store.claudeCode?.owns(model) ||
      ((this.store.bridge?.providerForModel(model) ?? "openai") !== "openai" && this.store.cfg.hostCodex.enabled)
    );
  }

  /** A member's turn: a scheduled run keeps Terra at the effort chosen for it; anything else runs as assigned. */
  memberTurnSettings(frozen: { model?: string | null; effort?: string | null } | undefined): {
    model: string;
    effort: string;
  } {
    if (frozen?.model === SCHEDULE_MODEL && this.memberRuns(SCHEDULE_MODEL)) {
      return {
        model: SCHEDULE_MODEL,
        effort: frozen.effort && MEMBER_EFFORTS.includes(frozen.effort) ? frozen.effort : MEMBER_EFFORT,
      };
    }
    return { ...this.memberSettings(), effort: this.memberEffort(frozen?.effort) };
  }

  /**
   * What a scheduled run of this account runs on: GPT-6.1 Terra at Auto (`auto`: the levels Jev
   * may pick and what runs when it cannot) whenever the account can run it, whatever effort the
   * account is otherwise on. A Claude member, or a catalog without Terra, runs as its other tasks.
   */
  scheduleSettings(
    ownerId: string,
    input: SubmitTurnInput,
  ): { model: string; effort: string | null; auto: AutoEffort | null } {
    if (isMember(this.store.db, ownerId)) {
      if (!this.memberRuns(SCHEDULE_MODEL)) return { ...this.memberSettings(), auto: null };
      return {
        model: SCHEDULE_MODEL,
        effort: MEMBER_EFFORT,
        auto: { levels: AUTO_EFFORT_LEVELS.filter((level) => MEMBER_EFFORTS.includes(level)), fallback: MEMBER_EFFORT },
      };
    }
    const catalog = this.#modelCatalog.find((m) => m.id === SCHEDULE_MODEL);
    if (!catalog) return { ...this.resolveSubmitSettings(input), auto: null };
    const levels = AUTO_EFFORT_LEVELS.filter((level) => catalog.supportedReasoningEfforts.includes(level));
    return { model: SCHEDULE_MODEL, effort: null, auto: levels.length >= 2 ? { levels, fallback: null } : null };
  }

  /**
   * An account whose effort is on Auto: the levels Jev may pick for a task on `model`, and the
   * effort that runs when it cannot decide. Null when the effort is a fixed level (an owner's chosen
   * one, a member's assigned one) or the model's levels are not known.
   * The owner's Auto is a stored effort of null and falls back to the model's own default; a member
   * with no assigned level (`member_effort:<id>` absent or `auto`) is on Auto and falls back to high.
   */
  autoEffort(ownerId: string, model: string | null): AutoEffort | null {
    if (isMember(this.store.db, ownerId)) {
      return this.store.cfg.memberEffort === undefined
        ? { levels: AUTO_EFFORT_LEVELS.filter((level) => MEMBER_EFFORTS.includes(level)), fallback: MEMBER_EFFORT }
        : null;
    }
    if (effectiveAgentSettings(this.agentSettings(), this.#modelCatalog, this.store.cfg.agent.defaultModel).effort)
      return null;
    const catalog = this.#modelCatalog.find((m) => m.id === (model ?? this.store.cfg.agent.defaultModel));
    const levels = AUTO_EFFORT_LEVELS.filter((level) => catalog?.supportedReasoningEfforts.includes(level));
    return levels.length >= 2 ? { levels, fallback: null } : null;
  }

  /** A member on Auto runs the effort Jev chose for the task (frozen on it), within the member levels. */
  private memberEffort(frozen: string | null | undefined): string {
    return this.store.cfg.memberEffort === undefined && frozen && MEMBER_EFFORTS.includes(frozen)
      ? frozen
      : (this.store.cfg.memberEffort ?? MEMBER_EFFORT);
  }

  resolveSubmitSettings(input: SubmitTurnInput): { model: string; effort: string | null } {
    const conversation = this.store.getConversation(input.conversationId);
    if (conversation && isMember(this.store.db, conversation.owner_id))
      return this.memberTurnSettings(input.frozenSettings);
    if (input.frozenSettings) return input.frozenSettings;
    const stored = effectiveAgentSettings(this.agentSettings(), this.#modelCatalog, this.store.cfg.agent.defaultModel);
    const model = input.model ?? stored.model ?? this.store.cfg.agent.defaultModel;
    let effort = input.effort ?? stored.effort ?? null;
    if (effort) {
      const catalog = this.#modelCatalog.find((m) => m.id === model);
      // Drop an effort the target model does not support rather than letting the
      // turn fail at Codex start time. An unavailable catalog keeps the stored
      // value, which was already validated when it was saved.
      if (catalog && !catalog.supportedReasoningEfforts.includes(effort)) effort = null;
    }
    return { model, effort };
  }

  /**
   * Models offered by the sandbox Codex, with this product's configured default
   * marked. The CLI has its own default (currently gpt-6-astra) which this agent
   * never runs implicitly, and the UI labels the default from `isDefault`.
   */
  async listModels() {
    const all = this.withBridgeModels(await this.store.codex.listModels());
    // Without a ChatGPT login only models with their own provider can run.
    const models =
      this.store.cfg.hostCodex.enabled || this.store.cfg.memberRuntime
        ? all
        : all.filter((m) => m.modelProvider && m.modelProvider !== CHATGPT_PROVIDER_ID);
    // Cache the catalog so a later synchronous submit can validate the unified
    // effort without another Codex round trip.
    this.#modelCatalog = models;
    const preferred = this.store.cfg.agent.defaultModel;
    if (!models.some((m) => m.id === preferred)) return models;
    return models.map((m) => ({ ...m, isDefault: m.id === preferred }));
  }

  /**
   * Append the optional bridge models to the Codex catalog.
   *
   * A custom provider's models never appear in `model/list` (the provider's own
   * catalog is not merged), so the control plane adds those entries itself.
   * With no bridge key the catalog is returned untouched, and an entry whose id
   * the CLI already reports is never shadowed by the synthetic one.
   */
  private withBridgeModels(models: CodexModel[]): CodexModel[] {
    const entries = [...(this.store.bridge?.modelEntries() ?? []), ...(this.store.claudeCode?.modelEntries() ?? [])];
    const known = new Set(models.map((m) => m.id));
    const added = entries.filter((entry) => !known.has(entry.id));
    if (added.length === 0) return models;
    return [...models, ...added];
  }

  /**
   * Best-effort catalog warm-up used at init. Failures are swallowed: a submit
   * falls back to the stored (already validated) effort when the catalog is not
   * yet known, so a cold sandbox never blocks or downgrades a later turn.
   */
  async refreshModelCatalog(): Promise<void> {
    try {
      await this.listModels();
    } catch (err) {
      this.store.log.debug("model catalog unavailable at init", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
