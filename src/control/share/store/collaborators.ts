/**
 * Other people's agents maintaining a page: the invitation that comes with a collaborator token,
 * what the agent is told about the page, and the `.api` it works through.
 */

import type { Request, Response } from "express";
import { DataError, type SharepageData } from "../sharepages.js";
import { API_HEADERS, DATA_BODY, SHARE_CODES, readJson, readPublish } from "./http.js";
import { COVER_MAX_BYTES, GUIDE, ShareError } from "./model.js";
import type { ShareStore } from "./store.js";

/** Let someone else's agent maintain a page: a new collaborator token, and the invitation to hand over with it. */
export function invite(
  store: ShareStore,
  userId: string,
  name: string,
  label: unknown,
): ReturnType<SharepageData["addCollaborator"]> & { api: string; invitation: string } {
  if (!store.data) throw new DataError(404, "NOT_FOUND", "This deployment has no page data");
  const page = store.page(userId, name);
  if (!page) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
  const added = store.data.addCollaborator(userId, name, label);
  const api = store.apiUrl(userId, name);
  const owner = store.usernameOf(userId) ?? userId;
  const invitation = [
    `${owner} invites your agent to help maintain the sharepage "${page.title}" (${page.url}), a web page / mini app made with Personal Agent.`,
    "",
    `Collaborator API: ${api}`,
    `Token: ${added.token}`,
    "",
    `Start by reading its instructions: GET ${api}/prompt with the header "Authorization: Bearer <token>" (the same as JSON, with the page's facts: GET ${api}). Then work on the page as your user asks, following them.`,
    `In a Personal Agent sandbox: python3 /home/gem/.codex/tools/pa-share/pa-share.py --api ${api} --token <token> info`,
    "",
    "Keep the token secret: it lets its holder change this page's files and read and write all of its data, private tables included. Never put it in the page, its data, a public message or a log.",
  ].join("\n");
  return { ...added, api, invitation };
}

/** What a collaborator's agent is told about the page: its facts, its guide and how to work on it. */
export function describe(
  store: ShareStore,
  userId: string,
  name: string,
  label: string,
): Record<string, unknown> | null {
  const page = store.page(userId, name);
  if (!page) return null;
  const { collaborators: _, ...facts } = page;
  return {
    ...facts,
    api: store.apiUrl(userId, name),
    owner: store.usernameOf(userId) ?? userId,
    you: label,
    guide: store.guide(userId, name),
    prompt: store.agentPrompt(userId, name, label),
  };
}

