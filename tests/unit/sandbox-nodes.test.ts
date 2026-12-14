import { afterEach, expect, it, vi } from "vitest";
import { openDb, type Db } from "../../src/control/db.js";
import type { Config } from "../../src/control/config.js";
import { SandboxNodes } from "../../src/control/sandbox/nodes.js";
import type { NodeInfo } from "../../src/common/protocol.js";

let db: Db | undefined;
afterEach(() => db?.close());

function twoNodes(): SandboxNodes {
  const cfg = {
    sandboxNodes: {
      nodes: [
        { name: "a", url: "http://a.invalid" },
        { name: "b", url: "http://b.invalid" },
      ],
      tokensFile: "",
    },
  } as unknown as Config;
  return new SandboxNodes(cfg);
}

it("returns the stored node to every concurrent first call for an account", async () => {
  db = openDb(":memory:");
  const nodes = twoNodes();
  // The first scoring round sees `a` as roomiest, the second sees `b`, so the two
  // racing calls pick different nodes before either has written its choice.
  let round = 0;
  for (const node of nodes.nodes) {
    vi.spyOn(node, "check").mockResolvedValue({ ok: true, version: "1", protocol: 1, error: null });
    vi.spyOn(node, "info").mockImplementation(async () => {
      const call = round++;
      const roomy = (call < 2) === (node.name === "a");
      await new Promise((r) => setTimeout(r, call < 2 ? 5 : 1));
      return { memAvailable: roomy ? 8 : 1 } as NodeInfo;
    });
  }
  const [first, second] = await Promise.all([nodes.assign(db, "u1", false), nodes.assign(db, "u1", false)]);
  const stored = db.prepare("SELECT value FROM meta WHERE key=?").get("sandbox_node:u1") as { value: string };
  expect(first.name).toBe(stored.value);
  expect(second.name).toBe(stored.value);
});

it("keeps an account on the node already recorded for it", async () => {
  db = openDb(":memory:");
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run("sandbox_node:u2", "b");
  const node = await twoNodes().assign(db, "u2", false);
  expect(node.name).toBe("b");
});
