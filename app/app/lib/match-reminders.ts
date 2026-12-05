// Match reminders and the daily digest (#31, spec 13): which reminder is due
// for a match, when the cron sends what, and the texts. Pure (no I/O);
// the D1 side is match-reminders.server.ts. Times are Budapest wall-clock
// days and hours, so the daylight-saving change moves nothing (D75).

import { addDays, budapestClock, budapestDay, resolutionDue, type SchedulingEventKind, type SchedulingState } from "@padel-liga/rules";

import { formatClockTime, formatDeadline, formatWeekdayDate } from "./format";
import { withArticle } from "./groups";
import { venueLine } from "./matches";
import type { Message } from "./notifications";

// The morning's work (the day's reminders, then the digest) starts in the
// first cron run of this Budapest hour, so their pushes come then too.
export const MORNING_FIRST_HOUR = 7;
// "Holnap meccs" goes out in the first run from 18:00 to 21:00 Budapest the
// day before the slot.
export const TOMORROW_FIRST_HOUR = 18;
export const TOMORROW_LAST_HOUR = 21;
// Which of the cron's match emails go out (#191, D83). Both are off before
// round 1: fewer automatic emails. The reminder items, their pushes and
// "holnap meccs" in the app and by push stay. Set one to true to send that
// email again; nothing else changes.
export const MATCH_REMINDER_EMAILS: Readonly<{ digest: boolean; tomorrow: boolean }> = { digest: false, tomorrow: false };
// The digest collects the items of the last day; a margin of an hour, since
// each item is collected once anyway (notifications.digested_at).
export const DIGEST_WINDOW_MS = 25 * 60 * 60 * 1000;

// The Budapest hour of `now`, 0–23.
export function budapestHour(now: Date): number {
  return Math.floor(budapestClock(now).minutes / 60);
}

// The cron runs every 10 minutes (#183, D84), so "the 21:00 run" is the last
// one that sends "holnap meccs": from 18:00 to 21:00 sharp.
export const isTomorrowRun = (now: Date) => {
  const m = budapestClock(now).minutes;
  return m >= TOMORROW_FIRST_HOUR * 60 && m <= TOMORROW_LAST_HOUR * 60;
};

// The day's digest reminders and digest are made in the first run from 07:00;
// a run that couldn't finish them within its limits (#183) leaves them to the
// next ones, until noon. Done once per Budapest day (job_runs, morningKey).
export const MORNING_LAST_HOUR = 11;
export const isMorningRun = (now: Date) => {
  const h = budapestHour(now);
  return h >= MORNING_FIRST_HOUR && h <= MORNING_LAST_HOUR;
};
export const morningKey = (now: Date) => `morning:${budapestDay(now)}`;

// The digest reminders (spec 13), latest first: when several are due at once
// (a missed run), only the latest goes out and the others count as sent.
export const DIGEST_REMINDERS = ["match_deadline_soon", "match_week_end", "match_no_proposal"] as const;
export type DigestReminder = (typeof DIGEST_REMINDERS)[number];

// The statuses of a match that still needs playing. Anything else (a result
// waiting, disputed or final, #28/#29) is played or resolved: no reminder.
const UNPLAYED = ["open", "scheduled"];

export type ReminderMatch = {
  week: number;
  // The phase's first Monday, 00:00 Budapest, and its deadline.
  phaseStartsAt: Date;
  deadline: Date;
  status: string;
  state: SchedulingState;
  kinds: readonly SchedulingEventKind[]; // the log so far
};

/**
 * The digest reminders due for a match on the Budapest day of `now`, latest
 * first (spec 13, #31):
 * - match_no_proposal: from Wednesday of its scheduled week (2 days in), if
 *   neither pair has proposed or recorded a time yet;
 * - match_week_end: from the Monday after its scheduled week, if it isn't
 *   scheduled; never for the last week, whose end is the deadline;
 * - match_deadline_soon: from the Thursday before the deadline's Sunday (3
 *   days before), if it isn't scheduled.
 * None after the deadline or for a played or resolved match. Whether one
 * already went out is the caller's (match_reminders).
 */
