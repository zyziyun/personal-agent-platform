import { describe, expect, it } from "vitest";
import { SandboxIdle } from "../../src/control/sandbox/idle.js";
import { startRuntimeRecovery } from "../../src/control/index.js";
import { Logger } from "../../src/common/logger.js";
import type { AppContext } from "../../src/control/context.js";

const IDLE = 300_000;

function setup(parked = false, doze: { coldMs?: number; parkBelowFreeBytes?: number } = {}) {
  const clock = { now: 1_000_000 };
  const world = {
    running: !parked,
    activeTurns: 0,
    queuedTurns: 0,
    approvals: 0,
    activeTask: false,
    leases: { turns: 0, viewers: 0, calls: 0, holds: 0, pins: 0 },
    shell: [] as string[],
    cpu: 1 as number | null,
    sleepVerdict: "asleep",
    /** The node's free memory as the container's /proc/meminfo reports it. */
    freeKb: 16_000_000,
    restorePending: false,
    calls: [] as string[],
    /** What the browser lifecycle was told about the container. */
    container: [] as string[],
    onSleep: () => {},
  };
  const ctx = {
    cfg: { browser: { enabled: true }, sandbox: { autostart: true } },
    log: new Logger("error", undefined, false),
    agent: {
      status: async () => ({
        activeTurns: Array.from({ length: world.activeTurns }, () => ({})),
        queuedTurns: world.queuedTurns,
      }),
      listPendingRequests: () => Array.from({ length: world.approvals }, () => ({})),
    },
    db: { prepare: () => ({ get: () => (world.activeTask ? { 1: 1 } : undefined) }) },
    browser: {
      leases: () => world.leases,
      sleepNow: async () => {
        world.calls.push("sleep");
        world.onSleep();
        return { verdict: world.sleepVerdict };
      },
      status: () => ({
        state: world.sleepVerdict === "asleep" ? "asleep" : "awake",
        restorePending: world.restorePending,
      }),
      containerStopped: () => void world.container.push("stopped"),
      containerStarted: () => void world.container.push("started"),
    },
    pa: {
      get: async () => ({
        data: { sessions: Object.fromEntries(world.shell.map((status, i) => [`s${i}`, { status }])) },
      }),
    },
    container: {
      execInSandbox: async (argv: string[]) => {
        world.calls.push(argv.join(" "));
        return { code: 0, stdout: `MemTotal:       24605808 kB\nMemAvailable:   ${world.freeKb} kB\n`, stderr: "" };
      },
      inspect: async () => ({ exists: true, running: world.running }),
      isReady: async () => world.running,
      cpuPercent: async () => world.cpu,
      stop: async () => {
        world.calls.push("stop");
        world.running = false;
      },
    },
    sandboxSetupError: null,
    sandboxSurfaces: { terminal: true },
  } as unknown as AppContext;
  const idle = new SandboxIdle({
    ctx,
    idleMs: IDLE,
    ...doze,
    parked,
    now: () => clock.now,
    start: async () => {
      world.calls.push("start");
      world.running = true;
    },
  });
  ctx.idle = idle;
  return { clock, world, ctx, idle };
}

