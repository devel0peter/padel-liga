// /admin/leagues/:league/seasons/:season/rounds/:round (#459): manual missing
// result reminder loader state, single & bulk trigger, 6h cooldown error +
// dedup, audit entry, and 403 enforcement for players / other organizers.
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

const { migratedDatabase } = await import("~/test/sqlite");
const { settleBackground } = await import("~/test/background");
const { createSession } = await import("~/lib/auth/session.server");
const { budapestTime } = await import("@padel-liga/rules");
const G = await import("~/lib/groups.server");
const M = await import("~/lib/matches.server");
const AdminRound = await import("~/routes/admin.round");

const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const at = (day: string, hour: number, minute = 0) => budapestTime(day, hour, minute);
const hour = (starts: Date[]) => starts.map((s) => ({ start: s, end: new Date(s.getTime() + 3_600_000) }));
const PHASES = ["2026-11-08T23:00:00Z", "2026-11-29T23:00:00Z", "2026-12-20T23:00:00Z", "2027-01-10T23:00:00Z"];
const PUBLISHED = new Date("2026-11-08T08:00:00Z");

async function cookieFor(id: string, role: "player" | "superadmin", organizes?: number) {
  h.raw
    .prepare("insert into users (id, email, name, sex, consent_at, platform_role) values (?, ?, ?, 'female', 1, ?)")
    .run(id, `${id}@x.hu`, id, role);
  if (organizes) h.raw.prepare("insert into league_admins (league_id, user_id) values (?, ?)").run(organizes, id);
  return (await createSession(id)).split(";")[0];
}

function addPair(id: number, level = "kozephalado") {
  for (const side of ["a", "b"] as const) {
    h.raw
      .prepare("insert into users (id, email, name, level, consent_at) values (?, ?, ?, ?, 1)")
      .run(`p${id}${side}`, `p${id}${side}@x.hu`, `Játékos ${id}${side.toUpperCase()}`, level);
  }
  h.raw.prepare("insert into pairs (id, league_id, player_a, player_b) values (?, 1, ?, ?)").run(id, `p${id}a`, `p${id}b`);
  h.raw
    .prepare("insert into season_entries (season_id, pair_id, status, joins_phase, decided_at) values (1, ?, 'approved', 1, ?)")
    .run(id, sec("2026-11-06T10:00:00Z") + id);
}

const args = (cookie = "", init: RequestInit = {}) =>
  ({
    request: new Request("http://localhost/admin/leagues/gyor/seasons/1/rounds/1", {
      ...init,
      headers: cookie ? { Cookie: cookie } : {},
    }),
    params: { league: "gyor", season: "1", round: "1" },
    context: {},
  }) as any;

const post = (cookie: string, fields: Record<string, string>) =>
  AdminRound.action(args(cookie, { method: "POST", body: new URLSearchParams(fields) }));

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

let orgCookie = "";
let adminCookie = "";
let playerCookie = "";
let otherOrgCookie = "";
let id14 = 0;
let id23 = 0;

