// match-reminders.server.ts on a real SQLite with every migration applied
// (~/test/sqlite): the digest reminders, the daily digest and "holnap meccs"
// (#31). The real outbox queues the emails (email switch, suppressions); the
// sender is stubbed, nothing leaves the process.
import { budapestTime } from "@padel-liga/rules";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ raw: null as any, sent: [] as any[] }));

// No VAPID keys: notifications are stored, not pushed.
vi.mock("cloudflare:workers", () => ({ env: { EMAIL_DAILY_LIMIT: "100" } }));
vi.mock("~/db/client.server", async () => (await import("~/test/sqlite")).mockClient(h));
vi.mock("~/lib/background.server", () => import("~/test/background"));
vi.mock("~/lib/email/send.server", () => ({
  MAX_BATCH: 100,
  relayConfigured: () => false,
  sendEmails: async (emails: any[]) => {
    h.sent.push(...emails);
    return emails.map((_, i) => ({ ok: true, id: `id-${i}` }));
  },
}));
vi.mock("~/lib/cities.server", () => ({ listCities: async () => [{ slug: "gyor", name: "Győr" }] }));

const { migratedDatabase } = await import("~/test/sqlite");
const { settleBackground } = await import("~/test/background");
const G = await import("~/lib/groups.server");
const M = await import("~/lib/matches.server");
const R = await import("~/lib/match-reminders.server");
const O = await import("~/lib/email/outbox.server");
const { RunBudget } = await import("~/lib/run-usage");

const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const at = (day: string, hour: number, minute = 0) => budapestTime(day, hour, minute);
// Starts as ranges one match long (D144): the start is the only choice.
const hour = (starts: Date[]) => starts.map((s) => ({ start: s, end: new Date(s.getTime() + 3_600_000) }));

// Phase 1: Mon 9 – Sun 29 Nov 2026. One group of 4 pairs; by seed 1, 2, 3, 4.
// Week 1: 1–4 and 2–3; week 2: 1–3 and 2–4; week 3: 1–2 and 3–4.
const PHASES = ["2026-11-08T23:00:00Z", "2026-11-29T23:00:00Z", "2027-01-03T23:00:00Z", "2027-01-24T23:00:00Z"];
const LEVELS = ["versenyzo", "halado", "kozephalado", "kezdo"];

async function freshDb() {
  R.forgetMorningDone();
  h.raw = migratedDatabase();
  h.raw.exec(`insert or replace into cities (slug, name, listed) values ('gyor', 'Győr', 1)`);
  h.raw.exec(`insert into clubs (id, slug, city, name, active) values (1, 'ace', 'gyor', 'Ace Padel', 1)`);
  h.raw.exec(`insert into leagues (id, city, slug, name) values (1, 'gyor', 'gyor', 'Padelpárbaj Győr')`);
  h.raw
    .prepare(
      "insert into seasons (id, league_id, name, registration_opens_at, registration_closes_at, first_phase_start) values (1, 1, '2026/27 tél', ?, ?, '2026-11-09')",
    )
    .run(sec("2026-11-01T23:00:00Z"), sec("2026-11-05T22:59:00Z"));
  PHASES.forEach((start, i) =>
    h.raw
      .prepare("insert into season_phases (season_id, number, starts_at, deadline) values (1, ?, ?, ?)")
      .run(i + 1, sec(start), sec(start) + 21 * 86400 - 60),
  );
  h.raw.exec(`insert into users (id, email, name, level, consent_at) values ('o', 'o@x.hu', 'Org', 'versenyzo', 1)`);
  LEVELS.forEach((level, i) => {
    const id = i + 1;
    for (const side of ["a", "b"])
      h.raw
        .prepare("insert into users (id, email, name, level, phone, consent_at) values (?, ?, ?, ?, '+36301234567', 1)")
        .run(`p${id}${side}`, `p${id}${side}@x.hu`, `Játékos ${id}${side.toUpperCase()}`, level);
    h.raw.prepare("insert into pairs (id, league_id, player_a, player_b) values (?, 1, ?, ?)").run(id, `p${id}a`, `p${id}b`);
    h.raw
      .prepare("insert into season_entries (season_id, pair_id, status, joins_phase, decided_at) values (1, ?, 'approved', 1, ?)")
      .run(id, sec("2026-11-06T10:00:00Z") + id);
  });
  expect(await G.generateDraft(1, "o")).toEqual({ ok: true });
  expect(await G.publishGroups(1, "o", new Date("2026-11-08T08:00:00Z"))).toEqual({ ok: true });
  await settleBackground();
  h.raw.exec("delete from notifications");
  h.raw.exec("delete from email_messages");
  h.sent = [];
}

const all = (q: string, ...params: unknown[]) => h.raw.prepare(q).all(...params);
const matchOf = (a: number, b: number): number =>
  all("select id from matches where (pair_a = ? and pair_b = ?) or (pair_a = ? and pair_b = ?)", a, b, b, a)[0].id;
const inbox = (kind?: string) =>
  all(`select user_id as user, kind, url from notifications ${kind ? "where kind = ?" : ""} order by id`, ...(kind ? [kind] : []));
