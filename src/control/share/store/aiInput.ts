/** What a page sends `.ai`: parsing and bounding the request, the system frame around its prompt, and reading a JSON answer. */

import { DataError } from "../sharepages.js";
import { AI_EFFORTS, type AiEffort, type AiMessage, type AiPart } from "../sharepageAi.js";
import { PROMPT_NAME } from "./model.js";

/** What a page may send the AI at once: text, and a few pictures inline (a data: URL each, about 1.5 MB). */
export const AI_INPUT = { messages: 40, chars: 60_000, images: 4, imageChars: 2_000_000, body: 9 * 1024 * 1024 };
const IMAGE_URL = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/;

/** What a page asks the AI: its prompt's name, the conversation (or one `input`), JSON or text, how hard to think. */
export function aiInput(body: Record<string, unknown>): {
  prompt: string | null;
  messages: AiMessage[];
  json: boolean;
  effort: AiEffort;
} {
  const prompt = body.prompt === undefined || body.prompt === null ? null : String(body.prompt);
  if (prompt !== null && !PROMPT_NAME.test(prompt))
    throw new DataError(
      400,
      "INVALID_PROMPT",
      "prompt names a file prompts/<name>.md: lowercase letters, digits, - or _",
    );
  const raw = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.messages;
  const shape = `Send input (text) or messages (1-${AI_INPUT.messages} of {role: "user"|"assistant", content: text, or a user's [{type: "text", text}, {type: "image_url", image_url: {url: "data:image/jpeg;base64,..."}}]})`;
  if (!Array.isArray(raw) || !raw.length || raw.length > AI_INPUT.messages)
    throw new DataError(400, "INVALID_MESSAGES", shape);
  let chars = 0;
  let images = 0;
  const messages = raw.map((m: unknown) => {
    const { role, content } = (m ?? {}) as { role?: unknown; content?: unknown };
    if (role !== "user" && role !== "assistant") throw new DataError(400, "INVALID_MESSAGES", shape);
    if (typeof content === "string") {
      if (!content.trim()) throw new DataError(400, "INVALID_MESSAGES", shape);
      chars += content.length;
      return { role, content } as AiMessage;
    }
    if (role !== "user" || !Array.isArray(content) || !content.length)
      throw new DataError(400, "INVALID_MESSAGES", shape);
    const parts = content.map((p: unknown): AiPart => {
      const part = (p ?? {}) as { type?: unknown; text?: unknown; image_url?: unknown };
      if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
        chars += part.text.length;
        return { type: "text", text: part.text };
      }
      if (part.type === "image_url" || part.type === "input_image") {
        const url =
          typeof part.image_url === "string" ? part.image_url : (part.image_url as { url?: unknown } | null)?.url;
        if (typeof url === "string" && url.length > AI_INPUT.imageChars)
          throw new DataError(
            413,
            "IMAGE_TOO_LARGE",
            `Each picture is at most ${AI_INPUT.imageChars / 1_000_000} MB as a data: URL; scale it down first`,
          );
        const image = typeof url === "string" ? IMAGE_URL.exec(url) : null;
        if (!image)
          throw new DataError(
            400,
            "INVALID_IMAGE",
            "A picture is a data: URL of a JPEG, PNG, WebP or GIF image, base64 encoded",
          );
        images++;
        return { type: "image", mediaType: image[1]!, data: image[2]! };
      }
      throw new DataError(400, "INVALID_MESSAGES", shape);
    });
    if (!parts.some((p) => (p.type === "text" && p.text.trim()) || p.type === "image"))
      throw new DataError(400, "INVALID_MESSAGES", shape);
    return { role, content: parts } as AiMessage;
  });
  if (chars > AI_INPUT.chars)
    throw new DataError(413, "INPUT_TOO_LARGE", `The messages hold at most ${AI_INPUT.chars} characters`);
  if (images > AI_INPUT.images)
    throw new DataError(413, "TOO_MANY_IMAGES", `Send at most ${AI_INPUT.images} pictures at once`);
  if (messages.at(-1)!.role !== "user") throw new DataError(400, "INVALID_MESSAGES", "The last message is the user's");
  const effort = body.effort === undefined ? "low" : body.effort;
  if (!AI_EFFORTS.includes(effort as AiEffort))
    throw new DataError(400, "INVALID_EFFORT", `effort is one of ${AI_EFFORTS.join(", ")}`);
  return { prompt, messages, json: body.json === true, effort: effort as AiEffort };
}

/** The frame around a page's prompt (models read English): who is asking, what the model cannot do, the answer's form. */
export function aiSystem(title: string, owner: string, instructions: string | null, json: boolean): string {
  return [
    `You answer requests from "${title}", a web page / mini app made by ${owner} with Personal Agent, for the person using it, on their own AI.`,
    "You have no tools: you cannot browse, run code, look anything up or remember earlier requests; everything you know about the task is in this prompt and the messages.",
    "Answer only what the page asks, in the language its instructions or the person's text call for.",
    ...(json
      ? ["Reply with exactly one JSON object and nothing else: no code fences, no text before or after it."]
      : []),
    ...(instructions?.trim() ? ["", "The page's instructions:", "", instructions.trim()] : []),
  ].join("\n");
}

/** The JSON object an answer holds (models sometimes fence it anyway), or null when it holds none. */
export function parseJsonAnswer(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1] ?? text;
  const start = fenced.indexOf("{"),
    end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(fenced.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}
