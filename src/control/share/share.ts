/**
 * Public share pages: sharepages.
 *
 * The sandbox `pa-share` CLI publishes a page directory to the member gateway
 * with its runtime's own share token; the control plane keeps a snapshot on the
 * host and serves it unauthenticated on the workspace origin at
 * `/u/<username>/share/<name>/`. Serving never touches the sandbox, so public
 * traffic cannot load or reach it, and every response runs in a CSP sandbox:
 * the page gets an opaque origin, so it can neither read the workspace session
 * nor make credentialed same-origin calls to the workspace.
 *
 * A page can keep data in tables of its own (sharepages.ts): visitors reach them
 * at `/u/<username>/share/<name>/.data/...` (no cookies; CORS open, since the
 * page's origin is opaque), the owner through an owner link's token, the
 * account's sandbox through the same share channel it publishes with.
 *
 * The owner can also let other people's agents maintain a page: each collaborator
 * token works on `/u/<username>/share/<name>/.api/...`, which describes the page
 * and how to work on it (a prompt, with the page's `AGENTS.md` guide), hands out
 * its files, takes a new version and reads and writes its data. A collaborator
 * publishes only on top of the version it pulled, so nobody's change is lost.
 *
 * Visitors may sign in to a page with their account here: `.auth/sign-in` sends them
 * to the console's origin, which asks them once per page and comes back with a visitor
 * token in the fragment (sharepages.ts). With it the page's script reads and writes the
 * tables kept for signed-in visitors and asks `.ai` for answers from the visitor's own
 * AI (sharepageAi.ts), shaped by the prompts the page ships in `prompts/<name>.md`, and
 * `.decide` for Jev's choice among options the page lists (decision.ts), recorded against them.
 */

// The pieces live in `store/`: `model.ts` (names, limits, shapes), `pageFiles.ts` (pages on disk and
// their history), `tables.ts`, `collaborators.ts`, `visitors.ts`, `sandboxApi.ts`, `publicPages.ts`
// and `store.ts`, which ties them into `ShareStore`. Import from here.

export { ShareStore } from "./store/store.js";
export {
  CONTENT_TYPES,
  COVER_MAX_BYTES,
  GUIDE,
  HISTORY_LIMITS,
  PROMPT_NAME,
  SHARE_LIMITS,
  SHARE_NAME,
  ShareError,
  coverType,
  safeSegments,
} from "./store/model.js";
export type { PageVersion, PublishInput, ShareFile, SharePage } from "./store/model.js";
export { pageReturn, readJson } from "./store/http.js";
export { aiInput, parseJsonAnswer } from "./store/aiInput.js";
