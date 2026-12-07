import { resolutionCutoff, resolutionDue, schedulingState } from "@padel-liga/rules";
import { and, eq, gt, gte, inArray, isNotNull, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";

import { db } from "~/db/client.server";
import { groups, jobRuns, matches, matchReminders, noShowReports, notifications, seasonPhases, users } from "~/db/schema";
import { isAnonymizedEmail } from "~/lib/account-deletion";
import { auditEntry } from "~/lib/audit.server";
import { queueMatchResultReminders, reminderEmailInserts, type ReminderEmail } from "~/lib/email/outbox.server";
import { eventsOf, groupMembers, runningMatches, toSchedulingEvent, type PairPlayers, type RunningMatch, type StoredEvent } from "~/lib/matches.server";
import { logWarn } from "~/lib/log";
import { DIGEST_KINDS, type Message, type StoredKind } from "~/lib/notifications";
import { notifyPlayers, queuedNotifications } from "~/lib/notifications.server";
import { RunBudget, type Usage } from "~/lib/run-usage";

import { venueLine } from "./matches";
import {
  DIGEST_REMINDERS,
  DIGEST_WINDOW_MS,
  MANUAL_RESULT_REMINDER_COOLDOWN_MS,
  digestItems,
  dueReminders,
  isMorningRun,
  isResultNudgeRun,
  isTomorrowRun,
  manualResultReminderEligible,
  manualResultReminderInCooldown,
  MATCH_REMINDER_EMAILS,
  morningKey,
  reminderMessage,
  resultNudgeDue,
  resultNudgeMessage,
  resultReminderDue,
  resultReminderMessage,
  tomorrowDue,
  tomorrowMessage,
  type DigestItem,
  type DigestReminder,
  type ResultNudgeKind,
} from "./match-reminders";

// Match reminders and the daily digest in D1 (#31, spec 13). The cron
// (lib/hourly-job.server.ts) calls runMatchReminders; the rules and texts are
// in match-reminders.ts.
//
// Within the run limits (#183): each reminder is claimed in match_reminders
// in the same D1 batch that stores its items in the app (push queued, sent
// by the job's push step) and its emails in the outbox (sent by the job's
// delivery step), so a reminder is either fully made or not at all. A run
// works in batches of matches while its budget lasts; what's left is made by
// the next run of the same morning or evening. A run overlapping another
// fails that batch on the claim's key and makes nothing twice.

type Kind = DigestReminder | "match_tomorrow" | "match_result_reminder" | ResultNudgeKind;
type Claim = { matchId: number; kind: Kind; slot: number };
type Items = { kind: StoredKind; messages: { userId: string; message: Message }[] };
type Work = { claims: Claim[]; items: Items[]; emails: ReminderEmail[]; sends: boolean };

// The run's budget and what to keep of it for the job's later steps.
export type Budget = { run: RunBudget; keep: Usage };
const fits = (b: Budget, queries: number) => b.run.fits({ queries: b.keep.queries + queries, calls: b.keep.calls });

// Matches per D1 batch: their claims (4 parameters a row, D1 allows 100 per
// statement), the four players' items and emails each.
const MATCH_CHUNK = 20;
const ID_CHUNK = 90;

const key = (c: Claim) => `${c.matchId}:${c.kind}:${c.slot}`;
const players = (m: RunningMatch) => [...m.pairs.a, ...m.pairs.b];
const activePlayers = (m: RunningMatch) => players(m).filter((p) => !isAnonymizedEmail(p.email));

// The reminders of these kinds already made for matches whose deadline
// resolution hasn't run yet. One query, no list of ids bound.
async function claimedOf(kinds: readonly Kind[], now: Date): Promise<Set<string>> {
  const rows = await db
    .select({ matchId: matchReminders.matchId, kind: matchReminders.kind, slot: matchReminders.slot })
    .from(matchReminders)
    .where(
      and(
        inArray(matchReminders.kind, [...kinds]),
        inArray(matchReminders.matchId, db.select({ id: matches.id }).from(matches).where(gte(matches.deadline, resolutionCutoff(now)))),
      ),
    );
  return new Set(rows.map(key));
}

// Commits the work in batches of MATCH_CHUNK matches while the budget lasts.
// Two queries first (opt-outs; the suppressed addresses and email switch
// when there are emails), then one per batch. Returns how many reminders
// went out and how many matches are left for the next run.
async function commit(work: Work[], kinds: readonly StoredKind[], now: Date, budget: Budget): Promise<{ sent: number; left: number }> {
  if (work.length === 0) return { sent: 0, left: 0 };
  const hasEmails = work.some((w) => w.emails.length > 0);
  if (!fits(budget, 1 + (hasEmails ? 2 : 0) + 1)) return { sent: 0, left: work.length };
  const chunks: Work[][] = [];
  for (let i = 0; i < work.length; i += MATCH_CHUNK) chunks.push(work.slice(i, i + MATCH_CHUNK));
  const items = await queuedNotifications(
    kinds,
    chunks.map((c) => c.flatMap((w) => w.items)),
    now,
  );
  const emails = await reminderEmailInserts(chunks.map((c) => c.flatMap((w) => w.emails)));
  let sent = 0;
  let left = 0;
  for (const [i, chunk] of chunks.entries()) {
    if (!fits(budget, 1)) {
      left += chunk.length;
      continue;
    }
    const statements: BatchItem<"sqlite">[] = [];
    const claims = chunk.flatMap((w) => w.claims);
    for (let k = 0; k < claims.length; k += MATCH_CHUNK)
      statements.push(db.insert(matchReminders).values(claims.slice(k, k + MATCH_CHUNK).map((c) => ({ ...c, sentAt: now }))));
    statements.push(...items[i], ...emails[i]);
    const [first, ...rest] = statements;
    try {
      await db.batch([first!, ...rest]);
      sent += chunk.filter((w) => w.sends).length;
    } catch (e) {
      if (!String(e).includes("UNIQUE constraint failed")) throw e;
      logWarn("match reminders deferred", { reason: "another run made some of these; left to the next run" });
      left += chunk.length;
    }
  }
  return { sent, left };
}

/**
 * The digest reminders due today (spec 13), to the four players of each
 * match, in the app and by push (queued); the digest email collects them.
 * When several are due for one match at once, only the latest goes out; the
 * others are claimed too, so they never follow later. Returns how many
 * reminders (matches) went out and how many matches are left for the next
 * run.
 */
export async function queueDigestReminders(now: Date, running: RunningMatch[], budget: Budget): Promise<{ sent: number; left: number }> {
  const due = running.map((m) => ({ m, kinds: dueReminders(m, now) })).filter((d) => d.kinds.length > 0);
  if (due.length === 0) return { sent: 0, left: 0 };
  if (!fits(budget, 1)) return { sent: 0, left: due.length };
  const claimed = await claimedOf(DIGEST_REMINDERS, now);
  const work = due.flatMap(({ m, kinds }): Work[] => {
    const fresh = kinds.filter((kind) => !claimed.has(key({ matchId: m.id, kind, slot: 0 })));
    if (fresh.length === 0) return [];
    // The latest kind due, only if it didn't go out before (DIGEST_REMINDERS
    // is latest first).
    const first = kinds[0];
    const sends = fresh.includes(first);
    const message = reminderMessage(first, { matchId: m.id, week: m.week, deadline: m.deadline });
    return [
      {
        claims: fresh.map((kind) => ({ matchId: m.id, kind, slot: 0 })),
        items: sends ? [{ kind: first, messages: players(m).map((p) => ({ userId: p.id, message })) }] : [],
        emails: [],
        sends,
      },
    ];
  });
  return commit(work, DIGEST_REMINDERS, now, budget);
}

/**
 * "Holnap meccs" (spec 13): the evening before an accepted slot, push and the
 * app to the four players, once per slot, and an email when `email` is on
 * (off for now, MATCH_REMINDER_EMAILS, #191). Returns how many matches got it
 * and how many are left for the next run.
 */
export async function queueTomorrowReminders(
  now: Date,
  running: RunningMatch[],
  budget: Budget,
  email = MATCH_REMINDER_EMAILS.tomorrow,
): Promise<{ sent: number; left: number }> {
  const due = running.filter((m) => tomorrowDue(m, now));
  if (due.length === 0) return { sent: 0, left: 0 };
  if (!fits(budget, 1)) return { sent: 0, left: due.length };
  const claimed = await claimedOf(["match_tomorrow"], now);
  const work = due.flatMap((m): Work[] => {
    if (m.state.status !== "scheduled") return [];
    const slot = m.state.slot;
    const claim: Claim = { matchId: m.id, kind: "match_tomorrow", slot: Math.floor(slot.getTime() / 1000) };
    if (claimed.has(key(claim))) return [];
    const court = m.state.court ?? null;
    const message = tomorrowMessage({ matchId: m.id, slot, venue: m.venue, court });
    const venue = venueLine(m.venue, court);
    const emails: ReminderEmail[] = [];
    if (email)
      for (const [ours, theirs] of [
        [m.pairs.a, m.pairs.b],
        [m.pairs.b, m.pairs.a],
      ] as const)
        for (const p of ours)
          emails.push({ kind: "match_tomorrow", toEmail: p.email, input: { to: p.name, opponents: theirs.map((t) => t.name).join(" és "), matchId: m.id, slot, venue } });
    return [{ claims: [claim], items: [{ kind: "match_tomorrow", messages: players(m).map((p) => ({ userId: p.id, message })) }], emails, sends: true }];
  });
  return commit(work, ["match_tomorrow"], now, budget);
}

/**
 * One-time result reminder (#430): on the 2nd Budapest morning after a match's
 * agreed time passed without a result, to all four active (non-deleted)
 * players of the match, in the app, by push (topic Emlékeztetők) and as a
 * standalone email (not in the digest). Claimed with slot = 0 so at most one
 * ever goes out per match, even if the time is changed afterwards.
 */
export async function queueResultReminders(now: Date, running: RunningMatch[], budget: Budget): Promise<{ sent: number; left: number }> {
  const due = running.filter((m) => resultReminderDue(m, now));
  if (due.length === 0) return { sent: 0, left: 0 };
  if (!fits(budget, 1)) return { sent: 0, left: due.length };
  const claimed = await claimedOf(["match_result_reminder"], now);
  const work = due.flatMap((m): Work[] => {
    if (m.state.status !== "scheduled") return [];
    const slot = m.state.slot;
    const claim: Claim = { matchId: m.id, kind: "match_result_reminder", slot: 0 };
    if (claimed.has(key(claim))) return [];
    const message = resultReminderMessage({ matchId: m.id });
    const people = activePlayers(m);
    const emails: ReminderEmail[] = [];
    for (const [ours, theirs] of [
      [m.pairs.a, m.pairs.b],
      [m.pairs.b, m.pairs.a],
    ] as const) {
      const opponents = theirs.map((t) => t.name).join(" és ");
      for (const p of ours) {
        if (isAnonymizedEmail(p.email)) continue;
        emails.push({
          kind: "match_result_reminder",
          toEmail: p.email,
          input: { to: p.firstName || p.name, opponents, slot, matchId: m.id },
        });
      }
    }
    return [
      {
        claims: [claim],
        items: [{ kind: "match_result_reminder", messages: people.map((p) => ({ userId: p.id, message })) }],
        emails,
        sends: true,
      },
    ];
  });
  return commit(work, ["match_result_reminder"], now, budget);
}

/**
 * Sunday 18:00 and Monday 08:00 result nudges (#454): to the four active
 * players of each scheduled match still without a result, in the app, by push
 * (topic Emlékeztetők), and by email. Claimed with slot = 0 so each nudge goes
 * out at most once per match.
 */
export async function queueResultNudges(now: Date, running: RunningMatch[], budget: Budget): Promise<{ sent: number; left: number }> {
  const due = running.flatMap((m) => {
    const kind = resultNudgeDue(m, now);
    return kind ? [{ m, kind }] : [];
  });
  if (due.length === 0) return { sent: 0, left: 0 };
  if (!fits(budget, 1)) return { sent: 0, left: due.length };
  const kinds: ResultNudgeKind[] = ["match_result_nudge_sun", "match_result_nudge_mon"];
  const claimed = await claimedOf(kinds, now);
  const work = due.flatMap(({ m, kind }): Work[] => {
    const claim: Claim = { matchId: m.id, kind, slot: 0 };
    if (claimed.has(key(claim))) return [];
    const message = resultNudgeMessage(kind, { matchId: m.id });
    const people = activePlayers(m);
    const emails: ReminderEmail[] = people.map((p) => ({
      kind,
      toEmail: p.email,
      input: { to: p.firstName || p.name, matchId: m.id },
    }));
    return [
      {
        claims: [claim],
        items: [{ kind, messages: people.map((p) => ({ userId: p.id, message })) }],
        emails,
        sends: true,
      },
    ];
  });
  return commit(work, kinds, now, budget);
}

// What sendDigests needs: the take, the players, the suppressed addresses and
// email switch, and the batch.
const DIGEST_QUERIES = 5;

/**
 * The daily digest (spec 13): takes every digest-kind notification of the
 * last day not taken yet (DIGEST_KINDS, so kinds added later are in it), and
 * queues each player one email with the items they haven't opened in the
 * app. A player with none gets nothing. The email switch and suppressions
 * apply in the outbox. The emails and the morning's done mark (job_runs)
 * commit together, so the digest goes once a day. Returns how many emails
 * were queued, or null when the run has no room for it.
 */
export async function sendDigests(now: Date, budget: Budget): Promise<number | null> {
  if (!fits(budget, DIGEST_QUERIES)) return null;
  const taken = await db
    .update(notifications)
    .set({ digestedAt: now })
    .where(
      and(
        isNull(notifications.digestedAt),
        inArray(notifications.kind, [...DIGEST_KINDS]),
        gt(notifications.createdAt, new Date(now.getTime() - DIGEST_WINDOW_MS)),
      ),
    )
    .returning({
      id: notifications.id,
      userId: notifications.userId,
      title: notifications.title,
      body: notifications.body,
      url: notifications.url,
      readAt: notifications.readAt,
    });
  const byUser = new Map<string, DigestItem[]>();
  for (const { userId, ...item } of taken) (byUser.get(userId) ?? byUser.set(userId, []).get(userId)!).push(item);
  const wanted = [...byUser].flatMap(([userId, items]) => {
    const list = digestItems(items);
    return list ? [{ userId, items: list }] : [];
  });
  const people = new Map<string, { email: string; name: string }>();
  if (wanted.length > 0)
    for (const u of await db
      .select({ id: users.id, email: users.email, name: users.name })
      .from(users)
      .where(
        and(
          // The players whose items this run took (no list of ids bound).
          inArray(users.id, db.select({ id: notifications.userId }).from(notifications).where(eq(notifications.digestedAt, now))),
          // An organizer decision on an old match still notifies a deleted
          // account (#152); it gets no digest.
          isNull(users.deletedAt),
        ),
      ))
      people.set(u.id, { email: u.email, name: u.name || "" });
  const emails = wanted.flatMap((w): ReminderEmail[] => {
    const p = people.get(w.userId);
    return p ? [{ kind: "match_digest", toEmail: p.email, input: { to: p.name || "Játékos", items: w.items } }] : [];
  });
  const [inserts] = await reminderEmailInserts([emails]);
  await db.batch([morningDone(now), ...inserts]);
  rememberMorningDone(now);
  return emails.length;
}

const morningDone = (now: Date) => db.insert(jobRuns).values({ key: morningKey(now), doneAt: now }).onConflictDoNothing();

// The morning this isolate last saw done (#279). A run that finds the
// morning's done mark, or writes it, remembers it, so a later run of the same
// morning knows without a query that there is nothing left to make, even
// with no room left. A morning only ever becomes done (job_runs rows are not
// removed), so what is remembered stays true. An isolate that hasn't seen the
// mark yet still has to look, so its first run of a morning with no room left
// still says the reminders are left for the next run.
let doneMorning: string | null = null;
const rememberMorningDone = (now: Date) => {
  doneMorning = morningKey(now);
};
const knownMorningDone = (now: Date) => doneMorning === morningKey(now);
/** Forgets the remembered morning; for tests that start a new database. */
export function forgetMorningDone(): void {
  doneMorning = null;
}

async function morningFinished(now: Date): Promise<boolean> {
  if (knownMorningDone(now)) return true;
  const [row] = await db.select({ key: jobRuns.key }).from(jobRuns).where(eq(jobRuns.key, morningKey(now)));
  if (row) rememberMorningDone(now);
  return !!row;
}

// What a run needs to read the running matches (the matches, their groups'
// players, their logs and venues; more for a large league, so it is only a
// floor: the steps after it check again).
const RUNNING_QUERIES = 5;

/**
 * The cron's part (#31): from 07:00 Budapest the day's digest reminders, then
 * the digest, once a day (in the first run that finishes them, until noon);
 * from 18:00 to 21:00 "holnap meccs"; Sunday 18:00 and Monday 08:00 result
 * nudges (#454). Other runs do nothing. `emails` says which of the two emails
 * go out (MATCH_REMINDER_EMAILS: none for now, #191); the items and pushes go
 * out either way. A digest left off takes nothing, so switched back on it
 * starts from the last day's items. Returns the log line, also when the run
 * left work for the next one (#183).
 */
export async function runMatchReminders(
  now = new Date(),
  budget: Budget = { run: new RunBudget(), keep: { queries: 0, calls: 0 } },
  emails = MATCH_REMINDER_EMAILS,
): Promise<string | null> {
  const tomorrow = isTomorrowRun(now);
  const nudge = isResultNudgeRun(now);
  if (!isMorningRun(now) && !tomorrow && !nudge) return null;
  // A morning already done has nothing to leave for the next run (#279).
  if (!tomorrow && !nudge && knownMorningDone(now)) return null;
  // Every run that has no room says so (#222), the morning's first check
  // included.
  const noRoom = "match reminders: no room in this run; left for the next one";
  if (!fits(budget, 1)) return noRoom;
  const morning = isMorningRun(now) && !(await morningFinished(now));
  if (!morning && !tomorrow && !nudge) return null;
  const done: string[] = [];
  const left: string[] = [];
  if (!fits(budget, RUNNING_QUERIES)) return noRoom;
  const running = await runningMatches(now);
  if (morning) {
    const reminders = await queueDigestReminders(now, running, budget);
    if (reminders.sent) done.push(`${reminders.sent} match reminders`);
    if (reminders.left) left.push(`${reminders.left} matches' reminders`);
    const resultReminders = await queueResultReminders(now, running, budget);
    if (resultReminders.sent) done.push(`result reminders for ${resultReminders.sent} matches`);
    if (resultReminders.left) left.push(`result reminders for ${resultReminders.left} matches`);
    if (!reminders.left && !resultReminders.left) {
      if (emails.digest) {
        const digests = await sendDigests(now, budget);
        if (digests === null) left.push("the digest");
        else done.push(`${digests} digest emails`);
      } else if (fits(budget, 1)) {
        await morningDone(now);
        rememberMorningDone(now);
      } else {
        left.push("the morning's done mark");
      }
    }
  }
  if (nudge) {
    const n = await queueResultNudges(now, running, budget);
    if (n.sent) done.push(`result nudges for ${n.sent} matches`);
    if (n.left) left.push(`result nudges for ${n.left} matches`);
  }
  if (tomorrow) {
    const t = await queueTomorrowReminders(now, running, budget, emails.tomorrow);
    if (t.sent) done.push(`holnap meccs for ${t.sent} matches`);
    if (t.left) left.push(`holnap meccs for ${t.left} matches`);
  }
  const parts = [done.join(", "), left.length ? `left for the next run (run limits): ${left.join(", ")}` : ""].filter(Boolean);
  return parts.length ? parts.join("; ") : null;
}

// --- Manual result reminder on the organizer round page (#459) ---------------

export type ManualMatchReminderInfo = {
  eligible: boolean;
  inCooldown: boolean;
  openNoShow: boolean;
  lastSentAt: Date | null;
  recipientCount: number;
};

export type RoundManualResultReminderState = {
  beforeResolution: boolean;
  eligibleMatchIds: number[];
  recipientCount: number;
  lastSentAt: Date | null;
  byMatch: Record<number, ManualMatchReminderInfo>;
};

type PhaseMatchState = {
  id: number;
  slot: Date | null;
  eligible: boolean;
  inCooldown: boolean;
  openNoShow: boolean;
  lastSentAt: Date | null;
  hasSlotZero: boolean;
  pairs: { a: PairPlayers["players"]; b: PairPlayers["players"] };
  activePlayers: PairPlayers["players"][number][];
};

function chunkIds(list: readonly number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < list.length; i += ID_CHUNK) out.push(list.slice(i, i + ID_CHUNK));
  return out;
}

