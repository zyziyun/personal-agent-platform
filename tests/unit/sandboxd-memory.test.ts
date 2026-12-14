import { afterEach, expect, it } from "vitest";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "../../src/common/logger.js";
import { NODE_TOKEN_HEADER, PROTOCOL_HEADER, type NodeInfo } from "../../src/common/protocol.js";
import { SANDBOX_PROTOCOL } from "../../src/common/version.js";
import { memoryBytes } from "../../src/sandbox/config.js";
import type { SandboxDriver } from "../../src/sandbox/driver.js";
import { createSandboxd } from "../../src/sandbox/server.js";

const TOKEN = "t".repeat(48);
const GB = 1024 ** 3;
let server: http.Server | undefined;
afterEach(() => server?.close());

/** A node with 16 GB and two running sandboxes out of three. */
const driver = {
  info: async () => ({
    docker: true,
    memTotal: 16 * GB,
    cpus: 4,
    sandboxes: [
      { name: "a", running: true },
      { name: "b", running: false },
      { name: "c", running: true },
    ],
  }),
} as unknown as SandboxDriver;

async function memAvailable(sandboxMemory?: number): Promise<number | null> {
  server = createSandboxd({
    driver,
    log: new Logger("error", undefined, false),
    token: TOKEN,
    version: "9.9.9",
    sandboxMemory,
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/node`, {
    headers: { [NODE_TOKEN_HEADER]: TOKEN, [PROTOCOL_HEADER]: `${SANDBOX_PROTOCOL}-${SANDBOX_PROTOCOL}` },
  });
  return ((await res.json()) as NodeInfo).memAvailable;
}

it("parses PA_SANDBOXD_MEMORY values into bytes", () => {
  expect(memoryBytes("2g")).toBe(2 * GB);
  expect(memoryBytes("4096m")).toBe(4 * GB);
  expect(() => memoryBytes("2 GB")).toThrow();
});

it("reserves 2 GB per running sandbox by default", async () => {
  expect(await memAvailable()).toBe(12 * GB);
});

it("reserves the configured memory cap per running sandbox", async () => {
  expect(await memAvailable(memoryBytes("4g"))).toBe(8 * GB);
});
