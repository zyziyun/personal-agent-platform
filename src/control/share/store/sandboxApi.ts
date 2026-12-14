/**
 * The sandbox side: the account's own runtime manages its pages and widgets on the member gateway
 * (`/share/<userId>/pages...` and `/share/<userId>/widgets...`), with that runtime's share token.
 */

import type http from "node:http";
import { WIDGET_NAME } from "../../widgets/widgets.js";
import { DataError } from "../sharepages.js";
import { DATA_BODY, pageReturn, readJson, readPublish } from "./http.js";
import { COVER_MAX_BYTES, SHARE_NAME, ShareError } from "./model.js";
import type { ShareStore } from "./store.js";

/**
 * The sandbox side: `/share/<userId>/pages[/<name>]` on the member gateway,
 * authorized by that runtime's share token only.
 */
export async function handleSandboxApi(
  store: ShareStore,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const reply = (status: number, body?: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const url = new URL(req.url ?? "/", "http://gateway");
  const match =
    /^\/share\/([a-zA-Z0-9_]+)\/pages(?:\/([^/]+)(?:\/(files|data|cover|collaborators|versions|sign-in)((?:\/[^/]+)*))?)?$/.exec(
      url.pathname,
    );
  const widget = /^\/share\/([a-zA-Z0-9_]+)\/widgets(?:\/([^/]+)(\/files)?)?$/.exec(url.pathname);
  const owner = (match ?? widget)?.[1];
  const supplied = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  if (!owner || !store.hasShareToken(owner, supplied)) {
    reply(403, { error: "forbidden" });
    return;
  }
  if (widget) return widgetApi(store, req, reply, owner, widget[2], Boolean(widget[3]));
  const [, userId, name, sub, tail] = match as unknown as [
    string,
    string,
    string | undefined,
    string | undefined,
    string | undefined,
  ];
  try {
    if (name && !SHARE_NAME.test(name)) return reply(400, { error: "Invalid page name" });
    if (sub === "files") {
      const files = req.method === "GET" ? store.files(userId, name!) : undefined;
      return files === undefined
        ? reply(405, { error: "method_not_allowed" })
        : files
          ? reply(200, { name, updatedAt: store.disk.meta(userId, name!)?.updatedAt, files })
          : reply(404, { error: "The page does not exist" });
    }
    if (sub === "collaborators") {
      const id = (tail ?? "").split("/").filter(Boolean);
      if (req.method === "GET" && !id.length)
        return store.exists(userId, name!)
          ? reply(200, { collaborators: store.data?.collaborators(userId, name!) ?? [] })
          : reply(404, { error: "The page does not exist" });
      if (req.method === "POST" && !id.length)
        return reply(201, store.invite(userId, name!, (await readJson(req, 4096)).label));
      if (req.method === "DELETE" && id.length === 1)
        return store.data?.removeCollaborator(userId, name!, id[0]!)
          ? reply(204)
          : reply(404, { error: "No such collaborator" });
      return reply(405, { error: "method_not_allowed" });
    }
    if (sub === "versions") {
      const rest = (tail ?? "").split("/").filter(Boolean);
      if (req.method === "GET" && !rest.length) {
        const versions = store.versions(userId, name!);
        return versions ? reply(200, { name, versions }) : reply(404, { error: "The page does not exist" });
      }
      if (req.method === "POST" && rest.length === 2 && rest[1] === "restore")
        return reply(200, store.restore(userId, name!, rest[0]!));
      return reply(405, { error: "method_not_allowed" });
    }
    // The sandbox's own browser signed in to this page as the account, and to every page of the account after that.
    if (sub === "sign-in") {
      if (req.method !== "POST" || tail) return reply(405, { error: "method_not_allowed" });
      if (!store.data || !store.exists(userId, name!)) return reply(404, { error: "The page does not exist" });
      const body = await readJson(req, 4096);
      const target = new URLSearchParams({
        ticket: store.data.sandboxToken(userId, "ticket"),
        page: name!,
        return: pageReturn(body.return),
      });
      return reply(200, { url: `https://${store.primaryHost}/api/sharepage-sso/sandbox?${target}` });
    }
    if (sub === "cover") {
      if (req.method !== "POST" || tail) return reply(405, { error: "method_not_allowed" });
      const body = await readJson(req, Math.ceil(COVER_MAX_BYTES * 1.4) + 1024).catch((err: unknown) => {
        if (err instanceof DataError) throw new ShareError(err.status, err.message);
        throw err;
      });
      if (typeof body.data !== "string") return reply(400, { error: "No cover data" });
      return reply(200, { name, cover: store.setCover(userId, name!, Buffer.from(body.data, "base64")) });
    }
    if (sub === "data") {
      const rest = (tail ?? "")
        .split("/")
        .filter(Boolean)
        .map((s) => decodeURIComponent(s));
      const body = req.method === "GET" || req.method === "DELETE" ? {} : await readJson(req, DATA_BODY.owner);
      const out = store.dataRequest(userId, name!, rest, req.method ?? "GET", url.searchParams, body, { owner: true });
      return reply(out.status, out.body);
    }
    if (req.method === "GET" && !name) return reply(200, { pages: store.list(userId) });
    if (req.method === "DELETE" && name)
      return store.remove(userId, name) ? reply(204) : reply(404, { error: "The page does not exist" });
    if (req.method !== "POST" || !name) return reply(405, { error: "method_not_allowed" });
    reply(200, store.publish(userId, name, await readPublish(req)));
  } catch (err) {
    if (err instanceof ShareError) reply(err.status, { error: err.message });
    else if (err instanceof DataError) reply(err.status, { error: err.message, code: err.code });
    else reply(500, { error: "The request failed" });
  }
}

/** `/share/<userId>/widgets[/<name>[/files]]`: the sandbox lists, publishes, pulls and deletes the account's widgets. */
async function widgetApi(
  store: ShareStore,
  req: http.IncomingMessage,
  reply: (status: number, body?: unknown) => void,
  userId: string,
  name: string | undefined,
  files: boolean,
): Promise<void> {
  const widgets = store.widgets;
  if (!widgets) return reply(404, { error: "Widgets are not available" });
  try {
    if (name && !WIDGET_NAME.test(name)) return reply(400, { error: "Invalid widget name" });
    if (req.method === "GET" && !name) return reply(200, { widgets: widgets.list(userId) });
    if (req.method === "GET" && name && files) {
      const out = widgets.files(userId, name);
      return out
        ? reply(200, { name, ...widgets.get(userId, name), files: out })
        : reply(404, { error: "The widget does not exist" });
    }
    if (req.method === "DELETE" && name && !files)
      return widgets.remove(userId, name) ? reply(204) : reply(404, { error: "The widget does not exist" });
    if (req.method !== "POST" || !name || files) return reply(405, { error: "method_not_allowed" });
    reply(200, widgets.publish(userId, name, await readPublish(req)));
  } catch (err) {
    if (err instanceof ShareError) reply(err.status, { error: err.message });
    else reply(500, { error: "The request failed" });
  }
}
