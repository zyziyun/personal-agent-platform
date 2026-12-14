/**
 * The `initialize` reply of the MCP servers the control plane answers itself (schedule,
 * task KB, ops, image, TTS, decision, printer, env, iOS, Mac). Each of them speaks only
 * tools over a JSON-RPC dispatcher of its own; the version negotiation is here, once.
 *
 * Negotiation follows the 2025-11-25 lifecycle: answer with the version the client asked
 * for if it is supported, otherwise with the latest supported one, and the client decides
 * whether it can go on. Moving to the 2026-07-28 revision (`server/discover`, `resultType`)
 * would start here too; it is not done.
 */

/** Oldest first; the last one is what an unsupported or missing request gets. */
export const SUPPORTED_MCP_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"] as const;

export const LATEST_MCP_VERSION = SUPPORTED_MCP_VERSIONS[SUPPORTED_MCP_VERSIONS.length - 1];

/** The version to answer `initialize` with, for whatever `params.protocolVersion` the client sent. */
export function negotiateMcpVersion(requested: unknown): string {
  return typeof requested === "string" && (SUPPORTED_MCP_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : LATEST_MCP_VERSION;
}

/** A tools-only server's `initialize` result. */
export function mcpInitializeResult(
  params: { protocolVersion?: unknown } | undefined,
  server: { name: string; instructions?: string },
): Record<string, unknown> {
  return {
    protocolVersion: negotiateMcpVersion(params?.protocolVersion),
    capabilities: { tools: {} },
    serverInfo: { name: server.name, version: "1" },
    ...(server.instructions === undefined ? {} : { instructions: server.instructions }),
  };
}
