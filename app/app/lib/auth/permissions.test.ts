import { describe, expect, it } from "vitest";

import { adminHome, appNav, can, isAdminOnlyPermission, navLeagues, roleLabel, type Actor, type Permission } from "./permissions";

const gyor = { id: 1, slug: "gyor", city: "gyor", name: "Padelpárbaj Győr" };
const debrecen = { id: 2, slug: "debrecen", city: "debrecen", name: "Padelpárbaj Debrecen" };

const actor = (over: Partial<Actor> = {}): Actor => ({
  id: "u1",
  email: "a@example.com",
  name: "A",
  platformRole: "player",
  leagues: [],
  ...over,
});

const player = actor();
const organizer = actor({ leagues: [gyor] });
const superadmin = actor({ platformRole: "superadmin" });

const platformOnly: Permission[] = [
  { kind: "broadcasts.send" },
  { kind: "outbox.manage" },
  { kind: "traffic.view" },
  { kind: "leagues.manage" },
  { kind: "cities.manage" },
  { kind: "users.view" },
  { kind: "users.edit" },
  { kind: "users.delete" },
  { kind: "log.view" },
  { kind: "feedback.view" },
  { kind: "clubs.manage" },
];

describe("permissions", () => {
  it("lets every account into the app, nobody logged out", () => {
    expect(can(player, { kind: "app.enter" })).toBe(true);
    expect(can(null, { kind: "app.enter" })).toBe(false);
  });

  it("lets nobody in when logged out", () => {
    expect(can(null, { kind: "admin.enter" })).toBe(false);
    for (const p of platformOnly) expect(can(null, p)).toBe(false);
  });

  it("keeps a player out of the admin entirely", () => {
    expect(can(player, { kind: "admin.enter" })).toBe(false);
    for (const p of platformOnly) expect(can(player, p)).toBe(false);
    expect(can(player, { kind: "league.manage", league: "gyor" })).toBe(false);
    expect(can(player, { kind: "clubs.manage", city: "gyor" })).toBe(false);
  });

  it("lets a Szervező into the admin, their own league and their city's clubs", () => {
    expect(can(organizer, { kind: "admin.enter" })).toBe(true);
    expect(can(organizer, { kind: "league.manage", league: "gyor" })).toBe(true);
    expect(can(organizer, { kind: "clubs.manage", city: "gyor" })).toBe(true);
  });

  it("keeps a Szervező out of other leagues and cities", () => {
    expect(can(organizer, { kind: "league.manage", league: "debrecen" })).toBe(false);
    expect(can(organizer, { kind: "clubs.manage", city: "debrecen" })).toBe(false);
  });

  it("keeps a Szervező off the Admin pages", () => {
    for (const p of platformOnly) expect(can(organizer, p)).toBe(false);
  });

  it("lets a Szervező of two leagues manage both", () => {
    const both = actor({ leagues: [gyor, debrecen] });
    expect(can(both, { kind: "league.manage", league: "gyor" })).toBe(true);
    expect(can(both, { kind: "league.manage", league: "debrecen" })).toBe(true);
    expect(can(both, { kind: "league.manage", league: "szeged" })).toBe(false);
  });

  it("lets the Admin do everything, also in leagues they don't organize", () => {
    expect(can(superadmin, { kind: "admin.enter" })).toBe(true);
    for (const p of platformOnly) expect(can(superadmin, p)).toBe(true);
    expect(can(superadmin, { kind: "league.manage", league: "debrecen" })).toBe(true);
    expect(can(superadmin, { kind: "clubs.manage", city: "szeged" })).toBe(true);
  });
});

describe("role labels", () => {
  it("names the highest role", () => {
    expect(roleLabel(player)).toBe("Játékos");
    expect(roleLabel(organizer)).toBe("Szervező");
    expect(roleLabel(actor({ platformRole: "superadmin", leagues: [gyor] }))).toBe("Admin");
  });
});