const mails = (kind: string) => all("select to_email as \"to\", subject, status from email_messages where kind = ? order by id", kind);
const PLAYERS = (...pairs: number[]) => pairs.flatMap((p) => [`p${p}a`, `p${p}b`]);
const SLOTS = [at("2026-11-12", 18), at("2026-11-13", 19), at("2026-11-14", 10)];

// The digest and "holnap meccs" emails are off for now (#191, D83); the
// tests below keep them working with both switched on, as turning them back
// on would.
// Like the cron: the step, then the delivery step sends the queued emails.
const run = async (now: Date) => {
  await R.runMatchReminders(now, undefined, { digest: true, tomorrow: true });
  await O.deliver(undefined, now);
};
// The items whose push waits for the cron's push step (#183).
const pushQueue = (kind: string) => all("select user_id as user from notifications where kind = ? and push_due_at is not null order by id", kind);

// Pair 1 proposes on Tue 10 Nov, pair 4 accepts Thu 12 Nov 18:00.
async function schedule14(): Promise<number> {
  const id = matchOf(1, 4);
  expect(await M.matchStep("p1a", id, { kind: "propose", ranges: hour(SLOTS), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
  expect(await M.matchStep("p4a", id, { kind: "accept", slot: SLOTS[0]! }, at("2026-11-10", 12))).toMatchObject({ ok: true });
  // The steps' notifications carry the database clock; put them on Tuesday.
  h.raw.exec(`update notifications set created_at = ${sec("2026-11-10T11:00:00Z")}`);
  h.raw.exec("delete from email_messages");
  h.sent = [];
  return id;
}

describe("digest reminders (#31)", () => {
  beforeEach(freshDb);

  it("no proposal on Wednesday of week 1: one reminder to each of the four players of each week-1 match, and their digest", async () => {
    await run(at("2026-11-11", 7));
    const items = inbox("match_no_proposal");
    expect(items.map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 2, 3, 4).sort());
    expect(new Set(items.map((n: any) => n.url))).toEqual(new Set([`/matches/${matchOf(1, 4)}`, `/matches/${matchOf(2, 3)}`]));
    // The same morning's digest: one email each, with the reminder.
    expect(mails("match_digest").map((m: any) => m.to).sort()).toEqual(PLAYERS(1, 2, 3, 4).map((p) => `${p}@x.hu`).sort());
    expect(mails("match_digest")[0]).toMatchObject({ subject: "Még nincs időpont-ajánlat – Padelpárbaj", status: "sent" });
  });

  it("the same reminder never goes twice; a later run that morning sends nothing", async () => {
    await run(at("2026-11-11", 7));
    await run(at("2026-11-11", 7, 30));
    await run(at("2026-11-12", 7));
    expect(inbox("match_no_proposal")).toHaveLength(8);
    expect(mails("match_digest")).toHaveLength(8);
  });

  it("only from 07:00 Budapest until noon; Tuesday has nothing, so no email", async () => {
    await run(at("2026-11-11", 6, 50));
    await run(at("2026-11-11", 12));
    await run(at("2026-11-10", 7));
    expect(inbox()).toEqual([]);
    expect(mails("match_digest")).toEqual([]);
  });

  it("a morning no run finished yet is made by the next run before noon, once (#183)", async () => {
    await run(at("2026-11-11", 9));
    expect(inbox("match_no_proposal")).toHaveLength(8);
    expect(mails("match_digest")).toHaveLength(8);
    await run(at("2026-11-11", 9, 10));
    await run(at("2026-11-11", 11, 50));
    expect(inbox("match_no_proposal")).toHaveLength(8);
    expect(mails("match_digest")).toHaveLength(8);
  });

  it("a morning run with no room left says the reminders are left for the next run, and the next run makes them (#222)", async () => {
    const full = { run: new RunBudget({ queries: 0, calls: 50 }), keep: { queries: 0, calls: 0 } };
    expect(await R.runMatchReminders(at("2026-11-11", 7), full, { digest: true, tomorrow: true })).toBe(
      "match reminders: no room in this run; left for the next one",
    );
    expect(inbox("match_no_proposal")).toEqual([]);
    await run(at("2026-11-11", 7, 10));
    expect(inbox("match_no_proposal")).toHaveLength(8);
    expect(mails("match_digest")).toHaveLength(8);
  });

  it("a morning run with no room left says nothing once the morning is done (#279)", async () => {
    const full = () => ({ run: new RunBudget({ queries: 0, calls: 0 }), keep: { queries: 0, calls: 0 } });
    await run(at("2026-11-11", 7));
    expect(all("select key from job_runs")).toEqual([{ key: "morning:2026-11-11" }]);
    expect(await R.runMatchReminders(at("2026-11-11", 7, 10), full(), { digest: true, tomorrow: true })).toBeNull();
    // Learnt from the done mark too, not only from writing it.
    R.forgetMorningDone();
    expect(await R.runMatchReminders(at("2026-11-11", 7, 20))).toBeNull();
    expect(await R.runMatchReminders(at("2026-11-11", 11, 50), full())).toBeNull();
    // The next morning is a new one: no room, so it is left for the next run.
    expect(await R.runMatchReminders(at("2026-11-12", 7), full())).toBe("match reminders: no room in this run; left for the next one");
  });

  it("with no room left to mark the morning done, it says so; the next run marks it and makes nothing twice (#222)", async () => {
    const off = { digest: false, tomorrow: false };
    const measure = new RunBudget();
    await R.runMatchReminders(at("2026-11-11", 7), { run: measure, keep: { queries: 0, calls: 0 } }, off);
    const needed = measure.used().queries;
    await freshDb();
    const short = { run: new RunBudget({ queries: needed - 1, calls: 50 }), keep: { queries: 0, calls: 0 } };
    expect(await R.runMatchReminders(at("2026-11-11", 7), short, off)).toBe(
      "2 match reminders; left for the next run (run limits): the morning's done mark",
    );
    expect(all("select key from job_runs")).toEqual([]);
    expect(await R.runMatchReminders(at("2026-11-11", 7, 10), undefined, off)).toBeNull();
    expect(all("select key from job_runs")).toEqual([{ key: "morning:2026-11-11" }]);
    expect(inbox("match_no_proposal")).toHaveLength(8);
  });

  it("the 07:00 run marks the morning done even with nothing due, so a later item waits for the next day's digest", async () => {
    await run(at("2026-11-10", 7));
    h.raw.exec(
      `insert into notifications (user_id, kind, title, body, url, created_at) values ('p1a', 'match_cancelled', 'Lemondták a meccset', 'x', '/matches/1', ${sec("2026-11-10T07:30:00Z")})`,
    );
    await run(at("2026-11-10", 9));
    expect(mails("match_digest")).toEqual([]);
    await run(at("2026-11-11", 7));
    expect(mails("match_digest").map((m: any) => m.to)).toContain("p1a@x.hu");
  });

  it("a match with a proposal, a scheduled match or a played one gets none", async () => {
    const id = await schedule14();
    await M.matchStep("p2a", matchOf(2, 3), { kind: "propose", ranges: hour(SLOTS), clubId: null }, at("2026-11-10", 11));
    h.raw.exec(`update matches set status = 'final' where id = ${matchOf(1, 3)}`);
    h.raw.exec("delete from notifications");
    await run(at("2026-11-11", 7));
    expect(inbox("match_no_proposal")).toEqual([]);
    // Week 2, Wednesday: 1–3 is played (no reminder), 2–4 isn't.
    await run(at("2026-11-18", 7));
    expect(new Set(inbox("match_no_proposal").map((n: any) => n.url))).toEqual(new Set([`/matches/${matchOf(2, 4)}`]));
    expect(id).toBeGreaterThan(0);
  });

  it("end of week 1, still unscheduled: 'pótoljátok' on Monday; a missed Wednesday sends only that one", async () => {
    await run(at("2026-11-16", 7));
    expect(inbox("match_week_end")).toHaveLength(8);
    // The Wednesday reminder was due too but is not sent, now or later.
    expect(inbox("match_no_proposal")).toEqual([]);
    await run(at("2026-11-17", 7));
    expect(inbox("match_no_proposal")).toEqual([]);
  });

  it("3 days before the deadline: every unscheduled match", async () => {
    await schedule14();
    h.raw.exec("delete from notifications");
    await run(at("2026-11-26", 7));
    // 1–4 is scheduled (in the past, so it gets match_result_reminder); the other 5 matches aren't.
    expect(inbox("match_deadline_soon")).toHaveLength(5 * 4);
    expect(inbox().filter((n: any) => n.kind !== "match_deadline_soon" && n.kind !== "match_result_reminder")).toEqual([]);
  });
});

describe("the daily digest (#31)", () => {
  beforeEach(freshDb);

  it("several items on one day: one email with all of them; one item: that one", async () => {
    // Accepted on Tuesday: the proposing pair (1) got match_scheduled then.
    await schedule14();
    // Pair 2 had a cancellation on Tuesday evening, and gets Wednesday's reminder.
    h.raw.exec(
      `insert into notifications (user_id, kind, title, body, url, created_at) values ('p2a', 'match_cancelled', 'Lemondták a meccset', 'x', '/matches/1', ${sec("2026-11-10T18:00:00Z")})`,
    );
    await run(at("2026-11-11", 7));
    const toP2a = h.sent.filter((m) => m.to === "p2a@x.hu");
    expect(toP2a).toHaveLength(1);
    expect(toP2a[0].subject).toBe("Napi összefoglaló: 2 újdonság – Padelpárbaj");
    expect(toP2a[0].text).toContain("Lemondták a meccset");
    expect(toP2a[0].text).toContain("Még nincs időpont-ajánlat");
    const toP1a = h.sent.filter((m) => m.to === "p1a@x.hu");
    expect(toP1a.map((m) => m.subject)).toEqual(["Lefixálva a meccsetek – Padelpárbaj"]);
  });

  it("only items not opened in the app; nothing left, no email", async () => {
    await schedule14();
    h.raw.exec("update notifications set read_at = unixepoch() where user_id = 'p1a'");
    await run(at("2026-11-11", 7));
    expect(h.sent.filter((m) => m.to === "p1a@x.hu")).toEqual([]);
    // The partner didn't open it.
    expect(h.sent.filter((m) => m.to === "p1b@x.hu")).toHaveLength(1);
  });

  it("email switched off: no digest email, the items still in the app", async () => {
    h.raw.exec("insert into notification_opt_outs (user_id, kind) values ('p1a', 'channel:email')");
    await run(at("2026-11-11", 7));
    expect(inbox("match_no_proposal").filter((n: any) => n.user === "p1a")).toHaveLength(1);
    expect(mails("match_digest").map((m: any) => m.to)).not.toContain("p1a@x.hu");
    expect(mails("match_digest")).toHaveLength(7);
  });

  it("a deleted account (#152) gets no digest, even with an item left", async () => {
    h.raw.exec("update users set deleted_at = unixepoch() where id = 'p1a'");
    await run(at("2026-11-11", 7));
    expect(mails("match_digest").map((m: any) => m.to)).not.toContain("p1a@x.hu");
    expect(mails("match_digest")).toHaveLength(7);
  });

  it("takes each item once, and only from the last day", async () => {
    h.raw.exec(
      `insert into notifications (user_id, kind, title, body, url, created_at) values ('p1a', 'match_cancelled', 'Régi', 'x', '/matches/1', ${sec("2026-11-09T05:00:00Z")})`,
    );
    h.raw.exec(
      `insert into notifications (user_id, kind, title, body, url, created_at) values ('p1a', 'match_cancelled', 'Lemondták a meccset', 'x', '/matches/1', ${sec("2026-11-10T18:00:00Z")})`,
    );
    // Not a digest kind: never in the digest.
    h.raw.exec(
      `insert into notifications (user_id, kind, title, body, url, created_at) values ('p1a', 'match_proposal', 'Időpontokat ajánlottak', 'x', '/matches/1', ${sec("2026-11-10T18:00:00Z")})`,
    );
    await run(at("2026-11-11", 7));
    const toP1a = h.sent.filter((m) => m.to === "p1a@x.hu");
    expect(toP1a).toHaveLength(1);
    expect(toP1a[0].text).toContain("Lemondták a meccset");
    expect(toP1a[0].text).not.toContain("Régi");
    expect(toP1a[0].text).not.toContain("Időpontokat ajánlottak");
    await run(at("2026-11-12", 7));
    expect(h.sent.filter((m) => m.to === "p1a@x.hu")).toHaveLength(1);
  });
});

describe("holnap meccs (#31)", () => {
  beforeEach(freshDb);

  it("the evening before the slot: email and in-app item to all four players, once", async () => {
    const id = await schedule14();
    await M.matchStep("p4b", id, { kind: "venue", clubId: 1, court: "2-es pálya" }, at("2026-11-10", 13));
    h.raw.exec("delete from notifications");
    await run(at("2026-11-11", 17));
    expect(mails("match_tomorrow")).toEqual([]);
    await run(at("2026-11-11", 18));
    await run(at("2026-11-11", 19));
    expect(mails("match_tomorrow").map((m: any) => m.to).sort()).toEqual(PLAYERS(1, 4).map((p) => `${p}@x.hu`).sort());
    expect(inbox("match_tomorrow").map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 4).sort());
    const toP1a = h.sent.find((m) => m.to === "p1a@x.hu");
    expect(toP1a.subject).toBe("Holnap meccs: nov. 12., csütörtök 18:00 – Padelpárbaj");
    expect(toP1a.text).toContain("Holnap játszotok Játékos 4A és Játékos 4B ellen");
    expect(toP1a.text).toContain("Helyszín: Ace Padel, 2-es pálya");
    // "Holnap meccs" isn't a digest item: the next morning's digest (pairs 2
    // and 3 get one for their own match) has nothing for these four.
    await run(at("2026-11-12", 7));
    const digests = mails("match_digest").map((m: any) => m.to);
    expect(digests.length).toBeGreaterThan(0);
    for (const p of PLAYERS(1, 4)) expect(digests).not.toContain(`${p}@x.hu`);
  });

  it("rescheduled to another day: the new slot gets its own reminder", async () => {
    const id = await schedule14();
    await run(at("2026-11-11", 18));
    expect(mails("match_tomorrow")).toHaveLength(4);
    // Cancelled on Thursday morning (late), then a time on Saturday is agreed and confirmed.
    await M.matchStep("p1a", id, { kind: "cancel" }, at("2026-11-12", 9));
    await M.matchStep("p1a", id, { kind: "agreed", slot: at("2026-11-14", 10), clubId: null }, at("2026-11-12", 9, 5));
    await M.matchStep("p4a", id, { kind: "confirm" }, at("2026-11-12", 9, 10));
    await run(at("2026-11-13", 20));
    expect(mails("match_tomorrow")).toHaveLength(8);
  });

  it("email switched off: no email, still the in-app item", async () => {
    await schedule14();
    h.raw.exec("insert into notification_opt_outs (user_id, kind) values ('p4a', 'channel:email')");
    h.raw.exec("delete from notifications");
    await run(at("2026-11-11", 18));
    expect(mails("match_tomorrow").map((m: any) => m.to)).not.toContain("p4a@x.hu");
    expect(inbox("match_tomorrow").map((n: any) => n.user)).toContain("p4a");
  });
});

describe("the emails switched off (#191, D83)", () => {
  beforeEach(freshDb);

  it("both are off by default", async () => {
    const { MATCH_REMINDER_EMAILS } = await import("~/lib/match-reminders");
    expect(MATCH_REMINDER_EMAILS).toEqual({ digest: false, tomorrow: false });
  });

  it("the 07:00 run makes the reminder items (in the app, by push) and queues no digest email", async () => {
    await schedule14();
    await R.runMatchReminders(at("2026-11-11", 7));
    expect(pushQueue("match_no_proposal").map((n: any) => n.user).sort()).toEqual(PLAYERS(2, 3).sort());
    // Pairs 2 and 3 have had no proposal by Wednesday: their reminder is in the app.
    expect(inbox("match_no_proposal").map((n: any) => n.user).sort()).toEqual(PLAYERS(2, 3).sort());
    expect(mails("match_digest")).toEqual([]);
    expect(h.sent).toEqual([]);
    // The items stay untaken; a digest switched back on takes only the last day's.
    expect(all("select count(*) as n from notifications where digested_at is not null")[0].n).toBe(0);
  });

  it("the evening run gives 'holnap meccs' in the app and by push, and queues no email", async () => {
    await schedule14();
    h.raw.exec("delete from notifications");
    await R.runMatchReminders(at("2026-11-11", 18));
    expect(pushQueue("match_tomorrow").map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 4).sort());
    expect(inbox("match_tomorrow").map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 4).sort());
    expect(mails("match_tomorrow")).toEqual([]);
    expect(h.sent).toEqual([]);
    // Still claimed once: a later evening run tells nobody again.
    await R.runMatchReminders(at("2026-11-11", 19));
    expect(inbox("match_tomorrow")).toHaveLength(4);
  });
});

