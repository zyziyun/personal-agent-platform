import path from "node:path";

export interface SandboxdConfig {
  port: number;
  bind: string;
  /** Private file holding `PA_SANDBOX_NODE_TOKEN` (the environment variable wins). */
  tokenFile: string;
  /** Images a sandbox may run; anything else is refused. */
  images: string[];
  /**
   * How this process reaches the ports sandboxes publish on the node's loopback:
   * `127.0.0.1` on the host itself, `host.docker.internal` from a container on
   * Docker Desktop.
   */
  containerHost: string;
  /** Give new sandboxes `host.docker.internal` (Linux Docker lacks it; Docker Desktop has it). */
  addHostGateway: boolean;
  /** Memory cap (`docker run --memory`) for sandboxes created on this node, e.g. `2g`, `4g`. */
  memory: string;
  logDir: string | null;
  /**
   * Forward sandboxes' gateway traffic (models, share, decisions, knowledge base)
   * to a control plane on another machine. Off when the control plane runs on
   * this machine and publishes the gateway port itself.
   */
  gateway: { backend: string; bind: string; port: number } | null;
}

function env(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

/** The memory cap a sandbox gets when PA_SANDBOXD_MEMORY is not set. */
export const DEFAULT_SANDBOX_MEMORY = "2g";

/** `2g` or `4096m` (docker's `--memory` syntax, as PA_SANDBOXD_MEMORY accepts it) in bytes. */
export function memoryBytes(memory: string): number {
  const match = /^([1-9][0-9]*)([mg])$/i.exec(memory);
  if (!match) throw new Error(`memory must look like 2g or 4096m, got ${memory}`);
  return Number(match[1]) * 1024 ** (match[2]!.toLowerCase() === "g" ? 3 : 2);
}

export function loadSandboxdConfig(): SandboxdConfig {
  const backend = env("PA_SANDBOXD_GATEWAY_BACKEND");
  const dataDir = env("PA_SANDBOXD_DATA_DIR");
  const memory = env("PA_SANDBOXD_MEMORY", DEFAULT_SANDBOX_MEMORY);
  if (!/^[1-9][0-9]*[mg]$/i.test(memory))
    throw new Error(`PA_SANDBOXD_MEMORY must look like 2g or 4096m, got ${memory}`);
  return {
    port: Number.parseInt(env("PA_SANDBOXD_PORT", "4994"), 10),
    bind: env("PA_SANDBOXD_BIND", "127.0.0.1"),
    tokenFile: env("PA_SANDBOXD_TOKEN_FILE", dataDir ? path.join(dataDir, "node-token.env") : ""),
    images: env("PA_SANDBOXD_IMAGES", env("PA_SANDBOX_IMAGE", "ghcr.io/agent-infra/sandbox:1.11.0"))
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    containerHost: env("PA_SANDBOXD_CONTAINER_HOST", "127.0.0.1"),
    addHostGateway: env("PA_SANDBOXD_ADD_HOST_GATEWAY", "0") === "1",
    memory,
    logDir: dataDir ? path.join(dataDir, "logs") : null,
    gateway: backend
      ? {
          backend,
          bind: env("PA_SANDBOXD_GATEWAY_BIND", "127.0.0.1"),
          port: Number.parseInt(env("PA_SANDBOXD_GATEWAY_PORT", "4996"), 10),
        }
      : null,
  };
}

export const NODE_TOKEN_KEY = "PA_SANDBOX_NODE_TOKEN";
