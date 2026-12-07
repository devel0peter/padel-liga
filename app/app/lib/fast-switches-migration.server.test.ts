// Migration 0075 (#463): existing leagues get fast_switches = 0 so every
// round switch runs 1-up/1-down by default, including season 1 round 1.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ raw: null as any }));
vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("~/db/client.server", async () => (await import("~/test/sqlite")).mockClient(h));
vi.mock("~/lib/email/outbox.server", () => ({
  queueGroupsPublished: async () => {},
  queueStrikeWarnings: async () => {},
  queuePartnerChangeEmail: async () => {},
}));

const { applyMigrations, migratedDatabase } = await import("~/test/sqlite");
const G = await import("~/lib/groups.server");
const L = await import("~/lib/leagues.server");
const R = await import("~/lib/round-switch.server");

const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const migrate = () => applyMigrations(h.raw, (f) => f >= "0075" && f < "0076");

beforeEach(() => {
  h.raw = migratedDatabase("0075");
  h.raw.exec("insert or replace into cities (slug, name, listed) values ('gyor', 'Győr', 1)");
  h.raw.exec("insert into leagues (id, city, slug, name, fast_switches) values (1, 'gyor', 'gyor', 'Győr', 1), (2, 'gyor', 'gyor2', 'Győr 2', 2)");
});

describe("migration 0075: leagues.fast_switches = 0 (#463)", () => {
  it("sets fast_switches = 0 for all existing leagues and is idempotent", () => {
    migrate();
    expect(h.raw.prepare("select id, fast_switches from leagues order by id").all()).toEqual([
      { id: 1, fast_switches: 0 },
      { id: 2, fast_switches: 0 },
    ]);
    migrate();
    expect(h.raw.prepare("select id, fast_switches from leagues order by id").all()).toEqual([
      { id: 1, fast_switches: 0 },
      { id: 2, fast_switches: 0 },
    ]);
  });

  it("causes season 1 round 1 switch and newly created leagues to use 1-up/1-down (fast = false)", async () => {
    migrate();
    h.raw.exec("insert into users (id, email, name, level, consent_at) values ('o', 'o@x.hu', 'Org', 'versenyzo', 1)");
    await L.createLeague({ city: "gyor", slug: "uj", name: "Új liga" }, "o");
    expect(h.raw.prepare("select fast_switches from leagues where slug = 'uj'").get()).toEqual({ fast_switches: 0 });

    const start = sec("2026-11-08T23:00:00Z");
    h.raw
      .prepare("insert into seasons (id, league_id, name, registration_opens_at, registration_closes_at, first_phase_start) values (1, 1, 'Tél', ?, ?, '2026-11-09')")
      .run(sec("2026-11-01T23:00:00Z"), sec("2026-11-05T22:59:00Z"));
    for (let n = 1; n <= 4; n++) {
      h.raw
        .prepare("insert into season_phases (season_id, number, starts_at, deadline, set_games) values (1, ?, ?, ?, 4)")
        .run(n, start + (n - 1) * 21 * 86400, start + n * 21 * 86400 - 60);
    }
    for (let id = 1; id <= 8; id++) {
      h.raw
        .prepare("insert into users (id, email, name, level, consent_at) values (?, ?, ?, 'halado', 1), (?, ?, ?, 'halado', 1)")
        .run(`p${id}a`, `p${id}a@x.hu`, `P${id}A`, `p${id}b`, `p${id}b@x.hu`, `P${id}B`);
      h.raw.prepare("insert into pairs (id, league_id, player_a, player_b) values (?, 1, ?, ?)").run(id, `p${id}a`, `p${id}b`);
      h.raw.prepare("insert into season_entries (season_id, pair_id, status, joins_phase, decided_at) values (1, ?, 'approved', 1, ?)").run(id, start - 100 + id);
    }
    await G.generateDraft(1, "o");
    await G.publishGroups(1, "o", new Date("2026-11-08T10:00:00Z"));
    for (const m of h.raw.prepare("select id, pair_a, pair_b from matches").all() as { id: number; pair_a: number; pair_b: number }[]) {
      const outcome = JSON.stringify({ kind: "played", score: { sets: m.pair_a < m.pair_b ? [[4, 1], [4, 1]] : [[1, 4], [1, 4]] } });
      h.raw.prepare("update matches set status = 'final', outcome = ? where id = ?").run(outcome, m.id);
    }
    const s = (await R.roundSwitch(1, 2, new Date("2026-11-30T06:00:00Z")))!;
    expect(s.fast).toBe(false);
    expect(s.draft.map((g) => g.map((p) => p.pairId))).toEqual([
      [1, 2, 3, 5],
      [4, 6, 7, 8],
    ]);
  });
});
