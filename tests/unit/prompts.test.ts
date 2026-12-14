import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildSupplementPrompt, executorRules } from "../../src/control/tasks/taskService/prompts.js";

const plan = { title: "T", description: "D", decision: { kind: "new" as const, taskId: null } };
const at = (ms: number) => new Date(ms).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" });

describe("executor prompts", () => {
  it("keeps the fixed executor rules byte for byte, so the rules version stays the one threads already hold", () => {
    const rules = executorRules("/home/gem/workspace/tasks/<task ID>", "America/Los_Angeles").join("\n\n");
    // The first 8 hex digits are the rulesVersion the dispatcher records; a change here re-sends the rules to every thread.
    expect(createHash("sha256").update(rules).digest("hex")).toBe(
      "2df277988b5129b49d760a7a780f1c84cfb50d03729b07019dd9600486369872",
    );
    expect(rules.length).toBe(14385);
  });

  it("puts the task directory and time zone where the rules name them", () => {
    const rules = executorRules("/w/tasks/task_1", "Asia/Shanghai");
    expect(rules[0]).toBe("[How to work]");
    expect(rules.filter((l) => l.includes("/w/tasks/task_1")).length).toBeGreaterThanOrEqual(3);
    expect(rules.some((l) => l.includes("(Asia/Shanghai)"))).toBe(true);
  });

  it("builds the supplement steer text exactly", () => {
    const sentAt = Date.UTC(2026, 0, 2, 3, 4);
    expect(
      buildSupplementPrompt({
        handed: 2,
        sentAt,
        timeline: "TIMELINE",
        relevance: "RELEVANCE",
        plan,
        dependencies: [{ id: "task_a", result: "R" }],
        input: "INPUT",
        language: "LANGUAGE",
      }),
    ).toBe(
      "When the user sent this supplement, 2 browser tab(s) were still waiting on them (taken over, or where you had asked them to act); they have now been handed back to you automatically, and a browser_request_human that was waiting has returned, so you can carry on directly as the supplement says. Ask for a takeover again only if they really must act by hand." +
        "\n\n" +
        "This is the user's supplement to the current task, " +
        `sent at ${at(sentAt)}` +
        ' (the same matter, not a new task). First work out what they mean, then carry on: if they corrected something or changed a condition (date, place, subject, quantity, etc.), adjust to the new requirement, and the approach and conclusions based on the old condition no longer hold; if they added a requirement or information, fold it in and complete everything together; if they ask you to stop or do something else, do so. Parts already done that are still valid need not be redone. The final reply follows the latest requirement and gives the complete result: carry over content you sent before that is still valid, and leave out anything that has been overturned. Use whatever files, browser and tools the user\'s request needs; the dispatcher\'s resource hints do not limit you.\n\nRecent conversation in the main session (in time order; ▶ is this supplement):\nTIMELINE\n\nJev\'s per-task relevance and routing suggestion (background only):\nRELEVANCE\n\nThe dispatcher\'s judgment (background only): {"title":"T","description":"D","decision":{"kind":"new","taskId":null}}\n\nResults of the completed tasks this supplement needs: [{"id":"task_a","result":"R"}]\n\nThe user\'s supplement:\n\nINPUT\n\nLANGUAGE',
    );
  });

  it("leaves out the tab, relevance and dependency parts when there are none, and cuts a long result at 16000 characters", () => {
    const base = {
      handed: 0,
      sentAt: 0,
      timeline: "TL",
      relevance: null,
      plan,
      dependencies: [],
      input: "IN",
      language: "LANG",
    };
    const bare = buildSupplementPrompt(base);
    expect(bare.startsWith("This is the user's supplement to the current task, sent at ")).toBe(true);
    expect(bare).not.toContain("browser tab(s)");
    expect(bare).not.toContain("Jev's per-task relevance");
    expect(bare).not.toContain("Results of the completed tasks");
    expect(bare.endsWith("The user's supplement:\n\nIN\n\nLANG")).toBe(true);
    const long = buildSupplementPrompt({ ...base, dependencies: [{ id: "task_b", result: "x".repeat(20000) }] });
    expect(long).toContain(`[{"id":"task_b","result":"${"x".repeat(16000)}"}]`);
    expect(long).not.toContain("x".repeat(16001));
  });
});
