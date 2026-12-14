import type { Router } from "express";
import { maps, MapService } from "../../maps.js";
import { t } from "../../i18n/index.js";
import { asyncHandler, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** Map cards: provider, static images, tiles and geocoding. */
export function mountMapsRoutes(router: Router, scope: ApiScope): void {
  const { cfg } = scope;
  maps.useGoogle(cfg.googleMapsKey);
  /** Which map the cards draw: one Google static image, or OpenStreetMap tiles. */
  router.get("/map", requireKind("primary"), requireSession, (_req, res) => {
    res.json({ provider: maps.provider });
  });
  /** A Google static map for a map card, proxied like the tiles (see MapService). */
  router.get(
    "/map/static",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (maps.provider !== "google") {
        res.status(404).json({ error: "not_configured" });
        return;
      }
      const request = MapService.staticRequest(req.query);
      if (!request) {
        res.status(400).json({ error: "bad_map" });
        return;
      }
      const image = await maps.staticMap(request).catch(() => null);
      if (!image) {
        res.status(502).json({ error: "map_unavailable" });
        return;
      }
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(image);
    }),
  );
  /** Map tiles for map cards in messages, proxied so the console stays same-origin (see MapService). */
  router.get(
    "/map/tiles/:z/:x/:y",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const [z, x, y] = [req.params.z, req.params.x, req.params.y].map((v) =>
        /^\d{1,7}$/.test(String(v)) ? Number(v) : -1,
      ) as [number, number, number];
      if (!MapService.validTile(z, x, y)) {
        res.status(400).json({ error: "bad_tile" });
        return;
      }
      const tile = await maps.tile(z, x, y).catch(() => null);
      if (!tile) {
        res.status(502).json({ error: "tile_unavailable" });
        return;
      }
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "private, max-age=604800");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(tile);
    }),
  );
  /** Where an address is, for a map card that came without coordinates. */
  router.get(
    "/map/geocode",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (!q || q.length > 200) {
        res.status(400).json({ error: "bad_query", message: t().http.maps.badQuery });
        return;
      }
      try {
        res.setHeader("Cache-Control", "private, max-age=86400");
        res.json({ place: await maps.geocode(q) });
      } catch {
        res.status(502).json({ error: "geocode_unavailable", message: t().http.maps.geocodeFailed });
      }
    }),
  );
}