async function phaseScheduledMatches(seasonId: number, phaseNumber: number, now: Date) {
  const [phaseRow] = await db
    .select({ deadline: seasonPhases.deadline })
    .from(seasonPhases)
    .where(and(eq(seasonPhases.seasonId, seasonId), eq(seasonPhases.number, phaseNumber)))
    .limit(1);
  const rows = await db
    .select({ match: matches })
    .from(matches)
    .innerJoin(groups, eq(groups.id, matches.groupId))
    .where(and(eq(groups.seasonId, seasonId), eq(groups.phase, phaseNumber), isNotNull(groups.publishedAt)));
  const deadline = phaseRow?.deadline ?? rows[0]?.match.deadline ?? null;
  const beforeResolution = deadline !== null && now.getTime() < resolutionDue(deadline).getTime();
  if (rows.length === 0) return { deadline, beforeResolution, items: [] as PhaseMatchState[] };

  const groupIds = [...new Set(rows.map((r) => r.match.groupId))];
  const matchIds = rows.map((r) => r.match.id);
  const members = new Map<number, PairPlayers[]>();
  for (const part of chunkIds(groupIds)) {
    for (const [gid, list] of await groupMembers(part)) members.set(gid, list);
  }
  const events = new Map<number, StoredEvent[]>();
  const openNoShows = new Set<number>();
  const reminderRows = new Map<number, { slot: number; sentAt: Date }[]>();
  for (const part of chunkIds(matchIds)) {
    const [evMap, noShowRows, remRows] = await Promise.all([
      eventsOf(part),
      db
        .selectDistinct({ matchId: noShowReports.matchId })
        .from(noShowReports)
        .where(and(inArray(noShowReports.matchId, part), eq(noShowReports.status, "open"))),
      db
        .select({ matchId: matchReminders.matchId, slot: matchReminders.slot, sentAt: matchReminders.sentAt })
        .from(matchReminders)
        .where(and(inArray(matchReminders.matchId, part), eq(matchReminders.kind, "match_result_reminder"))),
    ]);
    for (const [id, list] of evMap) events.set(id, list);
    for (const r of noShowRows) openNoShows.add(r.matchId);
    for (const r of remRows) {
      const list = reminderRows.get(r.matchId) ?? reminderRows.set(r.matchId, []).get(r.matchId)!;
      list.push({ slot: r.slot, sentAt: r.sentAt });
    }
  }

  const items: PhaseMatchState[] = [];
  for (const { match: m } of rows) {
    const pairsOf = members.get(m.groupId) ?? [];
    const a = pairsOf.find((p) => p.pairId === m.pairA);
    const b = pairsOf.find((p) => p.pairId === m.pairB);
    if (!a || !b) continue;
    const withdrawn = a.withdrawn || b.withdrawn;
    const state = schedulingState((events.get(m.id) ?? []).map((e) => toSchedulingEvent(e, m.pairA)), now);
    const openNoShow = openNoShows.has(m.id);
    const active = [...a.players, ...b.players].filter((p) => !isAnonymizedEmail(p.email));
    const rems = reminderRows.get(m.id) ?? [];
    const lastSentAt =
      rems.length > 0 ? new Date(Math.max(...rems.map((r) => r.sentAt.getTime()))) : null;
    const hasSlotZero = rems.some((r) => r.slot === 0);
    const inCooldown = manualResultReminderInCooldown(lastSentAt, now);
    const eligible =
      active.length > 0 &&
      manualResultReminderEligible(
        { status: m.status, state, deadline: deadline ?? m.deadline, withdrawn, openNoShow },
        now,
      );
    items.push({
      id: m.id,
      slot: state.status === "scheduled" ? state.slot : null,
      eligible,
      inCooldown,
      openNoShow,
      lastSentAt,
      hasSlotZero,
      pairs: { a: a.players, b: b.players },
      activePlayers: active,
    });
  }
  return { deadline, beforeResolution, items };
}

