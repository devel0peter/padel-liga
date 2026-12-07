// App version resolution and CHANGELOG sync (#311, D194).
import { describe, expect, it } from "vitest";

import { NON_RELEASE_VERSION, resolveAppVersion } from "./app-version";

const { readFileSync } = await import(/* @vite-ignore */ `node:${"fs"}`);

describe("app version (#311)", () => {
  it("resolves SemVer in production builds and 'dev' elsewhere", () => {
    expect(resolveAppVersion({ command: "serve", pkgVersion: "1.0.0" })).toBe(NON_RELEASE_VERSION);
    expect(resolveAppVersion({ command: "build", pkgVersion: "1.0.0" })).toBe("1.0.0");
    expect(resolveAppVersion({ command: "build", pkgVersion: " 1.2.3-beta.1 " })).toBe("1.2.3-beta.1");
    expect(resolveAppVersion({ command: "build", pkgVersion: "" })).toBe(NON_RELEASE_VERSION);
    expect(resolveAppVersion({ command: "build", pkgVersion: "abc1234" })).toBe(NON_RELEASE_VERSION);
  });

  it("keeps root package.json version as valid SemVer synced with CHANGELOG.md top entry", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version?: string };
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);

    const changelog = readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8");
    const match = /^##\s+(\d+\.\d+\.\d+)\s+[–-]\s+\d{4}-\d{2}-\d{2}/m.exec(changelog);
    expect(match?.[1]).toBe(pkg.version);
  });
});