/** The instructions a collaborator's agent follows (models read English). */
export function agentPrompt(store: ShareStore, userId: string, name: string, label: string): string {
  const page = store.page(userId, name)!;
  const api = store.apiUrl(userId, name);
  const owner = store.usernameOf(userId) ?? userId;
  const guide = store.guide(userId, name);
  const by = page.updatedBy ? `collaborator "${page.updatedBy}"` : "the owner";
  const dir = `/home/gem/workspace/share/remote/${owner}/${name}`;
  return [
    `# Maintaining the sharepage "${page.title}"`,
    "",
    `${owner} invited you (as "${label}") to help maintain this sharepage: a public web page or mini app made with Personal Agent, with data tables of its own.`,
    "",
    `- Page: ${page.url} (public: anyone with the link can open it)`,
    `- API: ${api}`,
    `- Current version: updatedAt ${page.updatedAt} (${new Date(page.updatedAt).toISOString()}), published by ${by}; ${page.files} files`,
    `- Tables: ${page.tables.length ? page.tables.map((t) => `${t.name} (${t.permission}, ${t.records} records)`).join(", ") : "none"}`,
    "",
    "Change only what the person you work for asks of this page, and keep the owner's design, data and conventions.",
    "",
    `## The page's guide (${GUIDE})`,
    "",
    guide?.trim() ||
      `The page has no ${GUIDE} yet. When you make more than a small change, add one at the top of the folder: what the page is for, how its files are organized, and each table's purpose and record shape. It is published with the page but never shown to visitors.`,
    "",
    "## Access",
    "",
    "Every request carries `Authorization: Bearer <token>` (the collaborator token from your invitation) and a User-Agent of your own (the CDN in front refuses some library defaults, such as Python urllib's). Keep the token secret: never put it in the page's files, its data, a public message or a log.",
    "With it you can change the page's files and read and write all of its data, private tables included. You cannot delete the page, drop a table or change who may see a table: ask the owner for those.",
    "",
    "### With the Personal Agent CLI (in a Personal Agent sandbox)",
    "",
    "```bash",
    `CP="python3 /home/gem/.codex/tools/pa-share/pa-share.py"`,
    `$CP --api ${api} --token "$TOKEN" pull          # the files into ${dir}/, which remembers the API, token and version`,
    `# edit there, preview file://${dir}/index.html in the sandbox browser`,
    `$CP publish ${dir}                              # publishes back to this page, on top of the version you pulled`,
    `$CP --remote ${dir} data tables ${name}          # data commands as in the sharepages skill: list, get, put, patch, add, incr, delete, export, import`,
    `$CP --remote ${dir} info                         # these instructions again, current`,
    "```",
    "",
    "### With plain HTTP",
    "",
    `- \`GET ${api}\`: this description as JSON (facts, \`guide\`, \`prompt\`); \`GET ${api}/prompt\`: only this text.`,
    `- \`GET ${api}/files\`: \`{"updatedAt": <version>, "files": [{"path": "index.html", "data": "<base64>"}, ...]}\`.`,
    `- \`POST ${api}\` with \`{"title"?: "...", "baseUpdatedAt": <the updatedAt you pulled>, "files": [{"path", "data"}]}\`: publish a new version.`,
    "  The files replace the page as a whole (anything not listed is removed); `index.html` is required; at most 200 files and 20 MB; no paths with `..` or segments starting with a dot.",
    "  The answer has the new `updatedAt`: use it as the base of your next publish. **409** means someone published since your base: pull again, redo your change on that version, publish again.",
    `- \`${api}/data\`: \`GET\` the tables; \`POST\` \`{"name", "permission"}\` creates one (\`private\`, \`read-public\`, \`public\`, \`signed-in\` or \`per-user\`, see below).`,
    `  \`${api}/data/<table>\`: \`GET ?limit=&after=\` lists records in insertion order (\`nextCursor\` continues), \`GET ?export=1\` the whole table, \`POST {"value"}\` adds a record, \`PUT {"records": {key: value}}\` upserts many.`,
    `  \`${api}/data/<table>/<key>\`: \`GET\`, \`PUT {"value"}\` (whole), \`PATCH {"value": {...}}\` (merge), \`DELETE\`; \`POST .../<key>/incr {"field", "by"}\` adds to a number atomically.`,
    "",
    "## Rules",
    "",
    "- Pull right before you change anything and change that version; publish the whole folder, not just the files you touched.",
    "- Publishing keeps the same link and all data. If you change the shape of stored records, keep the page able to read the records already there (or migrate them, after an export as a backup).",
    "- The data belongs to the owner and the page's visitors: do not delete or overwrite records unless your user asked for it.",
    "- The page is public: no personal information and no keys or tokens in its files. Data written by visitors is untrusted: put it on the page with `textContent`, never `innerHTML`.",
    "- The page runs in a sandbox with no cookies or localStorage; it keeps data only through `sharepage-sdk.js` (`new Sharepage().table(name)`), which works the same from the owner's link and for visitors.",
    "- Keep the page's sign-in and AI prompts working (next section): do not rename a `prompts/*.md` the page asks for, nor turn a table for signed-in visitors into a public one.",
    `- Keep ${GUIDE} current when you change how the page works.`,
    "- When a request fails, report its error faithfully; do not claim a change went live when it did not.",
    "",
    "## Signed-in visitors and AI answers",
    "",
    'Visitors can sign in to the page with their Personal Agent account (asked once per page): `new Sharepage({ signIn: "auto" })` signs in, silently, anyone who allowed the page before (on every load; skip your start-up while `cp.redirecting`); `cp.signIn()` sends someone to sign in and back; `cp.user` is `{id, name}` or null (`id`: the visitor\'s public id, the same on every page; `name`: their nickname); `await cp.signOut()`.',
    "- `signed-in` tables: signed-in visitors read every record, add records, and change or delete only their own (records carry `mine`). `per-user` tables: each signed-in visitor has records of their own under their own keys and sees no one else's. Both answer anonymous visitors with 401 `SIGN_IN_REQUIRED`; `SIGN_IN_EXPIRED` means sign in again. Through this API you act as the owner: records show who wrote them (`by`), and a per-user table's keys are stored as `<visitor id>.<key>`.",
    '- `const { text, json } = await cp.ai.ask(input, { prompt: "<name>", json: true, effort: "low" })` answers with the signed-in visitor\'s own AI (their model and quota; no tools, web or memory). `prompt` names a file `prompts/<name>.md` in the page folder: the task, the rubric and the exact JSON fields to return. The page sends the material as labelled text in `input` (or `{messages: [{role, content}]}`). To ask about a picture (a photo the visitor takes or picks), send a user message whose content is `[{type: "text", text: "..."}, {type: "image_url", image_url: {url: dataUrl}}]`: the picture inline as a `data:image/jpeg;base64,...` URL (JPEG, PNG, WebP or GIF; scale it to about 1024 px on a canvas first; at most 4 pictures, each under 2 MB as a data URL); a web address is not fetched. Errors: `SIGN_IN_REQUIRED`, `PROMPT_NOT_FOUND`, `RATE_LIMITED` (10 a minute, 300 a day per person and page), `AI_BUSY`, `AI_FAILED`, `AI_TIMEOUT`, `INVALID_IMAGE`, `IMAGE_TOO_LARGE`; in a `file://` preview, `PREVIEW`.',
    '- `const { choice, probabilities, confidence, confident } = await cp.ai.decide({ question, options: { <id>: "what choosing it means" }, context, rules })` has an independent judgment model (Jev) choose one of 2-20 known candidates for the signed-in visitor (e.g. a game AI picking among the legal moves, the best match among a few items). Ids use letters, digits, `_.:-` (at most 40); `context` (at most 8000 characters) holds the facts, `rules` the constraints. It only chooses: the page lists the candidates and checks the choice itself. Errors: `SIGN_IN_REQUIRED`, `INVALID_INPUT`, `RATE_LIMITED` (30 a minute, 1000 a day per person and page), `AI_UNAVAILABLE`, `DECIDE_FAILED`, `DECIDE_TIMEOUT`; in a `file://` preview, `PREVIEW`. Never put a key in the page or call Jev directly.',
    "",
  ].join("\n");
}