export async function roundManualResultReminderState(
  seasonId: number,
  phaseNumber: number,
  now = new Date(),
): Promise<RoundManualResultReminderState> {
  const { beforeResolution, items } = await phaseScheduledMatches(seasonId, phaseNumber, now);
  const byMatch: Record<number, ManualMatchReminderInfo> = {};
  const eligibleMatchIds: number[] = [];
  const recipientIds = new Set<string>();
  let latestSentMs = 0;

  for (const m of items) {
    byMatch[m.id] = {
      eligible: m.eligible,
      inCooldown: m.inCooldown,
      openNoShow: m.openNoShow,
      lastSentAt: m.lastSentAt,
      recipientCount: m.activePlayers.length,
    };
    if (m.eligible && !m.inCooldown) {
      eligibleMatchIds.push(m.id);
      for (const p of m.activePlayers) recipientIds.add(p.id);
    }
    if (m.lastSentAt && (m.eligible || m.inCooldown || m.openNoShow) && m.lastSentAt.getTime() > latestSentMs) {
      latestSentMs = m.lastSentAt.getTime();
    }
  }

  return {
    beforeResolution,
    eligibleMatchIds,
    recipientCount: recipientIds.size,
    lastSentAt: latestSentMs > 0 ? new Date(latestSentMs) : null,
    byMatch,
  };
}