describe("whole-container idle stop", () => {
  it("tells the browser when the container is stopped and when it runs again", async () => {
    const parked = setup(true);
    // Found stopped at start: the browser's countdown must not run against it.
    expect(parked.world.container).toEqual(["stopped"]);
    await parked.idle.wake();
    expect(parked.world.container).toEqual(["stopped", "started"]);

    const { clock, world, idle } = setup();
    clock.now += IDLE;
    await idle.tick();
    expect(world.calls).toEqual(["sleep", "stop"]);
    expect(world.container).toEqual(["stopped"]);
    await idle.wake();
    expect(world.container).toEqual(["stopped", "started"]);
  });

  it("stops the container after five quiet minutes, browser snapshot first", async () => {
    const { clock, world, ctx, idle } = setup();
    await idle.tick();
    expect(world.calls).toEqual([]);
    clock.now += IDLE - 1;
    await idle.tick();
    expect(world.calls).toEqual([]);
    clock.now += 1;
    await idle.tick();
    expect(world.calls).toEqual(["sleep", "stop"]);
    expect(idle.state).toBe("parked");
    expect(ctx.sandboxSurfaces).toBeNull();
  });

  it("counts the console in the foreground as use, for its heartbeat TTL", async () => {
    const { clock, world, idle } = setup();
    clock.now += IDLE;
    idle.foreground();
    clock.now += 59_000;
    await idle.tick();
    expect(world.calls).toEqual([]);
    // The buffer runs from the last heartbeat that was still fresh.
    clock.now += IDLE;
    await idle.tick();
    expect(world.calls).toEqual(["sleep", "stop"]);
  });

  it.each([
    [
      "turns",
      (w: ReturnType<typeof setup>["world"]) => {
        w.activeTurns = 1;
      },
    ],
    [
      "queued turns",
      (w: ReturnType<typeof setup>["world"]) => {
        w.queuedTurns = 1;
      },
    ],
    [
      "approvals",
      (w: ReturnType<typeof setup>["world"]) => {
        w.approvals = 1;
      },
    ],
    [
      "planning tasks",
      (w: ReturnType<typeof setup>["world"]) => {
        w.activeTask = true;
      },
    ],
    [
      "browser leases",
      (w: ReturnType<typeof setup>["world"]) => {
        w.leases = { ...w.leases, viewers: 1 };
      },
    ],
  ])("keeps the container while there are %s", async (_name, busy) => {
    const { clock, world, idle } = setup();
    busy(world);
    clock.now += IDLE * 2;
    await idle.tick();
    expect(world.calls).toEqual([]);
    expect(idle.state).toBe("running");
  });

  it("keeps the container for a proxied request in flight, and counts from its end", async () => {
    const { clock, world, idle } = setup();
    const release = idle.hold();
    clock.now += IDLE * 2;
    await idle.tick();
    expect(world.calls).toEqual([]);
    release();
    clock.now += IDLE - 1;
    await idle.tick();
    expect(world.calls).toEqual([]);
  });

  it.each([
    [
      "a running shell command",
      (w: ReturnType<typeof setup>["world"]) => {
        w.shell = ["completed", "running"];
      },
    ],
    [
      "a command still running past its output timeout",
      (w: ReturnType<typeof setup>["world"]) => {
        w.shell = ["no_change_timeout"];
      },
    ],
    [
      "CPU use outside the browser",
      (w: ReturnType<typeof setup>["world"]) => {
        w.cpu = 40;
      },
    ],
    [
      "an unknown CPU reading",
      (w: ReturnType<typeof setup>["world"]) => {
        w.cpu = null;
      },
    ],
  ])("checks inside the container before stopping: %s keeps it", async (_name, busy) => {
    const { clock, world, idle } = setup();
    busy(world);
    clock.now += IDLE;
    await idle.tick();
    expect(world.calls).toEqual([]);
    // Found busy: the buffer starts over.
    world.shell = [];
    world.cpu = 1;
    clock.now += IDLE - 1;
    await idle.tick();
    expect(world.calls).toEqual([]);
  });

  it("does not stop when the browser could not be snapshotted", async () => {
    const { clock, world, idle } = setup();
    world.sleepVerdict = "error";
    clock.now += IDLE;
    await idle.tick();
    expect(world.calls).toEqual(["sleep"]);
    expect(idle.state).toBe("running");
  });

  it("stops anyway when the browser holds back only for a snapshot still waiting to be restored", async () => {
    const { clock, world, idle } = setup();
    world.sleepVerdict = "blocked";
    world.restorePending = true;
    clock.now += IDLE;
    await idle.tick();
    expect(world.calls).toEqual(["sleep", "stop"]);
    expect(idle.state).toBe("parked");
  });

  it("cancels the stop when someone arrives during the snapshot", async () => {
    const { clock, world, idle } = setup();
    world.onSleep = () => {
      clock.now += 1;
      idle.foreground();
    };
    clock.now += IDLE;
    await idle.tick();
    expect(world.calls).toEqual(["sleep"]);
    expect(idle.state).toBe("running");
  });

  it("refuses a hidden tab's reconnect while stopped, and starts again for a page load", async () => {
    const { clock, world, idle } = setup();
    clock.now += IDLE;
    await idle.tick();
    expect(await idle.enter(false)).toBe(false);
    expect(world.calls).toEqual(["sleep", "stop"]);
    expect(await idle.enter(true)).toBe(true);
    expect(world.calls).toEqual(["sleep", "stop", "start"]);
    expect(idle.state).toBe("running");
    // Once running, every request is admitted.
    expect(await idle.enter(false)).toBe(true);
  });

  it("starts warming up when the console comes back to the foreground", async () => {
    const { clock, world, idle } = setup();
    clock.now += IDLE;
    await idle.tick();
    idle.foreground();
    await idle.wake();
    expect(world.calls).toEqual(["sleep", "stop", "start"]);
    // Woken use starts a fresh buffer rather than stopping again at once.
    clock.now += 61_000;
    await idle.tick();
    expect(world.calls).toEqual(["sleep", "stop", "start"]);
  });

  it("starts once for concurrent wakes", async () => {
    const { clock, world, idle } = setup();
    clock.now += IDLE;
    await idle.tick();
    await Promise.all([idle.wake(), idle.wake(), idle.enter(true)]);
    expect(world.calls.filter((c) => c === "start")).toHaveLength(1);
  });

  it("leaves a container found stopped at start alone until its first use", async () => {
    const { clock, world, ctx, idle } = setup(true);
    expect(idle.state).toBe("parked");
    // Neither the idle pass nor the recovery loop starts it, however long nobody comes.
    clock.now += IDLE;
    await idle.tick();
    const recovery = startRuntimeRecovery(ctx, 60_000);
    await recovery.tick();
    recovery.stop();
    expect(await idle.enter(false)).toBe(false);
    expect(world.calls).toEqual([]);
    expect(world.running).toBe(false);
    // The console coming to the foreground and a task arriving start it once.
    idle.foreground();
    await Promise.all([idle.wake(), idle.wake()]);
    expect(world.calls).toEqual(["start"]);
    expect(idle.state).toBe("running");
  });

  it("keeps the recovery loop from restarting a container stopped for idleness", async () => {
    const { clock, world, ctx, idle } = setup();
    clock.now += IDLE;
    await idle.tick();
    const recovery = startRuntimeRecovery(ctx, 60_000);
    await recovery.tick();
    recovery.stop();
    expect(world.running).toBe(false);
    expect(world.calls).toEqual(["sleep", "stop"]);
  });
});