// Push topics (#349, D159): a topic off stops only that topic's pushes; the
// in-app list and the emails stay.
describe("push topics (#349)", () => {
  beforeEach(freshDb);
  const N = () => import("~/lib/notifications.server");

  it("with Emlékeztetők off, 'holnap meccs' creates no push for that player, but is on Értesítések", async () => {
    await schedule14();
    await (await N()).setTopicEnabled("p4a", "reminders", false);
    h.raw.exec("delete from notifications");
    await R.runMatchReminders(at("2026-11-11", 18));
    expect(inbox("match_tomorrow").map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 4).sort());
    expect(pushQueue("match_tomorrow").map((n: any) => n.user).sort()).toEqual(["p1a", "p1b", "p4b"]);
  });

  it("with Időpont-egyeztetés off, a proposal still sends its email (email switch on), with no push", async () => {
    await (await N()).setTopicEnabled("p4a", "scheduling", false);
    const id = matchOf(1, 4);
    expect(await M.matchStep("p1a", id, { kind: "propose", ranges: hour(SLOTS), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
    expect(mails("match_proposal").map((m: any) => m.to).sort()).toEqual(["p4a@x.hu", "p4b@x.hu"]);
    await settleBackground();
    expect(h.sent.map((m) => m.to)).toContain("p4a@x.hu");
    expect(inbox("match_proposal").map((n: any) => n.user).sort()).toEqual(["p4a", "p4b"]);
    expect(pushQueue("match_proposal").map((n: any) => n.user)).toEqual(["p4b"]);
  });

  it("switching a topic off takes its waiting pushes off the queue; push off and on keeps the topics", async () => {
    const { setTopicEnabled, setChannelEnabled, disabledKindsFor } = await N();
    await schedule14();
    h.raw.exec("delete from notifications");
    await R.runMatchReminders(at("2026-11-11", 18));
    expect(pushQueue("match_tomorrow")).toHaveLength(4);
    // Another topic leaves it in the queue.
    await setTopicEnabled("p4a", "scheduling", false);
    expect(pushQueue("match_tomorrow")).toHaveLength(4);
    await setTopicEnabled("p4a", "reminders", false);
    expect(pushQueue("match_tomorrow").map((n: any) => n.user)).not.toContain("p4a");
    await setChannelEnabled("p1a", "push", false);
    expect(pushQueue("match_tomorrow").map((n: any) => n.user).sort()).toEqual(["p1b", "p4b"]);
    // Push off and on again: the topics keep their values.
    await setChannelEnabled("p4a", "push", false);
    await setChannelEnabled("p4a", "push", true);
    expect(await disabledKindsFor("p4a")).toEqual(new Set(["topic:scheduling", "topic:reminders"]));
    expect(inbox("match_tomorrow")).toHaveLength(4);
  });
});

describe("result reminder 2nd morning after agreed time (#430)", () => {
  beforeEach(freshDb);

  const scheduleAt = async (pairA: number, pairB: number, slot: Date) => {
    const id = matchOf(pairA, pairB);
    const ranges = hour([slot, at("2026-11-14", 10), at("2026-11-15", 10)]);
    const proposedAt = at("2026-11-09", 10);
    const acceptedAt = at("2026-11-09", 11);
    expect(await M.matchStep(`p${pairA}a`, id, { kind: "propose", ranges, clubId: null }, proposedAt)).toMatchObject({ ok: true });
    expect(await M.matchStep(`p${pairB}a`, id, { kind: "accept", slot }, acceptedAt)).toMatchObject({ ok: true });
    return id;
  };

  it("sends once on Thu 07:00 for a Tue 18:00 match (not Wed), to all four players with standalone emails and no other names", async () => {
    const id = await scheduleAt(1, 4, at("2026-11-10", 18));
    h.raw.exec("delete from notifications");
    h.raw.exec("delete from email_messages");

    // Wed 07:00: too early (1st morning).
    await R.runMatchReminders(at("2026-11-11", 7));
    expect(inbox("match_result_reminder")).toEqual([]);
    expect(mails("match_result_reminder")).toEqual([]);

    // Thu 07:00: 2nd morning -> all 4 players get in-app, push, and standalone email.
    await R.runMatchReminders(at("2026-11-12", 7));
    expect(inbox("match_result_reminder").map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 4).sort());
    expect(pushQueue("match_result_reminder").map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 4).sort());
    const sentMails = mails("match_result_reminder");
    expect(sentMails.map((m: any) => m.to).sort()).toEqual(PLAYERS(1, 4).map((p) => `${p}@x.hu`).sort());
    for (const m of sentMails as any[]) {
      const row = h.raw
        .prepare("select text, headers from email_messages where to_email = ? and kind = 'match_result_reminder'")
        .get(m.to) as { text: string; headers: string };
      expect(row.text).toContain(`/matches/${id}`);
      expect(row.text).toContain("nov. 10., kedd 18:00-ra");
      expect(row.text).toContain("Ez egy automatikus értesítés – az eredményt ne válaszlevélben küldd, hanem a fenti linken írd be.");
      expect(row.text).toContain("Leiratkozás:");
      expect(JSON.parse(row.headers)).toMatchObject({ "Auto-Submitted": "auto-generated" });
      const isPair1 = m.to.startsWith("p1");
      expect(row.text).toContain(isPair1 ? "Játékos 4A és Játékos 4B ellen" : "Játékos 1A és Játékos 1B ellen");
      const partner = isPair1
        ? m.to === "p1a@x.hu" ? "Játékos 1B" : "Játékos 1A"
        : m.to === "p4a@x.hu" ? "Játékos 4B" : "Játékos 4A";
      expect(row.text).not.toContain(partner);
      // Shows no other player's email or phone and never leaks organizer info.
      for (const other of PLAYERS(1, 4)) {
        if (`${other}@x.hu` === m.to) continue;
        expect(row.text).not.toContain(`${other}@x.hu`);
      }
      expect(row.text).not.toContain("+36301234567");
      expect(row.text).not.toContain("o@x.hu");
    }

    // Second run on Thu and Fri: not sent again.
    await R.runMatchReminders(at("2026-11-12", 8));
    await R.runMatchReminders(at("2026-11-13", 7));
    expect(inbox("match_result_reminder")).toHaveLength(4);
    expect(mails("match_result_reminder")).toHaveLength(4);
  });

  it("skips when a result was recorded (even unconfirmed) or an open no-show report exists", async () => {
    const id = await scheduleAt(1, 4, at("2026-11-10", 18));
    // Result recorded on Wed (status result_pending)
    h.raw.exec(`update matches set status = 'result_pending' where id = ${id}`);
    await R.runMatchReminders(at("2026-11-12", 7));
    expect(inbox("match_result_reminder")).toEqual([]);
    expect(mails("match_result_reminder")).toEqual([]);

    // Open no-show report on an unplayed scheduled match
    const id2 = await scheduleAt(2, 3, at("2026-11-10", 18));
    h.raw.exec(`insert into no_show_reports (match_id, pair_id, reported_by, reported_at, status) values (${id2}, 2, 'p2a', ${Math.floor(at("2026-11-10", 19).getTime() / 1000)}, 'open')`);
    R.forgetMorningDone();
    h.raw.exec("delete from job_runs");
    await R.runMatchReminders(at("2026-11-12", 7));
    expect(inbox("match_result_reminder")).toEqual([]);
  });

  it("respects reminders push topic, email switch, and suppressions while keeping in-app item", async () => {
    const { setTopicEnabled, setChannelEnabled } = await import("~/lib/notifications.server");
    await scheduleAt(1, 4, at("2026-11-10", 18));
    await setTopicEnabled("p1a", "reminders", false);
    await setChannelEnabled("p1b", "email", false);
    h.raw.exec(`insert into email_suppressions (email, reason) values ('p4a@x.hu', 'bounced')`);
    h.raw.exec("delete from notifications");
    h.raw.exec("delete from email_messages");

    await R.runMatchReminders(at("2026-11-12", 7));
    // All 4 get in-app item.
    expect(inbox("match_result_reminder").map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 4).sort());
    // p1a has reminders push topic off -> no push.
    expect(pushQueue("match_result_reminder").map((n: any) => n.user).sort()).toEqual(["p1b", "p4a", "p4b"]);
    // p1b has email switch off, p4a bounced -> only p1a and p4b get email.
    expect(mails("match_result_reminder").map((m: any) => m.to).sort()).toEqual(["p1a@x.hu", "p4b@x.hu"]);
  });

  it("sends Sunday 18:00 and Monday 08:00 result nudges once each for scheduled matches without a result (#454)", async () => {
    await scheduleAt(1, 4, at("2026-11-28", 18)); // Sat before Sun Nov 29 deadline
    h.raw.exec("delete from notifications");
    h.raw.exec("delete from email_messages");

    // Sunday 18:00 -> match_result_nudge_sun
    await R.runMatchReminders(at("2026-11-29", 18));
    expect(inbox("match_result_nudge_sun").map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 4).sort());
    expect(mails("match_result_nudge_sun").map((m: any) => m.to).sort()).toEqual(PLAYERS(1, 4).map((p) => `${p}@x.hu`).sort());
    // Second run Sunday 19:00: not sent again.
    await R.runMatchReminders(at("2026-11-29", 19));
    expect(inbox("match_result_nudge_sun")).toHaveLength(4);

    // Monday 07:00 runs morningDone; Monday 08:00 STILL sends match_result_nudge_mon!
    await R.runMatchReminders(at("2026-11-30", 7));
    expect(inbox("match_result_nudge_mon")).toEqual([]);
    await R.runMatchReminders(at("2026-11-30", 8));
    expect(inbox("match_result_nudge_mon").map((n: any) => n.user).sort()).toEqual(PLAYERS(1, 4).sort());
    expect(mails("match_result_nudge_mon").map((m: any) => m.to).sort()).toEqual(PLAYERS(1, 4).map((p) => `${p}@x.hu`).sort());
    // Second run Monday 09:00: not sent again.
    await R.runMatchReminders(at("2026-11-30", 9));
    expect(inbox("match_result_nudge_mon")).toHaveLength(4);
  });
});