export async function sendManualResultReminders(input: {
  actorId: string;
  leagueId: number;
  seasonId: number;
  phaseNumber: number;
  matchId?: number;
  now?: Date;
}): Promise<{ ok: true; matches: number; recipients: number; notice: string } | { ok: false; error: string }> {
  const now = input.now ?? new Date();
  const { beforeResolution, items } = await phaseScheduledMatches(input.seasonId, input.phaseNumber, now);
  if (!beforeResolution) {
    return { ok: false, error: "A kör határideje után már nem küldhető eredmény-emlékeztető." };
  }
  if (input.matchId !== undefined) {
    const target = items.find((m) => m.id === input.matchId);
    if (!target) return { ok: false, error: "Nem található ilyen meccs ebben a körben." };
    if (target.openNoShow) return { ok: false, error: "Ehhez a meccshez nyitott „Nem jöttek el” jelentés tartozik." };
    if (!target.eligible) return { ok: false, error: "Ehhez a meccshez most nem küldhető eredmény-emlékeztető." };
    if (target.inCooldown) return { ok: false, error: "Az elmúlt 6 órában már küldtél eredmény-emlékeztetőt ehhez a meccshez." };
  }

  const candidates = items.filter((m) => m.eligible && (input.matchId === undefined || m.id === input.matchId));
  if (candidates.length === 0) {
    return { ok: false, error: "Nincs olyan meccs, amihez most eredmény-emlékeztetőt lehetne küldeni." };
  }
  const toSend = candidates.filter((m) => !m.inCooldown);
  if (toSend.length === 0) {
    return { ok: false, error: "Az elmúlt 6 órában már küldtél eredmény-emlékeztetőt ezekhez a meccsekhez." };
  }

  const recipients = new Set<string>();
  const claims: Claim[] = [];
  const cooldownSlot = Math.max(1, Math.floor(now.getTime() / MANUAL_RESULT_REMINDER_COOLDOWN_MS));
  const notificationMessages: { userId: string; message: Message }[] = [];
  const emailMessages: { toEmail: string; input: { to: string; opponents: string; slot: Date; matchId: number } }[] = [];

  for (const m of toSend) {
    if (!m.slot) continue;
    claims.push({
      matchId: m.id,
      kind: "match_result_reminder",
      slot: m.hasSlotZero ? cooldownSlot : 0,
    });
    const msg = resultReminderMessage({ matchId: m.id });
    for (const p of m.activePlayers) {
      recipients.add(p.id);
      notificationMessages.push({ userId: p.id, message: msg });
    }
    for (const [ours, theirs] of [
      [m.pairs.a, m.pairs.b],
      [m.pairs.b, m.pairs.a],
    ] as const) {
      const opponents = theirs.map((t) => t.name).join(" és ");
      for (const p of ours) {
        if (isAnonymizedEmail(p.email)) continue;
        emailMessages.push({
          toEmail: p.email,
          input: { to: p.firstName || p.name, opponents, slot: m.slot, matchId: m.id },
        });
      }
    }
  }

  const statements: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < claims.length; i += MATCH_CHUNK) {
    statements.push(
      db.insert(matchReminders).values(claims.slice(i, i + MATCH_CHUNK).map((c) => ({ ...c, sentAt: now }))),
    );
  }
  statements.push(
    auditEntry({
      actorId: input.actorId,
      action: "match.result_reminder",
      target: input.matchId !== undefined ? `match:${input.matchId}` : `season:${input.seasonId}`,
      detail: `phase:${input.phaseNumber} matches:${toSend.length} recipients:${recipients.size}`,
      leagueId: input.leagueId,
      at: now,
    }),
  );

  const [first, ...rest] = statements;
  try {
    await db.batch([first!, ...rest]);
  } catch (e) {
    if (/UNIQUE constraint failed/i.test(String(e))) {
      return { ok: false, error: "Az emlékeztető küldése már folyamatban van vagy nemrég elküldtük." };
    }
    throw e;
  }

  await notifyPlayers("match_result_reminder", notificationMessages, now);
  await queueMatchResultReminders(emailMessages);

  return {
    ok: true,
    matches: toSend.length,
    recipients: recipients.size,
    notice: `Elküldtük az eredmény-emlékeztetőt (${toSend.length} meccs, ${recipients.size} játékos).`,
  };
}