beforeEach(async () => {
  h.raw = migratedDatabase();
  h.mails = [];
  h.raw.exec("insert or replace into cities (slug, name, listed) values ('gyor', 'Győr', 1), ('deb', 'Debrecen', 1)");
  h.raw.exec("insert into leagues (id, city, slug, name) values (1, 'gyor', 'gyor', 'Padelpárbaj Győr'), (2, 'deb', 'deb', 'Padelpárbaj Debrecen')");
  h.raw
    .prepare("insert into seasons (id, league_id, name, registration_opens_at, registration_closes_at, first_phase_start) values (1, 1, 'Tél', ?, ?, '2026-11-09')")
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

  for (let i = 1; i <= 4; i++) addPair(i);
  expect(await G.generateDraft(1, "org")).toEqual({ ok: true });
  expect(await G.publishGroups(1, "org", PUBLISHED)).toEqual({ ok: true });

  id14 = matchOf(1, 4);
  id23 = matchOf(2, 3);
  const slots = [at("2026-11-12", 18), at("2026-11-13", 19), at("2026-11-14", 10)];
  expect(await M.matchStep("p1a", id14, { kind: "propose", ranges: hour(slots), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
  expect(await M.matchStep("p4a", id14, { kind: "accept", slot: slots[0]! }, at("2026-11-10", 12))).toMatchObject({ ok: true });
  expect(await M.matchStep("p2a", id23, { kind: "propose", ranges: hour(slots), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
  expect(await M.matchStep("p3a", id23, { kind: "accept", slot: slots[0]! }, at("2026-11-10", 12))).toMatchObject({ ok: true });

  h.raw.exec("delete from notifications");
  h.raw.exec("delete from email_messages");
  h.mails = [];
});

describe("admin.round manual result reminders (#459)", () => {
  it("enforces 403 for players and other-league organizers on manual reminder action", async () => {
    expect(await status(post(playerCookie, { intent: "remind-missing-results" }))).toBe(403);
    expect(await status(post(otherOrgCookie, { intent: "remind-missing-results" }))).toBe(403);
    expect(await status(AdminRound.loader(args(playerCookie)))).toBe(403);
    expect(await status(AdminRound.loader(args(otherOrgCookie)))).toBe(403);
    expect(await status(AdminRound.loader(args()))).toBe(302);
  });

  it("exposes loader state and supports single + bulk reminders, 6h cooldown error + dedup, and audit logging", async () => {
    vi.useFakeTimers({ now: at("2026-11-13", 9), toFake: ["Date"] });
    try {
      const initial = (await AdminRound.loader(args(orgCookie))) as any;
      expect(initial.manualReminder.beforeResolution).toBe(true);
      expect(initial.manualReminder.eligibleMatchIds.slice().sort((a: number, b: number) => a - b)).toEqual([id14, id23].sort((a, b) => a - b));
      expect(initial.manualReminder.recipientCount).toBe(8);
      expect(initial.manualReminder.lastSentAt).toBeNull();

      // Single-match reminder
      const single = (await post(orgCookie, { intent: "remind-missing-results", matchId: String(id14) })) as any;
      expect(single.notice).toBeTruthy();
      await settleBackground();

      expect(h.raw.prepare("select user_id from notifications where kind = 'match_result_reminder'").all()).toHaveLength(4);
      expect(h.raw.prepare("select user_id from notifications where kind = 'match_result_reminder' and push_due_at is not null").all()).toHaveLength(4);
      expect(h.raw.prepare("select to_email from email_messages where kind = 'match_result_reminder'").all()).toHaveLength(4);
      expect(h.raw.prepare("select target from audit_log where action = 'match.result_reminder'").all()).toEqual([{ target: `match:${id14}` }]);

      // Immediate retry on the same match -> returns { error }, no duplicates.
      const singleRetry = (await post(orgCookie, { intent: "remind-missing-results", matchId: String(id14) })) as any;
      expect(singleRetry.error).toBeTruthy();
      expect(h.raw.prepare("select user_id from notifications where kind = 'match_result_reminder'").all()).toHaveLength(4);

      // Loader now shows only id23 eligible and id14 with lastSentAt.
      const mid = (await AdminRound.loader(args(adminCookie))) as any;
      expect(mid.manualReminder.eligibleMatchIds).toEqual([id23]);
      expect(mid.manualReminder.recipientCount).toBe(4);
      expect(mid.manualReminder.byMatch[id14].lastSentAt).toBeTruthy();

      // Bulk send by superadmin sends remaining eligible match id23.
      const bulk = (await post(adminCookie, { intent: "remind-missing-results" })) as any;
      expect(bulk.notice).toBeTruthy();
      await settleBackground();

      expect(h.raw.prepare("select user_id from notifications where kind = 'match_result_reminder'").all()).toHaveLength(8);
      expect(h.raw.prepare("select to_email from email_messages where kind = 'match_result_reminder'").all()).toHaveLength(8);
      expect(h.raw.prepare("select target from audit_log where action = 'match.result_reminder' order by id").all()).toEqual([
        { target: `match:${id14}` },
        { target: "season:1" },
      ]);

      // Second bulk call within 6h returns { error } and writes no extra rows.
      const bulkRetry = (await post(orgCookie, { intent: "remind-missing-results" })) as any;
      expect(bulkRetry.error).toBeTruthy();
      expect(h.raw.prepare("select user_id from notifications where kind = 'match_result_reminder'").all()).toHaveLength(8);
      expect(h.raw.prepare("select to_email from email_messages where kind = 'match_result_reminder'").all()).toHaveLength(8);
    } finally {
      vi.useRealTimers();
    }
  });
});
