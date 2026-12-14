import { zh, type Messages } from "./locales/zh";
import { en } from "./locales/en";
import { es } from "./locales/es";
import { zhTW } from "./locales/zh-TW";
import { ja } from "./locales/ja";

/**
 * Every word the console shows lives in `locales/<language>/`, one file per
 * area, never in a component. A message is a string, or a function when it
 * takes values (so each language words counts and order its own way); the
 * Chinese files define the shape and every other language must match it
 * exactly, which the type checker enforces.
 *
 * The language is chosen once at load: switching stores the choice and
 * reloads, so no component needs to re-render on a language change and plain
 * modules can use `t` too. Until a language is chosen on the settings page the
 * console follows the browser's (or the phone's) languages: the first one it
 * speaks, English when it speaks none of them.
 */
export const LOCALES = { "zh-CN": zh, en, es, "zh-TW": zhTW, ja } satisfies Record<string, Messages>;
export type Locale = keyof typeof LOCALES;

const STORAGE_KEY = "pa.locale";
const DEFAULT_LOCALE: Locale = "zh-CN";

function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && Object.hasOwn(LOCALES, value);
}

/** The console language closest to a BCP 47 tag such as "es-ES" or "zh-Hant-HK", if any. */
export function matchLocale(tag: string): Locale | null {
  const lower = tag.toLowerCase();
  if (lower === "zh" || lower.startsWith("zh-")) return /^zh-(hant|tw|hk|mo)\b/.test(lower) ? "zh-TW" : "zh-CN";
  if (lower === "en" || lower.startsWith("en-")) return "en";
  if (lower === "es" || lower.startsWith("es-")) return "es";
  if (lower === "ja" || lower.startsWith("ja-")) return "ja";
  return null;
}

/** The first of the system's preferred languages the console speaks; English when it speaks none. */
export function systemLocale(tags: readonly string[]): Locale {
  for (const tag of tags) {
    const match = matchLocale(tag);
    if (match) return match;
  }
  return "en";
}

function initialLocale(): { locale: Locale; chosen: boolean } {
  // Outside a browser (unit tests) there is no stored choice.
  if (typeof document === "undefined") return { locale: DEFAULT_LOCALE, chosen: false };
  try {
    const value = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (isLocale(value)) return { locale: value, chosen: true };
  } catch {
    /* private mode: no stored choice */
  }
  const nav = globalThis.navigator;
  return {
    locale: systemLocale(nav?.languages?.length ? nav.languages : nav?.language ? [nav.language] : []),
    chosen: false,
  };
}

const initial = initialLocale();
export const locale: Locale = initial.locale;
/** Whether this console's language was picked on the settings page rather than taken from the system. */
export const localeChosen: boolean = initial.chosen;

/** The messages of the current language. */
export const t: Messages = LOCALES[locale];

const SYNCED_KEY = "pa.locale.synced";
/** Whether this console has already told the account its language (it does so once). */
export function localeSynced(): boolean {
  try {
    return globalThis.localStorage?.getItem(SYNCED_KEY) === "1";
  } catch {
    return false;
  }
}
export function markLocaleSynced(): void {
  try {
    localStorage.setItem(SYNCED_KEY, "1");
  } catch {
    /* private mode: the control plane still takes it only once */
  }
}

/** Store a language and reload into it. */
export function setLocale(next: Locale): void {
  if (next === locale) return;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* private mode: nothing to remember */
  }
  location.reload();
}

export type { Messages };