describe("sidebar", () => {
  it("shows the Admin the league section and every Admin page", () => {
    const nav = appNav(superadmin, [gyor, debrecen]);
    expect(nav.map((s) => s.role)).toEqual([undefined, "Szervező", "Admin"]);
    expect(nav.map((s) => s.label)).toEqual(["", "Padelpárbaj Győr", "Platform"]);
    expect(nav[0].items.map((i) => i.to)).toEqual(["/home", "/leagues", "/notifications"]);
    expect(nav[1].items.map((i) => i.to)).toEqual([
      "/admin/leagues/gyor",
      "/admin/leagues/gyor/disputes",
      "/admin/leagues/gyor/players",
      "/admin/leagues/gyor/seasons",
      "/admin/leagues/gyor/mail",
      "/admin/leagues/gyor/settings",
      "/admin/leagues/gyor/help",
    ]);
    expect(nav[2].items.map((i) => i.to)).toEqual([
      "/admin/leagues",
      "/admin/cities",
      "/admin/users",
      "/admin/broadcasts",
      "/admin/outbox",
      "/admin/traffic",
      "/admin/log",
      "/admin/feedback",
    ]);
    expect(adminHome(superadmin)).toBe("/admin/leagues");
  });

  it("includes dynamic running round item and organizer badges when meta is provided (#379, #434, #438)", () => {
    const nav = appNav(superadmin, [gyor], "gyor", {
      radVarCount: 3,
      decisionsCount: 2,
      runningRound: { seasonId: 7, phase: 2 },
    });
    expect(nav[1].items.map((i) => i.label)).toEqual([
      "Áttekintés",
      "Döntések",
      "2. kör",
      "Játékosok",
      "Szezonok",
      "Levelek",
      "Beállítások",
      "Súgó",
    ]);
    expect(nav[1].items[0]!.badge).toBe(3);
    expect(nav[1].items[1]!.badge).toBe(2);
    expect(nav[1].items[2]!.to).toBe("/admin/leagues/gyor/seasons/7/rounds/2");
  });

  it("lets only the Admin edit a player's profile (#301, D156)", () => {
    expect(can(superadmin, { kind: "users.edit" })).toBe(true);
    expect(can(organizer, { kind: "users.edit" })).toBe(false);
    expect(can(player, { kind: "users.edit" })).toBe(false);
  });

  it("follows the league in the URL", () => {
    const nav = appNav(superadmin, [gyor, debrecen], "debrecen");
    expect(nav[1].label).toBe("Padelpárbaj Debrecen");
    expect(nav[1].items.find((i) => i.label === "Beállítások")?.to).toBe("/admin/leagues/debrecen/settings");
  });

  it("offers the Admin every league, a Szervező only their own", () => {
    expect(navLeagues(superadmin, [gyor, debrecen])).toEqual([gyor, debrecen]);
    expect(navLeagues(organizer, [gyor, debrecen])).toEqual([gyor]);
  });

  it("shows a Szervező their league and no Admin section", () => {
    const nav = appNav(organizer, navLeagues(organizer, [gyor, debrecen]));
    expect(nav.map((s) => s.label)).toEqual(["", "Padelpárbaj Győr"]);
    expect(nav[1].items.map((i) => i.label)).toEqual([
      "Áttekintés",
      "Döntések",
      "Játékosok",
      "Szezonok",
      "Levelek",
      "Beállítások",
      "Súgó",
    ]);
    expect(adminHome(organizer)).toBe("/admin/leagues/gyor");
  });

  it("has no Helyettesek page: a temporary substitute needs no approval (#400, D175)", () => {
    expect(appNav(superadmin, [gyor]).flatMap((s) => s.items).some((i) => i.to.endsWith("/substitutes"))).toBe(false);
  });

  it("Viták (#29): the league's Szervező and the Admin, not another league's Szervező or a player", () => {
    const disputes = { kind: "league.manage", league: "gyor" } as const;
    expect(can(organizer, disputes)).toBe(true);
    expect(can(superadmin, disputes)).toBe(true);
    expect(can({ ...organizer, leagues: [debrecen] }, disputes)).toBe(false);
    expect(can({ ...organizer, leagues: [] }, disputes)).toBe(false);
  });

  it("ignores a URL league the Szervező doesn't organize", () => {
    const nav = appNav(organizer, navLeagues(organizer, [gyor, debrecen]), "debrecen");
    expect(nav[1].label).toBe("Padelpárbaj Győr");
  });

  it("shows a player only the app home, Ligáim (#394) and notifications: no Párom, the pair is in Profil (D141)", () => {
    expect(appNav(player, navLeagues(player, [gyor])).map((s) => s.items.map((i) => i.to))).toEqual([["/home", "/leagues", "/notifications"]]);
    expect(adminHome(player)).toBeNull();
  });

  it("distinguishes admin-only permissions from organizer-accessible ones for the 403 page (#343)", () => {
    for (const p of platformOnly) expect(isAdminOnlyPermission(p)).toBe(true);
    expect(isAdminOnlyPermission({ kind: "clubs.manage" })).toBe(true);
    expect(isAdminOnlyPermission({ kind: "clubs.manage", city: "gyor" })).toBe(false);
    expect(isAdminOnlyPermission({ kind: "league.manage", league: "gyor" })).toBe(false);
    expect(isAdminOnlyPermission({ kind: "admin.enter" })).toBe(false);
    expect(isAdminOnlyPermission({ kind: "app.enter" })).toBe(false);
  });
});
