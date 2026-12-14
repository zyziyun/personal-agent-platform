/**
 * A page's signed-in visitors: signing in through the console (`.auth`), answers from their own AI
 * (`.ai`) and Jev's decisions on their behalf (`.decide`).
 */

import type { Request, Response } from "express";
import { DecisionError, decisionInput } from "../../decision.js";
import { DataError } from "../sharepages.js";
import { AiError } from "../sharepageAi.js";
import { AI_INPUT, aiInput, aiSystem, parseJsonAnswer } from "./aiInput.js";
import { DATA_HEADERS, DECIDE_BODY, pageReturn, readJson } from "./http.js";
import type { ShareStore } from "./store.js";

/**
 * `/u/<username>/share/<name>/.auth[/sign-in]`: a page's visitors signing in.
 * `sign-in` sends the browser to the console's origin (which knows the person and asks them once
 * per page); `GET .auth` with a visitor token says who it names, `DELETE` signs them out of the page.
 */
export function serveAuth(
  store: ShareStore,
  req: Request,
  res: Response,
  userId: string,
  page: string,
  rest: string,
  query: string,
): void {
  const reply = (status: number, body?: unknown) => {
    res.status(status).set(DATA_HEADERS);
    if (body === undefined) res.end();
    else res.send(JSON.stringify(body));
  };
  if (req.method === "OPTIONS") return reply(204);
  if (!store.data || !store.disk.live(userId, page))
    return reply(404, { error: "PAGE_NOT_FOUND", message: "The page does not exist" });
  if (rest === "/sign-in") {
    if (req.method !== "GET") return reply(405, { error: "METHOD_NOT_ALLOWED", message: "GET only" });
    const params = new URLSearchParams(query);
    const target = new URLSearchParams({
      owner: store.usernameOf(userId) ?? userId,
      page,
      return: pageReturn(params.get("return")),
    });
    if (params.get("silent") === "1") target.set("silent", "1");
    res
      .status(302)
      .set({
        location: `https://${store.primaryHost}/api/sharepage-sso/authorize?${target}`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      })
      .end();
    return;
  }
  if (rest !== "" && rest !== "/") return reply(404, { error: "NOT_FOUND", message: "No such path" });
  const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const visitor = store.data.visitorOf(token, userId, page);
  if (!visitor) return reply(401, { error: "SIGN_IN_REQUIRED", message: "Not signed in to this page" });
  if (req.method === "GET") return reply(200, { user: visitor });
  if (req.method === "DELETE") {
    store.data.revokeGrant(userId, page, visitor.id);
    return reply(204);
  }
  reply(405, { error: "METHOD_NOT_ALLOWED", message: `${req.method} is not allowed here` });
}

/**
 * `/u/<username>/share/<name>/.ai`: an answer from the signed-in visitor's own AI. The page names
 * one of its published prompts (`prompts/<name>.md`) and sends the conversation; nothing else of
 * the visitor's account is involved, and the page never learns which model answered beyond its name.
 */
