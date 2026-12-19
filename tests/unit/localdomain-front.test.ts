import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { createFront } from "../../deploy/localdomain/front.mjs";

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasOpenssl())("deploy/localdomain front", () => {
  let dir = "";
  let backend: net.Server;
  let front: tls.Server;
  let frontPort = 0;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-front-"));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=test",
        "-addext",
        "subjectAltName=DNS:a.test,DNS:b.test",
        "-keyout",
        path.join(dir, "key.pem"),
        "-out",
        path.join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    backend = net.createServer((s) => s.end("backend\n"));
    await new Promise<void>((r) => backend.listen(0, "127.0.0.1", r));
    const backendPort = (backend.address() as net.AddressInfo).port;
    front = createFront(
      { "a.test": backendPort },
      { key: fs.readFileSync(path.join(dir, "key.pem")), cert: fs.readFileSync(path.join(dir, "cert.pem")) },
    );
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
    frontPort = (front.address() as net.AddressInfo).port;
  });

  afterAll(() => {
    front?.close();
    backend?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const dial = (servername: string) =>
    new Promise<string>((resolve) => {
      let got = "";
      const c = tls.connect({ host: "127.0.0.1", port: frontPort, servername, rejectUnauthorized: false });
      c.on("data", (d) => (got += d));
      c.on("close", () => resolve(got));
      c.on("error", () => resolve(got));
    });

  it("pipes a known SNI name to its backend", async () => {
    expect(await dial("a.test")).toBe("backend\n");
  });

  it("drops a name it has no route for", async () => {
    expect(await dial("b.test")).toBe("");
  });
});
