// Dedicated Körváltás route (/admin/leagues/:league/seasons/:season/rounds/:round/switch, #464):
// authorization, invalid params, preview/draft/published states, leaving/new pairs,
// division grouping, movement reasons, and generate/move/publish actions.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ raw: null as any, mails: [] as any[] }));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("~/db/client.server", async () => (await import("~/test/sqlite")).mockClient(h));
vi.mock("~/lib/background.server", () => import("~/test/background"));
vi.mock("~/lib/email/send.server", () => ({
  MAX_BATCH: 100,
  relayConfigured: () => false,
  sendEmails: async (emails: any[]) => {
    h.mails.push(...emails);
    return emails.map((_, i) => ({ ok: true, id: `id-${i}` }));
  },
}));
vi.mock("~/lib/email/outbox.server", async (original) => ({
  ...(await original<typeof import("~/lib/email/outbox.server")>()),
  queueGroupsPublished: async (messages: any[]) => h.mails.push(...messages),
  queueStrikeWarnings: async () => {},
  queuePartnerChangeEmail: async () => {},
}));

const { migratedDatabase } = await import("~/test/sqlite");
const { createSession } = await import("~/lib/auth/session.server");
const G = await import("~/lib/groups.server");
const Switch = await import("~/routes/admin.round-switch");

const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
// Phase 1: 9 Nov – 29 Nov 2026; phase 2: 30 Nov – 20 Dec 2026.
const PHASES = ["2026-11-08T23:00:00Z", "2026-11-29T23:00:00Z", "2026-12-20T23:00:00Z", "2027-01-10T23:00:00Z"];
const PUBLISHED = new Date("2026-11-08T08:00:00Z");

async function cookieFor(id: string, role: "player" | "superadmin", organizes?: number) {
  h.raw
    .prepare("insert into users (id, email, name, sex, consent_at, platform_role) values (?, ?, ?, 'female', 1, ?)")
    .run(id, `${id}@x.hu`, id, role);
  if (organizes) h.raw.prepare("insert into league_admins (league_id, user_id) values (?, ?)").run(organizes, id);
  return (await createSession(id)).split(";")[0];
}

function addPair(id: number, levelA: string, levelB: string, joinsPhase = 1) {
  for (const [side, level] of [
    ["a", levelA],
    ["b", levelB],
  ] as const) {
    h.raw
      .prepare("insert into users (id, email, name, level, consent_at) values (?, ?, ?, ?, 1)")
      .run(`p${id}${side}`, `p${id}${side}@x.hu`, `Játékos ${id}${side.toUpperCase()}`, level);
  }
  h.raw.prepare("insert into pairs (id, league_id, player_a, player_b) values (?, 1, ?, ?)").run(id, `p${id}a`, `p${id}b`);
  h.raw
    .prepare("insert into season_entries (season_id, pair_id, status, joins_phase, decided_at) values (1, ?, 'approved', ?, ?)")
    .run(id, joinsPhase, sec("2026-11-06T10:00:00Z") + id);
}

const args = (round: string, cookie = "", init: RequestInit = {}, league = "gyor", season = "1") =>
  ({
    request: new Request(`http://localhost/admin/leagues/${league}/seasons/${season}/rounds/${round}/switch`, {
      ...init,
      headers: cookie ? { Cookie: cookie } : {},
    }),
    params: { league, season, round },
    context: {},
  }) as any;

const post = (round: string, cookie: string, fields: Record<string, string>) =>
  Switch.action(args(round, cookie, { method: "POST", body: new URLSearchParams(fields) }));

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e: any) {
    if (e instanceof Response) return e.status;
    return e?.init?.status ?? e?.status ?? -1;
  }
}

const matchOf = (a: number, b: number) =>
  (h.raw.prepare("select id from matches where (pair_a = ? and pair_b = ?) or (pair_a = ? and pair_b = ?)").get(a, b, b, a) as { id: number }).id;

