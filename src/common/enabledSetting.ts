/** A three-way switch read from config: force a feature on, force it off, or let the process decide. */
export type EnabledSetting = "auto" | "on" | "off";

/**
 * Parse a config switch. Case and surrounding space are ignored. Empty input and any
 * value it does not recognise are "auto": a typo must never force a feature on or off.
 */
export function parseEnabledSetting(raw: string | null | undefined): EnabledSetting {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "0" || value === "false" || value === "no" || value === "off") return "off";
  if (value === "1" || value === "true" || value === "yes" || value === "on") return "on";
  return "auto";
}
