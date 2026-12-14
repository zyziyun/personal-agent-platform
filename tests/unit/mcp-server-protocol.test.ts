import { expect, it } from "vitest";
import {
  LATEST_MCP_VERSION,
  SUPPORTED_MCP_VERSIONS,
  mcpInitializeResult,
  negotiateMcpVersion,
} from "../../src/control/mcpServerProtocol.js";

it("answers initialize with the version the client asked for when it is supported", () => {
  for (const v of SUPPORTED_MCP_VERSIONS) expect(negotiateMcpVersion(v)).toBe(v);
  expect(mcpInitializeResult({ protocolVersion: "2025-06-18" }, { name: "pa_x", instructions: "use it" })).toEqual({
    protocolVersion: "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: "pa_x", version: "1" },
    instructions: "use it",
  });
});

it("answers an unsupported or missing version with the latest supported one", () => {
  expect(LATEST_MCP_VERSION).toBe("2025-11-25");
  expect(negotiateMcpVersion("2026-07-28")).toBe("2025-11-25");
  expect(negotiateMcpVersion("not-a-version")).toBe("2025-11-25");
  expect(negotiateMcpVersion(undefined)).toBe("2025-11-25");
  expect(negotiateMcpVersion(20251125)).toBe("2025-11-25");
  expect(mcpInitializeResult(undefined, { name: "pa_x" })).toEqual({
    protocolVersion: "2025-11-25",
    capabilities: { tools: {} },
    serverInfo: { name: "pa_x", version: "1" },
  });
});