function finishAll(except: number[] = []) {
  for (const m of h.raw.prepare("select id, pair_a, pair_b from matches").all() as { id: number; pair_a: number; pair_b: number }[]) {
    if (!except.includes(m.id)) {
      const outcome = JSON.stringify({ kind: "played", score: { sets: m.pair_a < m.pair_b ? [[4, 1], [4, 1]] : [[1, 4], [1, 4]] } });
      h.raw.prepare("update matches set status = 'final', outcome = ? where id = ?").run(outcome, m.id);
    }
  }
}

let orgCookie = "";
let adminCookie = "";
let playerCookie = "";
let otherOrgCookie = "";

beforeEach(async () => {
  h.raw = migratedDatabase();
  h.mails = [];
  h.raw.exec("insert or replace into cities (slug, name, listed) values ('gyor', 'Győr', 1), ('deb', 'Debrecen', 1)");
  h.raw.exec("insert into leagues (id, city, slug, name, fast_switches) values (1, 'gyor', 'gyor', 'Padelpárbaj Győr', 0), (2, 'deb', 'deb', 'Padelpárbaj Debrecen', 0)");
  h.raw
    .prepare(
      "insert into seasons (id, league_id, name, registration_opens_at, registration_closes_at, first_phase_start) values (1, 1, 'Tél', ?, ?, '2026-11-09')",
    )
    .run(sec("2026-11-01T23:00:00Z"), sec("2026-11-05T22:59:00Z"));
  PHASES.forEach((start, i) =>
    h.raw
      .prepare("insert into season_phases (season_id, number, starts_at, deadline, set_games) values (1, ?, ?, ?, 4)")
      .run(i + 1, sec(start), sec(start) + 21 * 86400 - 60),
  );

  orgCookie = await cookieFor("org", "player", 1);
  adminCookie = await cookieFor("adm", "superadmin");
  playerCookie = await cookieFor("ply", "player");
  otherOrgCookie = await cookieFor("org2", "player", 2);

  // 12 pairs -> 3 groups of 4: Bronz (1), Réz (2), Rookie (3).
  for (let i = 1; i <= 4; i++) addPair(i, "versenyzo", "versenyzo");
  for (let i = 5; i <= 8; i++) addPair(i, "kozephalado", "kozephalado");
  for (let i = 9; i <= 12; i++) addPair(i, "kezdo", "kezdo");

  expect(await G.generateDraft(1, "org")).toEqual({ ok: true });
  expect(await G.publishGroups(1, "org", PUBLISHED)).toEqual({ ok: true });
});

