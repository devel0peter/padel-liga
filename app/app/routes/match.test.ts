// /matches/:id (#462): login redirect with returnTo (including verify redirect back
// after first-time code login), access for all four players, redirect for this
// league's Szervező and superadmin to /admin/leagues/:slug/matches/:id, and 404
// for strangers and other-league organizers.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  raw: null as any,
  mails: [] as any[],
  codes: [] as { to: string; code: string }[],
  env: { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", TURNSTILE_SITE_KEY: "" } as Record<string, string>,
}));

vi.mock("cloudflare:workers", () => ({ env: h.env }));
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
  queueLoginCode: async (to: string, code: string) => {
    h.codes.push({ to, code });
  },
}));

const { migratedDatabase } = await import("~/test/sqlite");
const { createSession } = await import("~/lib/auth/session.server");
const G = await import("~/lib/groups.server");
const Match = await import("~/routes/match");
const Login = await import("~/routes/login");

const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const PHASES = ["2026-11-08T23:00:00Z", "2026-11-29T23:00:00Z", "2026-12-20T23:00:00Z", "2027-01-10T23:00:00Z"];
const PUBLISHED = new Date("2026-11-08T08:00:00Z");

async function cookieFor(id: string, role: "player" | "superadmin" = "player", organizes?: number) {
  h.raw
    .prepare("insert into users (id, email, name, sex, consent_at, platform_role) values (?, ?, ?, 'female', 1, ?)")
    .run(id, `${id}@x.hu`, id, role);
  if (organizes) h.raw.prepare("insert into league_admins (league_id, user_id) values (?, ?)").run(organizes, id);
  return (await createSession(id)).split(";")[0];
}

function addPair(id: number, level = "kozephalado") {
  for (const side of ["a", "b"] as const) {
    h.raw
      .prepare("insert into users (id, email, name, sex, level, consent_at) values (?, ?, ?, 'female', ?, 1)")
      .run(`p${id}${side}`, `p${id}${side}@x.hu`, `Játékos ${id}${side.toUpperCase()}`, level);
  }
  h.raw.prepare("insert into pairs (id, league_id, player_a, player_b) values (?, 1, ?, ?)").run(id, `p${id}a`, `p${id}b`);
  h.raw
    .prepare("insert into season_entries (season_id, pair_id, status, joins_phase, decided_at) values (1, ?, 'approved', 1, ?)")
    .run(id, sec("2026-11-06T10:00:00Z") + id);
}

const matchArgs = (id: string, cookie = "") =>
  ({
    request: new Request(`http://localhost/matches/${id}`, {
      headers: cookie ? { Cookie: cookie } : {},
    }),
    params: { id },
    context: {},
  }) as any;

async function outcomeOf(p: Promise<unknown>): Promise<{ status: number; location: string | null }> {
  try {
    await p;
    return { status: 200, location: null };
  } catch (e: any) {
    if (e instanceof Response) return { status: e.status, location: e.headers.get("Location") };
    return { status: e?.init?.status ?? e?.status ?? -1, location: null };
  }
}

let matchId = 0;

beforeEach(async () => {
  h.raw = migratedDatabase();
  h.mails = [];
  h.codes = [];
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

  for (let i = 1; i <= 4; i++) addPair(i);
  await cookieFor("org", "player", 1);
  expect(await G.generateDraft(1, "org")).toEqual({ ok: true });
  expect(await G.publishGroups(1, "org", PUBLISHED)).toEqual({ ok: true });
  matchId = (h.raw.prepare("select id from matches where pair_a = 1 and pair_b = 4").get() as { id: number }).id;
});

describe("/matches/:id access and organizer redirect (#462)", () => {
  it("redirects logged-out visitors to /login?returnTo=/matches/:id and sends them back on verify", async () => {
    const anon = await outcomeOf(Match.loader(matchArgs(String(matchId))));
    expect(anon).toEqual({ status: 302, location: `/login?returnTo=%2Fmatches%2F${matchId}` });

    // Send code and verify with returnTo=/matches/:id for player p1a (who has consent_at=1).
    const sendBody = new URLSearchParams({ email: "p1a@x.hu", returnTo: `/matches/${matchId}`, intent: "send" });
    await Login.action({
      request: new Request("http://localhost/login", { method: "POST", body: sendBody }),
      params: {},
      context: {},
    } as any);
    expect(h.codes).toHaveLength(1);

    const verifyBody = new URLSearchParams({
      email: "p1a@x.hu",
      code: h.codes[0]!.code,
      returnTo: `/matches/${matchId}`,
      intent: "verify",
    });
    let verifyRes: Response | null = null;
    try {
      const out = await Login.action({
        request: new Request("http://localhost/login", { method: "POST", body: verifyBody }),
        params: {},
        context: {},
      } as any);
      if (out instanceof Response) verifyRes = out;
    } catch (e) {
      if (e instanceof Response) verifyRes = e;
    }
    expect(verifyRes?.status).toBe(302);
    expect(verifyRes?.headers.get("Location")).toBe(`/matches/${matchId}`);
  });

  it("loads for all 4 match players, redirects league organizers and superadmin to admin match page, and returns 404 to outsiders", async () => {
    for (const playerId of ["p1a", "p1b", "p4a", "p4b"]) {
      const cookie = (await createSession(playerId)).split(";")[0];
      expect(await outcomeOf(Match.loader(matchArgs(String(matchId), cookie)))).toEqual({ status: 200, location: null });
    }

    const orgCookie = (await createSession("org")).split(";")[0];
    const adminCookie = await cookieFor("adm", "superadmin");
    expect(await outcomeOf(Match.loader(matchArgs(String(matchId), orgCookie)))).toEqual({
      status: 302,
      location: `/admin/leagues/gyor/matches/${matchId}`,
    });
    expect(await outcomeOf(Match.loader(matchArgs(String(matchId), adminCookie)))).toEqual({
      status: 302,
      location: `/admin/leagues/gyor/matches/${matchId}`,
    });

    // Unrelated player in same league and organizer of another league both get 404.
    const bystanderCookie = (await createSession("p2a")).split(";")[0];
    const otherOrgCookie = await cookieFor("org2", "player", 2);
    expect(await outcomeOf(Match.loader(matchArgs(String(matchId), bystanderCookie)))).toEqual({ status: 404, location: null });
    expect(await outcomeOf(Match.loader(matchArgs(String(matchId), otherOrgCookie)))).toEqual({ status: 404, location: null });
  });
});