describe("dozing before the stop", () => {
  const COLD = 30 * 60_000;

  it("releases the browser but keeps the container, and comes back without a start", async () => {
    const { clock, world, idle } = setup(false, { coldMs: COLD });
    clock.now += IDLE;
    await idle.tick();
    expect(world.calls).toEqual(["sleep"]);
    expect(idle.state).toBe("dozing");
    // The recovery loop keeps running on a dozing sandbox.
    expect(idle.managing).toBe(false);
    await idle.wake();
    expect(idle.state).toBe("running");
    expect(world.calls).toEqual(["sleep"]);
    expect(world.running).toBe(true);
  });

  it("stops the container once quiet for the cold period", async () => {
    const { clock, world, idle } = setup(false, { coldMs: COLD });
    clock.now += IDLE;
    await idle.tick();
    clock.now += COLD - IDLE - 1;
    await idle.tick();
    expect(world.running).toBe(true);
    clock.now += 1;
    await idle.tick();
    expect(world.calls.slice(-2)).toEqual(["sleep", "stop"]);
    expect(idle.state).toBe("parked");
  });

  it("stops a dozing sandbox early when the node runs short of memory", async () => {
    const { clock, world, idle } = setup(false, { coldMs: COLD, parkBelowFreeBytes: 4096 * 1024 * 1024 });
    clock.now += IDLE;
    await idle.tick();
    expect(world.running).toBe(true);
    world.freeKb = 3_000_000;
    clock.now += 60_000;
    await idle.tick();
    expect(world.calls).toContain("cat /proc/meminfo");
    expect(idle.state).toBe("parked");
  });

  it("is back to running as soon as anything uses it", async () => {
    const { clock, world, idle } = setup(false, { coldMs: COLD });
    clock.now += IDLE;
    await idle.tick();
    world.activeTurns = 1;
    await idle.tick();
    expect(idle.state).toBe("running");
    world.activeTurns = 0;
    // The clocks start over from the use: a new doze first, the stop a full cold period later.
    clock.now += IDLE;
    await idle.tick();
    expect(idle.state).toBe("dozing");
    expect(world.running).toBe(true);
    clock.now += COLD - IDLE;
    await idle.tick();
    expect(idle.state).toBe("parked");
  });
});

describe("waking for the container only", () => {
  it("lets a file or document request through once the container runs, before the session and browser", async () => {
    const { ctx } = setup(true);
    let finish!: () => void;
    const rest = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const steps: string[] = [];
    const idle = new SandboxIdle({
      ctx,
      idleMs: IDLE,
      parked: true,
      start: async (_ctx, containerUp) => {
        steps.push("container");
        containerUp();
        await rest;
        steps.push("session");
      },
    });
    await idle.wakeContainer();
    expect(steps).toEqual(["container"]);
    expect(idle.state).toBe("waking");
    // A full wake still waits for the rest of the start.
    const full = idle.wake();
    finish();
    await full;
    expect(steps).toEqual(["container", "session"]);
    expect(idle.state).toBe("running");
    // Running: immediate.
    await idle.wakeContainer();
  });

  it("reports a start that fails before the container is up", async () => {
    const { ctx } = setup(true);
    const idle = new SandboxIdle({
      ctx,
      idleMs: IDLE,
      parked: true,
      start: async () => {
        throw new Error("no node");
      },
    });
    await expect(idle.wakeContainer()).rejects.toThrow("no node");
  });
});