describe("admin.round-switch route (#464)", () => {
  it("enforces league.manage authorization and rejects invalid :round / :season / :league with 404", async () => {
    // Anon -> redirect to /login
    expect(await status(Switch.loader(args("2")))).toBe(302);
    // Player and other-league organizer -> 403
    expect(await status(Switch.loader(args("2", playerCookie)))).toBe(403);
    expect(await status(Switch.loader(args("2", otherOrgCookie)))).toBe(403);
    // League organizer and superadmin -> 200
    expect(await status(Switch.loader(args("2", orgCookie)))).toBe(200);
    expect(await status(Switch.loader(args("2", adminCookie)))).toBe(200);

    // Invalid params -> 404
    for (const bad of ["1", "0", "-1", "5", "abc"]) {
      expect(await status(Switch.loader(args(bad, orgCookie)))).toBe(404);
    }
    expect(await status(Switch.loader(args("2", orgCookie, {}, "nincs")))).toBe(404);
    expect(await status(Switch.loader(args("2", orgCookie, {}, "gyor", "999")))).toBe(404);
  });

  it("shows live preview with leaving pairs, new pairs with levels & target division, division grouping, and structured reasons while round 1 runs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
    try {
      // Pair 5 (group 2) leaves -> hole in group 2 filled by pótfeljutás (pair 10 from group 3).
      h.raw.exec("update season_entries set opt_out_phase = 1, opted_out_by = 'p5a' where pair_id = 5");
      // New pair 13 joins in phase 2 (kezdo/kezdo = 1000 -> rookie bottom).
      addPair(13, "kezdo", "kezdo", 2);

      const data = (await Switch.loader(args("2", orgCookie))) as any;
      expect(data.mode).toBe("preview");
      expect(data.ruleLabel).toBe("1 fel / 1 le");
      expect(data.endingGroupCount).toBe(3);
      expect(data.undecided).toBeGreaterThan(0);

      // Leaving pair & new pair are both surfaced and contain no email addresses.
      expect(data.leaving).toHaveLength(1);
      expect(data.leaving[0]).toMatchObject({ id: 5, reason: "nem folytatja" });
      expect(data.incoming).toHaveLength(1);
      expect(data.incoming[0]).toMatchObject({ id: 13, levels: "Kezdő / Kezdő", targetDivision: "rookie", targetDivisionName: "Rookie" });
      expect(JSON.stringify(data)).not.toContain("@x.hu");

      // Division headers/assignments and structured reasons (extra_promoted for pair 10, new for 13).
      expect(data.groups.map((g: any) => g.division)).toEqual(["bronz", "rez", "rookie"]);
      const pair10 = data.groups.flatMap((g: any) => g.pairs).find((p: any) => p.id === 10);
      expect(pair10.move).toMatchObject({ tone: "up", reasonKind: "extra_promoted", reasonLabel: "Pótfeljutás" });
      const pair13 = data.groups.flatMap((g: any) => g.pairs).find((p: any) => p.id === 13);
      expect(pair13.move).toMatchObject({ tone: "new", reasonKind: "new", originText: "Új pár" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles draft creation, manual moves, recompute, dispute blocking, publishing, and published state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T13:00:00Z"));
    try {
      const m = matchOf(9, 10);
      finishAll([m]);
      h.raw.prepare("update matches set status = 'disputed' where id = ?").run(m);

      // Ready, no stored draft yet -> mode: draft with hasStoredDraft: false
      const before = (await Switch.loader(args("2", orgCookie))) as any;
      expect(before.mode).toBe("draft");
      expect(before.hasStoredDraft).toBe(false);
      expect(before.disputes).toHaveLength(1);

      // Generate draft
      const gen = await post("2", orgCookie, { intent: "generate" });
      expect(gen.notice).toContain("Újraszámoltuk");

      const afterGen = (await Switch.loader(args("2", orgCookie))) as any;
      expect(afterGen.mode).toBe("draft");
      expect(afterGen.hasStoredDraft).toBe(true);
      expect(afterGen.blocker).toBeTruthy();

      // Move a pair manually -> marked as Kézzel áthelyezve
      const movedPairId = afterGen.groups[0].pairs[0].id;
      await post("2", orgCookie, { intent: "move", pair: String(movedPairId), group: "2" });
      const afterMove = (await Switch.loader(args("2", orgCookie))) as any;
      const movedRow = afterMove.groups[1].pairs.find((p: any) => p.id === movedPairId);
      expect(movedRow.move.reasonLabel).toBe("Kézzel áthelyezve");

      // Publish blocked by open dispute
      const pubBlocked = await post("2", orgCookie, { intent: "publish" });
      expect(pubBlocked.error).toBeTruthy();

      // Settle dispute -> recompute -> publish succeeds -> mode becomes published
      const outcome = JSON.stringify({ kind: "played", score: { sets: [[4, 1], [4, 1]] } });
      h.raw.prepare("update matches set status = 'final', outcome = ? where id = ?").run(outcome, m);
      await post("2", orgCookie, { intent: "generate" });
      const pubOk = await post("2", orgCookie, { intent: "publish" });
      expect(pubOk.notice).toContain("Közzétetted");

      const published = (await Switch.loader(args("2", orgCookie))) as any;
      expect(published.mode).toBe("published");
      expect(published.groupCount).toBe(3);
      expect(published.playersCount).toBe(24);
    } finally {
      vi.useRealTimers();
    }
  });
});