describe("manual result reminders (#459)", () => {
  beforeEach(freshDb);

  const callManual = (now: Date, matchId?: number) =>
    R.sendManualResultReminders({
      actorId: "o",
      leagueId: 1,
      seasonId: 1,
      phaseNumber: 1,
      now,
      ...(matchId !== undefined ? { matchId } : {}),
    });

  it("sends bulk and single-match reminders, excludes ineligible matches, shares slot=0 with cron, and enforces 6h cooldown + audit log", async () => {
    const id14 = await schedule14(); // agreed slot: Thu 2026-11-12 18:00 Budapest
    const id23 = matchOf(2, 3);
    const id13 = matchOf(1, 3);
    const id24 = matchOf(2, 4);
    const id12 = matchOf(1, 2);
    const id34 = matchOf(3, 4);

    // Pair 2 vs 3: also scheduled for Thu 18:00 -> eligible.
    expect(await M.matchStep("p2a", id23, { kind: "propose", ranges: hour(SLOTS), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
    expect(await M.matchStep("p3a", id23, { kind: "accept", slot: SLOTS[0]! }, at("2026-11-10", 12))).toMatchObject({ ok: true });

    // Pair 1 vs 3: result_pending (excluded).
    expect(await M.matchStep("p1a", id13, { kind: "propose", ranges: hour(SLOTS), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
    expect(await M.matchStep("p3a", id13, { kind: "accept", slot: SLOTS[0]! }, at("2026-11-10", 12))).toMatchObject({ ok: true });
    h.raw.prepare("update matches set status = 'result_pending' where id = ?").run(id13);

    // Pair 2 vs 4: disputed (excluded).
    expect(await M.matchStep("p2a", id24, { kind: "propose", ranges: hour(SLOTS), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
    expect(await M.matchStep("p4a", id24, { kind: "accept", slot: SLOTS[0]! }, at("2026-11-10", 12))).toMatchObject({ ok: true });
    h.raw.prepare("update matches set status = 'disputed' where id = ?").run(id24);

    // Pair 1 vs 2: final (excluded).
    expect(await M.matchStep("p1a", id12, { kind: "propose", ranges: hour(SLOTS), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
    expect(await M.matchStep("p2a", id12, { kind: "accept", slot: SLOTS[0]! }, at("2026-11-10", 12))).toMatchObject({ ok: true });
    h.raw.prepare("update matches set status = 'final' where id = ?").run(id12);

    // Pair 3 vs 4: future slot Sun 2026-11-15 18:00 (excluded when now is Fri 10:00).
    expect(await M.matchStep("p3a", id34, { kind: "propose", ranges: hour([at("2026-11-15", 18), at("2026-11-16", 19), at("2026-11-17", 10)]), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
    expect(await M.matchStep("p4a", id34, { kind: "accept", slot: at("2026-11-15", 18) }, at("2026-11-10", 12))).toMatchObject({ ok: true });

    h.raw.exec("delete from notifications");
    h.raw.exec("delete from email_messages");
    h.sent = [];

    // Single-match send for id23 first at Fri 2026-11-13 08:00.
    const singleNow = at("2026-11-13", 8);
    const singleRes = await callManual(singleNow, id23);
    expect(singleRes).toMatchObject({ ok: true });
    await settleBackground();

    expect(inbox("match_result_reminder").map((n: any) => `${n.user}:${n.url}`).sort()).toEqual(
      PLAYERS(2, 3).map((p) => `${p}:/matches/${id23}`).sort(),
    );
    expect(pushQueue("match_result_reminder").map((n: any) => n.user).sort()).toEqual(PLAYERS(2, 3).sort());
    expect(mails("match_result_reminder").map((m: any) => m.to).sort()).toEqual(PLAYERS(2, 3).map((p) => `${p}@x.hu`).sort());
    expect(all("select match_id, slot from match_reminders where kind = 'match_result_reminder' order by match_id")).toEqual([{ match_id: id23, slot: 0 }]);

    // Bulk send 1 hour later (Fri 09:00): skips id23 (in 6h cooldown), reminds id14, claims slot = 0 for id14 too.
    const bulkNow = at("2026-11-13", 9);
    const bulkRes = await callManual(bulkNow);
    expect(bulkRes).toMatchObject({ ok: true });
    await settleBackground();

    expect(inbox("match_result_reminder")).toHaveLength(8);
    expect(mails("match_result_reminder")).toHaveLength(8);
    expect(all("select match_id, slot from match_reminders where kind = 'match_result_reminder' order by match_id")).toEqual([
      { match_id: id14, slot: 0 },
      { match_id: id23, slot: 0 },
    ]);

    // Audit log recorded both sends.
    expect(all("select actor_id, action, target from audit_log where action = 'match.result_reminder' order by id")).toEqual([
      { actor_id: "o", action: "match.result_reminder", target: `match:${id23}` },
      { actor_id: "o", action: "match.result_reminder", target: "season:1" },
    ]);

    // Immediate retry within 6h is refused cleanly with no duplicate notifications/emails.
    const retryRes = await callManual(at("2026-11-13", 11));
    expect(retryRes).toMatchObject({ ok: false });
    expect(inbox("match_result_reminder")).toHaveLength(8);
    expect(mails("match_result_reminder")).toHaveLength(8);

    // Next morning auto cron (Sat 2026-11-14 07:00): id14 & id23 already claimed slot=0 so auto cron doesn't resend day-2 morning duplicate!
    await run(at("2026-11-14", 7));
    expect(inbox("match_result_reminder")).toHaveLength(8);
    expect(mails("match_result_reminder")).toHaveLength(8);

    // After 6h cooldown passes (Fri 16:00 for single/bulk, or after 6h -> Sat 10:00): organizer can resend manually.
    const resendRes = await callManual(at("2026-11-14", 10), id14);
    expect(resendRes).toMatchObject({ ok: true });
    await settleBackground();
    expect(inbox("match_result_reminder")).toHaveLength(12);
    expect(mails("match_result_reminder")).toHaveLength(12);
  });

  it("excludes open no-show reports, withdrawn pairs, past-resolution rounds, and respects opt-outs / suppressions / deleted users", async () => {
    const id14 = await schedule14(); // Thu 2026-11-12 18:00
    const id23 = matchOf(2, 3);
    expect(await M.matchStep("p2a", id23, { kind: "propose", ranges: hour(SLOTS), clubId: null }, at("2026-11-10", 11))).toMatchObject({ ok: true });
    expect(await M.matchStep("p3a", id23, { kind: "accept", slot: SLOTS[0]! }, at("2026-11-10", 12))).toMatchObject({ ok: true });

    // Open no-show report on id23 excludes id23.
    h.raw
      .prepare("insert into no_show_reports (match_id, pair_id, reported_by, reported_at, status) values (?, 2, 'p2a', ?, 'open')")
      .run(id23, sec("2026-11-12T18:00:00Z"));

    // Opt-out (email only vs all in-app/push), bounced suppression, and soft-deleted user on id14:
    // p1a: opted out of channel:email -> still gets in-app, NO email.
    // p1b: suppressed email -> still gets in-app, NO email.
    // p4a: deleted_at set -> NO in-app, NO email.
    // p4b: active -> gets both in-app and email.
    h.raw.exec("insert into notification_opt_outs (user_id, kind) values ('p1a', 'channel:email')");
    h.raw.exec("insert into email_suppressions (email, reason) values ('p1b@x.hu', 'bounced')");
    h.raw.exec(
      `update users set deleted_at = ${sec("2026-11-12T19:00:00Z")}, email = 'deleted-p4a@deleted.invalid', name = 'Törölt játékos' where id = 'p4a'`,
    );

    h.raw.exec("delete from notifications");
    h.raw.exec("delete from email_messages");
    h.sent = [];

    const res = await callManual(at("2026-11-13", 10));
    expect(res).toMatchObject({ ok: true });
    await settleBackground();

    // Only id14 sent, excluding deleted p4a -> 3 notifications, 1 email (p4b).
    expect(inbox("match_result_reminder").map((n: any) => n.user).sort()).toEqual(["p1a", "p1b", "p4b"]);
    expect(mails("match_result_reminder").map((m: any) => m.to)).toEqual(["p4b@x.hu"]);

    // Withdrawing a pair excludes id14 too, and resolution window (Tue Dec 1 after Mon Nov 30 09:00) blocks manual reminders.
    const stateBeforeResolve = await R.roundManualResultReminderState(1, 1, at("2026-11-13", 11));
    expect(stateBeforeResolve.beforeResolution).toBe(true);
    expect(stateBeforeResolve.eligibleMatchIds).toEqual([]); // id14 just reminded (<6h), id23 has open no-show

    const stateAfterResolve = await R.roundManualResultReminderState(1, 1, at("2026-12-01", 10));
    expect(stateAfterResolve.beforeResolution).toBe(false);
    expect(await callManual(at("2026-12-01", 10))).toMatchObject({ ok: false });

    // Withdrawn pair in id23 after resolving no-show leaves it ineligible.
    h.raw.prepare("delete from no_show_reports where match_id = ?").run(id23);
    h.raw.prepare("update group_pairs set withdrawn_at = ? where pair_id = 2").run(sec("2026-11-13T08:00:00Z"));
    expect(await callManual(at("2026-11-14", 10), id23)).toMatchObject({ ok: false });
  });
});

