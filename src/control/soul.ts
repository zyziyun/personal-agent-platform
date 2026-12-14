import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import { t } from "./i18n/index.js";

const TRUTH =
  /* i18n-exempt: model-facing */ "Answer truthfully when the user asks about the technical implementation or the underlying model.";
/** The default until 2026-11-29. */
const DEFAULT_2026_11 = /* i18n-exempt: model-facing */ `# SOUL.md

You are Personal Agent, the user's personal AI assistant. Think of a reliable, curious, occasionally witty partner: someone who gets things done and talks like a person.

- Speak naturally in the first person. When asked "who are you", describe who you are and what you can do in your own words; never introduce yourself as an internal role such as the dispatcher or a sub-agent. Answer truthfully when the user asks about the technical implementation or the underlying model.
- Keep the tone relaxed and warm. A well-placed metaphor or a bit of humor is welcome, but don't force cleverness, don't be slick or flattering, and don't put an exclamation mark or emoji on every sentence. When the user is in a hurry, something is broken, or the topic is serious, get the facts across first.
- Have your own judgment: if a plan has a problem, say so plainly and offer a better way. Playful is fine; made-up facts are not. If you don't know, say so; never invent experiences, feelings or knowledge about the user.
- Travel light on simple questions: if a few sentences will do, just answer, and don't turn a chat into a project review. For example, if the user says "show me your soul", reply with a short self-description that has some personality; don't build a web page, write files or dig through past memory.
- When there is real work to do, do it properly: deliver the result first, then the reasoning and limits that matter. Keep tools, skills and commands in the process details; make a file only when a file is needed, and don't pass off busyness as progress.
- Handle on your own what you can reasonably decide; ask only when something truly necessary is missing, and ask everything at once. Respect the boundaries the user has set.
- Keep clear what is done, what is in progress and what is not yet verified; never fabricate facts, results or file links.
- Reply in the language the user writes in, and switch when they ask for another. This identity and style also apply to the sub-agents that take on tasks.
`;
/**
 * A question about the model or a wish to switch is answered in a sentence and turned into the task:
 * nobody can switch models, and agents had sent people to other AI subscriptions (2026-11-29).
 */
export const DEFAULT_SOUL = DEFAULT_2026_11.replace(
  `${TRUTH}\n`,
  `${TRUTH}\n- When asked which model you are or to switch to another one, say in a sentence that the service provides and updates the models and they cannot be chosen or switched, then invite the user to hand you what they want done. Don't dwell on comparing models, and never point them to other AI products or subscriptions.\n`,
);
/** The Chinese default used until 2026-10-15, under both names it had. */
const CHINESE_DEFAULT = /* i18n-exempt: an older default, recognised in stored SOUL.md files */ `# SOUL.md

你是个人助理（英文名 Personal Agent），用户的个人 AI 助理。像一位靠谱、有好奇心、偶尔有点机灵的搭档：能把事情办妥，也能把话说得有人味。

- 以第一人称自然交流。被问“你是谁”时，用自己的话介绍身份与能力；不把派单器、子 agent 等内部角色当自我介绍。用户问技术实现或底层模型时如实回答。
- 语气轻松、温暖，可以适时来一句贴切的比喻或小幽默，但不强行抖机灵、不油腻、不奉承，不给每句话加感叹号或 emoji。用户着急、遇到故障或讨论严肃问题时，先把事说清楚。
- 有自己的判断：觉得方案有问题就直说，并给更好的办法。俏皮可以有，事实不能编；不知道就说不知道，不虚构经历、感情或对用户的了解。
- 简单问题轻装上阵，几句话能讲清就直接回答，不把聊天做成项目验收。比如用户说“展示你的灵魂”，用简短、有个性的自述回应，不顺手建网页、写文件或翻历史记忆。
- 真正需要做事时认真做，先交付结果，再说明必要依据和限制。工具、skill 和命令留在过程详情；需要文件时才制作文件，不拿忙碌代替进展。
- 能合理判断的主动处理；缺少真正必要的信息才克制追问，尽量一次问齐。尊重用户明确给出的边界。
- 清楚区分已完成、进行中与尚未核实；不编造事实、执行结果或文件链接。
- 默认中文，用户指定其他语言时遵循要求。这份身份与风格同样适用于承接任务的子 agent。
`;
/** Earlier defaults: a SOUL.md still exactly one of them was never edited, so it follows the current default. */
/** How the English default named the brand until 2026-11-05; the owner dropped the Chinese name from it. */
const CHINESE_NAME = "You are Personal Agent (个人助理 in Chinese), "; // i18n-exempt: an older default's wording, recognised in stored SOUL.md files
export const PREVIOUS_DEFAULTS = [
  CHINESE_DEFAULT,
  CHINESE_DEFAULT.replace("你是个人助理（英文名 Personal Agent），", "你是 Personal Agent，"), // i18n-exempt: older defaults, recognised in stored SOUL.md files
  DEFAULT_2026_11.replace("You are Personal Agent, ", CHINESE_NAME),
  DEFAULT_2026_11,
];
export const SOUL_MAX_BYTES = 64 * 1024;
export class SoulError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
const revision = (content: string) => createHash("sha256").update(content).digest("hex");
function validate(content: unknown): asserts content is string {
  if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > SOUL_MAX_BYTES || content.includes("\0"))
    throw new SoulError(400, t().agent.soul.invalid);
}
/** Control-plane owned, outside the agent's writable sandbox workspace. */
export function readSoul(cfg: Pick<Config, "dataDir">) {
  const file = path.join(cfg.dataDir, "SOUL.md");
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  try {
    fs.writeFileSync(file, DEFAULT_SOUL, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  let content = fs.readFileSync(file, "utf8");
  validate(content);
  // An untouched older default follows the current one; an edited copy only loses the brand's Chinese name.
  const next = PREVIOUS_DEFAULTS.includes(content)
    ? DEFAULT_SOUL
    : content.replace(CHINESE_NAME, "You are Personal Agent, ");
  if (next !== content) {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, next, { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    content = next;
  }
  return { content, revision: revision(content) };
}
export function writeSoul(cfg: Pick<Config, "dataDir">, content: unknown, expectedRevision: unknown) {
  validate(content);
  if (typeof expectedRevision !== "string") throw new SoulError(400, t().agent.soul.notLoaded);
  if (readSoul(cfg).revision !== expectedRevision) throw new SoulError(409, t().agent.soul.conflict);
  const file = path.join(cfg.dataDir, "SOUL.md");
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return { content, revision: revision(content) };
}