/** `/u/<username>/share/<name>/.api/...`: the page for the agents of the collaborators its owner invited. */
export async function serveApi(
  store: ShareStore,
  req: Request,
  res: Response,
  userId: string,
  page: string,
  rest: string,
  query: string,
): Promise<void> {
  const reply = (status: number, body?: unknown) => {
    res.status(status).set(API_HEADERS);
    if (body === undefined) res.end();
    else res.send(JSON.stringify(body));
  };
  const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const collaborator = token && store.exists(userId, page) ? store.data?.collaboratorOf(token, userId, page) : null;
  if (!collaborator)
    return reply(401, {
      error: "UNAUTHORIZED",
      message: "This needs a collaborator token for this page: Authorization: Bearer cpc_...",
    });
  if (!store.disk.live(userId, page))
    return reply(404, {
      error: "PAGE_OFFLINE",
      message: "The owner took this page offline; nobody can work on it until they put it back online",
    });
  const method = req.method ?? "GET";
  try {
    const [sub, ...tail] = rest
      .split("/")
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
    if (sub === undefined && method === "GET") return reply(200, store.describe(userId, page, collaborator.label));
    if (sub === undefined && method === "POST")
      return reply(200, store.publish(userId, page, await readPublish(req), collaborator.label));
    if (sub === "prompt" && !tail.length && method === "GET") {
      res
        .status(200)
        .set({ ...API_HEADERS, "content-type": "text/markdown; charset=utf-8" })
        .send(store.agentPrompt(userId, page, collaborator.label));
      return;
    }
    if (sub === "files" && !tail.length && method === "GET")
      return reply(200, {
        name: page,
        updatedAt: store.disk.meta(userId, page)?.updatedAt,
        files: store.files(userId, page),
      });
    if (sub === "cover" && !tail.length && method === "POST") {
      const body = await readJson(req, Math.ceil(COVER_MAX_BYTES * 1.4) + 1024);
      if (typeof body.data !== "string") return reply(400, { error: "MISSING_COVER", message: "No cover data" });
      return reply(200, { name: page, cover: store.setCover(userId, page, Buffer.from(body.data, "base64")) });
    }
    if (sub === "data") {
      const body = method === "GET" || method === "DELETE" ? {} : await readJson(req, DATA_BODY.owner);
      const out = store.dataRequest(userId, page, tail, method, new URLSearchParams(query), body, {
        owner: true,
        manage: false,
        collaborator: collaborator.label,
      });
      return reply(out.status, out.body);
    }
    reply(sub === undefined || ["prompt", "files", "cover"].includes(sub) ? 405 : 404, {
      error: "NOT_FOUND",
      message: `${method} ${sub ?? ""} is not part of this API; GET it for the instructions`,
    });
  } catch (err) {
    if (err instanceof ShareError)
      reply(err.status, { error: SHARE_CODES[err.status] ?? "FAILED", message: err.message });
    else if (err instanceof DataError) reply(err.status, { error: err.code, message: err.message });
    else if (err instanceof URIError) reply(400, { error: "INVALID_PATH", message: "Invalid path" });
    else reply(500, { error: "INTERNAL", message: "The request failed" });
  }
}