export function dueReminders(m: ReminderMatch, now: Date): DigestReminder[] {
  if (now.getTime() >= m.deadline.getTime() || !UNPLAYED.includes(m.status)) return [];
  const today = budapestDay(now);
  const weekStart = addDays(budapestDay(m.phaseStartsAt), (m.week - 1) * 7);
  const deadlineDay = budapestDay(m.deadline);
  const scheduled = m.state.status === "scheduled";
  const due: DigestReminder[] = [];
  if (!scheduled && today >= addDays(deadlineDay, -3)) due.push("match_deadline_soon");
  const weekEnd = addDays(weekStart, 7);
  if (!scheduled && weekEnd <= deadlineDay && today >= weekEnd) due.push("match_week_end");
  const proposed = m.kinds.some((k) => k === "proposal" || k === "counter_proposal" || k === "agreed_time");
  if (!scheduled && !proposed && today >= addDays(weekStart, 2)) due.push("match_no_proposal");
  return due;
}

// Whether the "holnap meccs" reminder is due: a scheduled, unplayed match
// whose slot is on the next Budapest day, in an evening run (spec 13).
export function tomorrowDue(m: Pick<ReminderMatch, "status" | "state">, now: Date): boolean {
  if (m.state.status !== "scheduled" || !UNPLAYED.includes(m.status) || !isTomorrowRun(now)) return false;
  return budapestDay(m.state.slot) === addDays(budapestDay(now), 1) && m.state.slot.getTime() > now.getTime();
}

export type ResultReminderMatch = {
  status: string;
  state: SchedulingState;
  deadline: Date;
  withdrawn?: boolean;
  openNoShow?: boolean;
};

/**
 * Whether the one-time result reminder (#430) is due for a match:
 * - has an agreed time (accepted slot or fixed agreed time, D148) that has started;
 * - still has no result (status open/scheduled; not result_pending/disputed/final);
 * - neither pair withdrawn, no open "Nem jöttek el" report;
 * - the round's deadline resolution hasn't run yet (now < resolutionDue(deadline));
 * - it is at least the 2nd Budapest morning after the agreed time's day (e.g. Tue 18:00 -> Thu 07:00).
 * Whether it already went out (at most once per match, slot = 0) is the caller's.
 */
export function resultReminderDue(m: ResultReminderMatch, now: Date): boolean {
  if (m.withdrawn || m.openNoShow) return false;
  if (!UNPLAYED.includes(m.status) || m.state.status !== "scheduled") return false;
  if (now.getTime() >= resolutionDue(m.deadline).getTime()) return false;
  if (m.state.slot.getTime() > now.getTime()) return false;
  return budapestDay(now) >= addDays(budapestDay(m.state.slot), 2);
}

export const MANUAL_RESULT_REMINDER_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/**
 * Whether an organizer can manually trigger a result reminder for this match (#459):
 * agreed slot has started, no result recorded yet, neither pair withdrawn, no
 * open "Nem jöttek el" report, and deadline resolution has not run yet.
 */
export function manualResultReminderEligible(m: ResultReminderMatch, now: Date): boolean {
  if (m.withdrawn || m.openNoShow) return false;
  if (!UNPLAYED.includes(m.status) || m.state.status !== "scheduled") return false;
  if (now.getTime() >= resolutionDue(m.deadline).getTime()) return false;
  return m.state.slot.getTime() <= now.getTime();
}

export function manualResultReminderInCooldown(lastSentAt: Date | null, now: Date): boolean {
  return lastSentAt !== null && now.getTime() - lastSentAt.getTime() < MANUAL_RESULT_REMINDER_COOLDOWN_MS;
}

export type ResultNudgeKind = "match_result_nudge_sun" | "match_result_nudge_mon";

/**
 * Sunday 18:00 and Monday 08:00 Budapest nudges (#454) for scheduled matches
 * still without a result:
 * - match_result_nudge_sun: on the deadline's day from 18:00 until deadline;
 * - match_result_nudge_mon: on the resolution day (Monday) from 08:00 until 12:00.
 */
