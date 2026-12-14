import { describe, expect, it } from "vitest";
import { Submitter } from "../../src/control/tasks/taskService/submit.js";
import type { TaskStore } from "../../src/control/tasks/taskService/store.js";
import type { TaskViews } from "../../src/control/tasks/taskService/views.js";
import type { TaskRow } from "../../src/control/tasks/taskService/shared.js";

// One collaborator of the task service built on its own: no database, no AgentManager,
// no TaskService. The store is a stub that answers from a map and records every write.

const row = (over: Partial<TaskRow>): TaskRow => ({
  revision: 0,
  id: "task_1",
  client_message_id: "m1",
  conversation_id: "conv_1",
  execution_conversation_id: null,
  turn_id: null,
  title: "Book a flight",
  input_text: "Book a flight",
  attachments_json: "[]",
  related_task_id: null,
  merged_into: null,
  status: "planning",
  plan_json: null,
  model: null,
  effort: null,
  result: null,
  error: null,
  created_at: 1,
  completed_at: null,
  schedule_id: null,
  ...over,
});

function stubStore(rows: TaskRow[], owner = "owner_1") {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const writes: Array<{ sql: string; args: unknown[] }> = [];
  const store = {
    closed: false,
    get: (id: string) => byId.get(id) ?? null,
    ownerId: () => owner,
    db: {
      prepare: (sql: string) => ({
        run: (...args: unknown[]) => {
          writes.push({ sql, args });
          return { changes: 1 };
        },
      }),
    },
  };
  return { store: store as unknown as TaskStore, writes };
}

const noViews = {} as TaskViews;

describe("Submitter on its own", () => {
  it("answers the gadget's poll from the store alone", () => {
    const { store } = stubStore([
      row({ id: "g1", client_message_id: "gadget:abc", status: "completed", result: "It is 18 degrees." }),
      row({ id: "t1", status: "running" }),
    ]);
    const submitter = new Submitter(store, noViews, () => {});
    expect(submitter.gadgetReply("g1", "owner_1")).toEqual({
      id: "g1",
      status: "completed",
      done: true,
      reply: "It is 18 degrees.",
      error: null,
    });
    // Not a gadget message, someone else's, or missing: nothing to say.
    expect(submitter.gadgetReply("t1", "owner_1")).toBeNull();
    expect(submitter.gadgetReply("g1", "member_2")).toBeNull();
    expect(submitter.gadgetReply("nope", "owner_1")).toBeNull();
  });

  it("puts a task that failed planning back to planning and wakes the loop through its callback", () => {
    const { store, writes } = stubStore([row({ id: "p1", status: "planning_failed" }), row({ id: "p2" })]);
    let woken = 0;
    const submitter = new Submitter(store, noViews, () => (woken += 1));
    submitter.retryPlanning("p1");
    expect(writes).toEqual([{ sql: "UPDATE tasks SET status='planning',error=NULL WHERE id=?", args: ["p1"] }]);
    expect(woken).toBe(1);
    // Only a task that failed planning can be retried; nothing is written and nothing wakes.
    expect(() => submitter.retryPlanning("p2")).toThrow();
    expect(writes).toHaveLength(1);
    expect(woken).toBe(1);
  });
});