export async function serveAi(
  store: ShareStore,
  req: Request,
  res: Response,
  userId: string,
  page: string,
  rest: string,
): Promise<void> {
  const reply = (status: number, body?: unknown) => {
    res.status(status).set(DATA_HEADERS);
    if (body === undefined) res.end();
    else res.send(JSON.stringify(body));
  };
  if (req.method === "OPTIONS") return reply(204);
  if (!store.data || !store.disk.live(userId, page))
    return reply(404, { error: "PAGE_NOT_FOUND", message: "The page does not exist" });
  if (rest !== "" && rest !== "/") return reply(404, { error: "NOT_FOUND", message: "No such path" });
  if (req.method !== "POST") return reply(405, { error: "METHOD_NOT_ALLOWED", message: "POST only" });
  const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const visitor = store.data.visitorOf(token, userId, page);
  // The account answers and is charged; the page knows the visitor only by their public id.
  const account = visitor && store.data.accountOf(userId, page, visitor.id);
  if (!visitor || !account)
    return reply(401, {
      error: store.data.isVisitorToken(token) ? "SIGN_IN_EXPIRED" : "SIGN_IN_REQUIRED",
      message: "AI answers need the visitor to sign in to this page",
    });
  if (!store.ai) return reply(503, { error: "AI_UNAVAILABLE", message: "This deployment offers no AI answers" });
  try {
    const body = await readJson(req, AI_INPUT.body);
    const ask = aiInput(body);
    const instructions = ask.prompt === null ? null : store.prompt(userId, page, ask.prompt);
    if (ask.prompt !== null && instructions === null)
      throw new DataError(404, "PROMPT_NOT_FOUND", `The page has no prompts/${ask.prompt}.md`);
    if (!store.data.allowAi(visitor.id, userId, page))
      return reply(429, { error: "RATE_LIMITED", message: "Too many AI requests; try again in a minute" });
    const meta = store.disk.meta(userId, page);
    const answer = await store.ai.answer(account, {
      system: aiSystem(meta?.title ?? page, store.usernameOf(userId) ?? userId, instructions, ask.json),
      messages: ask.messages,
      effort: ask.effort,
    });
    reply(200, { text: answer.text, ...(ask.json ? { json: parseJsonAnswer(answer.text) } : {}) });
  } catch (err) {
    if (err instanceof DataError || err instanceof AiError)
      reply(err.status, { error: err.code, message: err.message });
    else reply(500, { error: "INTERNAL", message: "The request failed" });
  }
}

/**
 * `/u/<username>/share/<name>/.decide`: Jev's choice among the options the page lists, for its signed-in
 * visitor: made here with the deployment's key (the page never sees it) and recorded against the visitor.
 */
export async function serveDecide(
  store: ShareStore,
  req: Request,
  res: Response,
  userId: string,
  page: string,
  rest: string,
): Promise<void> {
  const reply = (status: number, body?: unknown) => {
    res.status(status).set(DATA_HEADERS);
    if (body === undefined) res.end();
    else res.send(JSON.stringify(body));
  };
  if (req.method === "OPTIONS") return reply(204);
  if (!store.data || !store.disk.live(userId, page))
    return reply(404, { error: "PAGE_NOT_FOUND", message: "The page does not exist" });
  if (rest !== "" && rest !== "/") return reply(404, { error: "NOT_FOUND", message: "No such path" });
  if (req.method !== "POST") return reply(405, { error: "METHOD_NOT_ALLOWED", message: "POST only" });
  const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const visitor = store.data.visitorOf(token, userId, page);
  // The account answers and is charged; the page knows the visitor only by their public id.
  const account = visitor && store.data.accountOf(userId, page, visitor.id);
  if (!visitor || !account)
    return reply(401, {
      error: store.data.isVisitorToken(token) ? "SIGN_IN_EXPIRED" : "SIGN_IN_REQUIRED",
      message: "Decisions need the visitor to sign in to this page",
    });
  if (!store.decision?.enabled)
    return reply(503, { error: "AI_UNAVAILABLE", message: "This deployment offers no decisions" });
  try {
    const input = decisionInput(await readJson(req, DECIDE_BODY));
    if (!store.data.allowDecide(visitor.id, userId, page))
      return reply(429, { error: "RATE_LIMITED", message: "Too many decisions; try again in a minute" });
    reply(200, await store.decision.decide(account, input));
  } catch (err) {
    if (err instanceof DataError) reply(err.status, { error: err.code, message: err.message });
    else if (err instanceof DecisionError)
      reply(err.code === "INVALID_INPUT" ? 400 : err.code === "DECIDE_TIMEOUT" ? 504 : 502, {
        error: err.code,
        message: err.message,
      });
    else reply(500, { error: "INTERNAL", message: "The request failed" });
  }
}