export function resultNudgeDue(m: ResultReminderMatch, now: Date): ResultNudgeKind | null {
  if (m.withdrawn || m.openNoShow) return null;
  if (!UNPLAYED.includes(m.status) || m.state.status !== "scheduled") return null;
  const runAt = resolutionDue(m.deadline);
  if (now.getTime() >= runAt.getTime()) return null;
  const today = budapestDay(now);
  const hour = budapestHour(now);
  if (today === budapestDay(m.deadline) && hour >= 18 && now.getTime() < m.deadline.getTime()) {
    return "match_result_nudge_sun";
  }
  if (today === budapestDay(runAt) && hour >= 8) {
    return "match_result_nudge_mon";
  }
  return null;
}

export const isResultNudgeRun = (now: Date) => {
  const day = budapestDay(now);
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  const h = budapestHour(now);
  return (weekday === 0 && h >= 18) || (weekday === 1 && h >= 8 && h < 12);
};

// --- Texts -------------------------------------------------------------------
// In the app, by push and in the digest; no names (a lock screen is not a
// private place). Each links to the match page.

const matchUrl = (matchId: number) => `/matches/${matchId}`;
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function reminderMessage(kind: DigestReminder, input: { matchId: number; week: number; deadline: Date }): Message {
  const url = matchUrl(input.matchId);
  // "Az 1." / "A 2."
  const week = capitalize(withArticle(input.week));
  switch (kind) {
    case "match_no_proposal":
      return {
        title: "Még nincs időpont-ajánlat",
        body: `${week} heti meccsetekre még senki nem ajánlott időpontot. Ajánljatok most, vagy rögzítsétek, ha már megbeszéltétek.`,
        url,
      };
    case "match_week_end":
      return {
        title: "Pótoljátok a kör végéig",
        body: `${week} heti meccsetek még nincs lefixálva. Határidő: ${formatDeadline(input.deadline)}.`,
        url,
      };
    case "match_deadline_soon":
      return {
        title: "3 nap a határidőig",
        body: `${week} heti meccsetek még nincs lefixálva, a határidő ${formatDeadline(input.deadline)}. Ha addig nem játsszátok le, a szabályzat szerint dől el, akár játék nélküli vereséggel.`,
        url,
      };
  }
}

// "Holnap (nov. 12., csütörtök) 18:00, Ace Padel, 2-es pálya. Jó játékot!" (#184)
export function tomorrowMessage(input: { matchId: number; slot: Date; venue: string | null; court: string | null }): Message {
  const where = venueLine(input.venue, input.court);
  return {
    title: "Holnap meccs",
    body: `Holnap (${formatWeekdayDate(input.slot)}) ${formatClockTime(input.slot)}${where ? `, ${where}` : ""}. Jó játékot!`,
    url: matchUrl(input.matchId),
  };
}

// One-time reminder to enter the result 2nd morning after agreed time (#430).
// Short, informal, no names or score.
export function resultReminderMessage(input: { matchId: number }): Message {
  return {
    title: "Megvolt a meccsetek?",
    body: "Írjátok be az eredményt a meccs oldalán.",
    url: matchUrl(input.matchId),
  };
}

// Sunday 18:00 and Monday 08:00 nudges for matches with an agreed time and no result (#454).
export function resultNudgeMessage(kind: ResultNudgeKind, input: { matchId: number }): Message {
  return kind === "match_result_nudge_sun"
    ? {
        title: "Írjátok be az eredményt",
        body: "Ma éjfélig játszhattok, az eredményt holnap 12:00-ig írjátok be.",
        url: matchUrl(input.matchId),
      }
    : {
        title: "Utolsó órák az eredmény beírására",
        body: "12:00-ig írjátok be az eredményt, utána a meccs elmaradtnak számít.",
        url: matchUrl(input.matchId),
      };
}

// One digest per player (spec 13): only the items not opened in the app yet,
// oldest first. Null: nothing to send that day.
export type DigestItem = Message & { id: number; readAt: Date | null };

export function digestItems(items: readonly DigestItem[]): Message[] | null {
  const unread = items
    .filter((i) => i.readAt === null)
    .sort((a, b) => a.id - b.id)
    .map(({ title, body, url }) => ({ title, body, url }));
  return unread.length > 0 ? unread : null;
}
