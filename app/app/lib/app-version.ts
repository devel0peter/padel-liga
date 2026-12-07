// The app version shown in the UI and stored with feedback (spec 19, #311, D194):
// SemVer from the repo root package.json in production builds (`vite build`),
// and "dev" in non-production environments (local dev, E2E, unit tests).
declare const __APP_VERSION__: string | undefined;

export const NON_RELEASE_VERSION = "dev";

export function resolveAppVersion(input: { command: "serve" | "build"; pkgVersion?: string | null }): string {
  if (input.command !== "build") return NON_RELEASE_VERSION;
  const v = input.pkgVersion?.trim() ?? "";
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(v) ? v : NON_RELEASE_VERSION;
}

export const APP_VERSION: string =
  typeof __APP_VERSION__ === "string" && __APP_VERSION__ ? __APP_VERSION__ : NON_RELEASE_VERSION;
