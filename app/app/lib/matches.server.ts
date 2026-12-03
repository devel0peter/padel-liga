import {
  acceptErrors,
  agreedFixAt,
  budapestTime,
  agreedTimeErrors,
  budapestDay,
  autoAcceptAt,
  isLateCancel,
  mergeRanges,
  proposalErrors,
  proposalKind,
  resolutionCutoff,
  resultActions,
  resultWindowClosed,
  SCHEDULING_EVENT_KINDS,
  schedulingActions,
  schedulingState,
  contactDue,
  DIVISION_NAMES,
  divisionOf,
  unloggedAutoFix,
  type AutoFix,
  type SchedulingActions,
  type SchedulingEvent,
  type ResultState,
  type SchedulingEventKind,
  type SchedulingState,
  type SetGames,
  type Side,
  type SlotError,
  type SlotRange,
} from "@padel-liga/rules";
import { and, asc, count, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import { db } from "~/db/client.server";
import { rowSelect } from "~/db/insert-select";
import { clubs, groupPairs, groups, leagues, matchEvents, matches, noShowReports, pairs, seasonPhases, seasons, users } from "~/db/schema";
import { queueMatchEmails } from "~/lib/email/outbox.server";
import { slotErrorText, storedRanges, toStoredRanges, type StoredSlots } from "~/lib/slot-ranges";
import {
  matchAgreedTimeMessage,
  matchCancelledMessage,
  matchDeclinedMessage,
  matchProposalMessage,
  matchScheduledMessage,
  type Message,
  type PlayerKind,
} from "~/lib/notifications";
import { notifyPlayers } from "~/lib/notifications.server";

import { eventText, fixesAtText, schedulingEmailDue, type ContactChannel } from "./matches";
import { calendarLinks, calendarSlot, type CalendarEvent, type CalendarLinks } from "./calendar";
import { SITE_URL } from "./site";
import { pairName } from "./groups";
import { badgeInitials, teamLabeler } from "./names";
import { COURT_MAX, venueLine } from "./matches";
import { countedOutcome, groupTable, isRanked, isValidOutcome, phaseSpan, type TableRow } from "./ladder";
import { fixtureWeeks, ladderStanding, moveZones, type FixtureWeek, type Zone } from "./fixtures";
import { formatPhone } from "./phone";
import { isAnonymizedEmail } from "./account-deletion";
import { resultOf, resultsOf } from "./result-log.server";
import { decisionText, resultEventText } from "./results";
import { averageElo } from "./season-entries";
import { logError } from "~/lib/log";

// A player's group and matches (#25) and scheduling them (#26) in D1. The
// rules are in packages/rules (slots.ts, scheduling.ts); the texts in
// matches.ts. Phone numbers and email addresses leave this module only for
// the current phase's opponents (spec 3, D135) and, for "Írj mindenkinek",
// the partner (D147); otherwise addresses go only to the outbox.

// `surname`, `firstName`: the name's two parts (#419), for the team label.
export type Person = { id: string; name: string; surname: string | null; firstName: string | null; email: string; phone: string | null };
// `elo`: the pair's rating, the last tiebreak of the table (D20).
// `withdrawn`: taken out of the group mid-phase (#34); its matches there
// don't count and can't be played.
export type PairPlayers = { pairId: number; seed: number; elo: number; players: [Person, Person]; withdrawn: boolean };

const playerA = alias(users, "player_a_user");
const playerB = alias(users, "player_b_user");

const pairPlayerColumns = {
  pairId: pairs.id,
  aId: playerA.id,
  aName: playerA.name,
  aSurname: playerA.surname,
  aFirstName: playerA.firstName,
  aEmail: playerA.email,
  aPhone: playerA.phone,
  aLevel: playerA.level,
  aElo: playerA.elo,
  bLevel: playerB.level,
  bElo: playerB.elo,
  bId: playerB.id,
  bName: playerB.name,
  bSurname: playerB.surname,
  bFirstName: playerB.firstName,
  bEmail: playerB.email,
  bPhone: playerB.phone,
};

type PairPlayerRow = {
  pairId: number;
  aId: string;
  aName: string;
  aSurname: string | null;
  aFirstName: string | null;
  aEmail: string;
  aPhone: string | null;
  bId: string;
  bName: string;
  bSurname: string | null;
  bFirstName: string | null;
  bEmail: string;
  bPhone: string | null;
};

const toPlayers = (r: PairPlayerRow): [Person, Person] => [
  { id: r.aId, name: r.aName || "Névtelen", surname: r.aSurname, firstName: r.aFirstName, email: r.aEmail, phone: r.aPhone },
  { id: r.bId, name: r.bName || "Névtelen", surname: r.bSurname, firstName: r.bFirstName, email: r.bEmail, phone: r.bPhone },
];

// The pairs of these groups with their players, by group, in seed order.
export async function groupMembers(groupIds: number[]): Promise<Map<number, PairPlayers[]>> {
  const out = new Map<number, PairPlayers[]>();
  if (groupIds.length === 0) return out;
  const rows = await db
    .select({ groupId: groupPairs.groupId, seed: groupPairs.seed, withdrawnAt: groupPairs.withdrawnAt, ...pairPlayerColumns })
    .from(groupPairs)
    .innerJoin(pairs, eq(pairs.id, groupPairs.pairId))
    .innerJoin(playerA, eq(playerA.id, pairs.playerA))
    .innerJoin(playerB, eq(playerB.id, pairs.playerB))
    .where(inArray(groupPairs.groupId, groupIds))
    .orderBy(asc(groupPairs.groupId), asc(groupPairs.seed));
  for (const r of rows) {
    const list = out.get(r.groupId) ?? out.set(r.groupId, []).get(r.groupId)!;
    list.push({
      pairId: r.pairId,
      seed: r.seed,
      elo: averageElo({ elo: r.aElo, level: r.aLevel }, { elo: r.bElo, level: r.bLevel }) ?? 0,
      players: toPlayers(r),
      withdrawn: r.withdrawnAt !== null,
    });
  }
  return out;
}

export type StoredEvent = {
  id: number;
  matchId: number;
  pairId: number;
  userId: string | null;
  userName: string | null;
  kind: SchedulingEventKind;
  slots: StoredSlots | null;
  slot: Date | null;
  clubId: number | null;
  court: string | null;
  // "contacted": the channel, "sms" or "email" (D148).
  note: string | null;
  at: Date;
};

// A line the system wrote, not a player (D148: an agreed time fixed by itself).
export const isSystemEvent = (e: Pick<StoredEvent, "kind">) => e.kind === "agreed_auto_fixed";

// Who a log line names: the player, or the system for its own lines.
export const eventWho = (e: Pick<StoredEvent, "kind" | "userName">) => (isSystemEvent(e) ? "Padelpárbaj" : e.userName || "Törölt játékos");

// A scheduling step's log line (matches.ts eventText) with its venue's name.
export const storedEventText = (e: StoredEvent, venues: ReadonlyMap<number, string>) =>
  eventText({
    kind: e.kind,
    at: e.at,
    ranges: e.slots ? storedRanges(e.slots) : null,
    slot: e.slot,
    venue: e.clubId ? (venues.get(e.clubId) ?? null) : null,
    court: e.court,
    note: e.note,
  });

export async function eventsOf(matchIds: number[]): Promise<Map<number, StoredEvent[]>> {
  const out = new Map<number, StoredEvent[]>();
  if (matchIds.length === 0) return out;
  const rows = await db
    .select({
      id: matchEvents.id,
      matchId: matchEvents.matchId,
      pairId: matchEvents.pairId,
      userId: matchEvents.userId,
      userName: users.name,
      kind: matchEvents.kind,
      slots: matchEvents.slots,
      slot: matchEvents.slot,
      clubId: matchEvents.clubId,
      court: matchEvents.court,
      note: matchEvents.note,
      at: matchEvents.at,
    })
    .from(matchEvents)
    .leftJoin(users, eq(users.id, matchEvents.userId))
    // Result steps (#28) are read by result-log.server.ts.
    .where(and(inArray(matchEvents.matchId, matchIds), inArray(matchEvents.kind, [...SCHEDULING_EVENT_KINDS])))
    .orderBy(asc(matchEvents.id));
  for (const r of rows) (out.get(r.matchId) ?? out.set(r.matchId, []).get(r.matchId)!).push({ ...r, kind: r.kind as SchedulingEventKind });
  return out;
}

export const toSchedulingEvent = (e: StoredEvent, pairA: number): SchedulingEvent => ({
  kind: e.kind,
  side: e.pairId === pairA ? "a" : "b",
  at: e.at,
  ranges: e.slots ? storedRanges(e.slots) : null,
  slot: e.slot,
  clubId: e.clubId,
  court: e.court,
});

export async function clubNames(ids: (number | null | undefined)[]): Promise<Map<number, string>> {
  const wanted = [...new Set(ids.filter((id): id is number => typeof id === "number"))];
  if (wanted.length === 0) return new Map();
  const rows = await db.select({ id: clubs.id, name: clubs.name }).from(clubs).where(inArray(clubs.id, wanted));
  return new Map(rows.map((r) => [r.id, r.name]));
}

// How many published groups the phase has, for the division (spec 4).
export async function groupCount(seasonId: number, phase: number): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(groups)
    .where(and(eq(groups.seasonId, seasonId), eq(groups.phase, phase), isNotNull(groups.publishedAt)));
  return row?.n ?? 0;
}

// --- Kezdőlap (#25) -----------------------------------------------------------

// The other pair's players while their match is to be played (D135): the
// phone, tap to call, and the email address; an anonymized account's address
// (account-deletion.ts) is none.
export type Opponent = { name: string; phone: string; email: string | null };

const contactOf = (p: Person): Opponent => ({
  name: p.name,
  phone: formatPhone(p.phone),
  email: isAnonymizedEmail(p.email) ? null : p.email,
});

// "Írj mindenkinek" (D147): the match's other three players, the partner
// (whose contact Párod shows anyway, D121) and the two opponents, never the
// viewer; a deleted account is left out. With both pairs' names, the
// viewer's pair and the viewer first, for the text. Only where the
// opponents' contacts show, and not once the result is final.
export type GroupMessageData = { to: Opponent[]; us: string[]; them: string[] };

function groupMessageOf(ours: readonly Person[], theirs: readonly Person[], userId: string): GroupMessageData {
  const partner = ours.filter((p) => p.id !== userId);
  return {
    to: [...partner, ...theirs].filter((p) => !isAnonymizedEmail(p.email)).map(contactOf),
    us: [...ours.filter((p) => p.id === userId), ...partner].map((p) => p.name),
    them: theirs.map((p) => p.name),
  };
}

// A pair's badge (#420, TeamBadge): the pair id picks the colour.
export type TeamBadgeData = { pairId: number; initials: [string, string] };

const badgeOf = (p: PairPlayers): TeamBadgeData => ({ pairId: p.pairId, initials: [badgeInitials(p.players[0]), badgeInitials(p.players[1])] });

export type HomeMatch = {
  id: number;
  week: number;
  // The other pair: names, phones and email addresses (only the current phase is listed here).
  opponents: string;
  // The other pair's badge (#420): its id (the colour) and its players' initials.
  badge: TeamBadgeData | null;
  contacts: Opponent[];
  // Írj mindenkinek (D147); null once the result is final.
  message: GroupMessageData | null;
  side: Side;
  state: SchedulingState;
  venue: string | null;
  // The result, once recorded (#28).
  result: ResultState;
  // Its round's set format (D173), for the walkover score in the status.
  setGames: SetGames;
};

export type HomeGroup = {
  groupId: number;
  // The player's own pair in it.
  pairId: number;
  seasonId: number;
  league: string;
  /** The public league page is /league/<leagueSlug>. */
  leagueSlug: string;
  season: string;
  phase: number;
  number: number;
  groupCount: number;
  // "Bronz" (spec 4): the group's division now.
  division: string;
  phaseStartsAt: Date;
  deadline: Date;
  // The week being played (1–3); null before the round starts and during an extension (#356).
  week: number | null;
  // Every pair of the group in table order (#201), names only; `mine` marks
  // the player's. The table is the public league page's, from final results
  // only; before any result every `matches` is 0 and the order is the table's
  // tiebreak alone: Elo, then seed (groupStandings). A
  // pair withdrawn mid-phase (#34) is not in it, with all of its matches.
  // `label`: the team label (#419), the clash rule over the whole group.
  pairs: (TableRow & { label: string; mine: boolean; zone: Zone })[];
  // False before any final result: the order is only the seeding (D85).
  ranked: boolean;
  // "még 1 feljutás a divízió éléig, 3 kör van hátra" (spec 14).
  standing: string;
  // The whole group's matches by week (D133); the pair's own link to their page.
  fixtures: FixtureWeek[];
  // The pairs withdrawn mid-phase (#34), by name, shown below the table.
  withdrawn: string[];
  matches: HomeMatch[];
};

/**
 * The player's groups in the current phase (published, deadline not passed),
 * one per league, with every match of their pair. Empty before the groups are
 * out and after the phase ends; past phases never show phone numbers. A pair
 * withdrawn mid-phase (#34) has no group any more, and its matches leave the
 * other pairs' lists.
 */
export async function currentGroups(userId: string, now = new Date()): Promise<HomeGroup[]> {
  const mine = await db
    .select({
      groupId: groups.id,
      pairId: pairs.id,
      number: groups.number,
      seasonId: groups.seasonId,
      phase: groups.phase,
      season: seasons.name,
      league: leagues.name,
      leagueSlug: leagues.slug,
      startsAt: seasonPhases.startsAt,
      deadline: seasonPhases.deadline,
      setGames: seasonPhases.setGames,
    })
    .from(groupPairs)
    .innerJoin(groups, eq(groups.id, groupPairs.groupId))
    .innerJoin(pairs, eq(pairs.id, groupPairs.pairId))
    .innerJoin(seasons, eq(seasons.id, groups.seasonId))
    .innerJoin(leagues, eq(leagues.id, seasons.leagueId))
    .innerJoin(seasonPhases, and(eq(seasonPhases.seasonId, groups.seasonId), eq(seasonPhases.number, groups.phase)))
    .where(
      and(
        isNotNull(groups.publishedAt),
        gte(seasonPhases.deadline, now),
        isNull(groupPairs.withdrawnAt),
        or(eq(pairs.playerA, userId), eq(pairs.playerB, userId)),
      ),
    )
    .orderBy(asc(leagues.name));
  if (mine.length === 0) return [];

  const groupIds = mine.map((g) => g.groupId);
  const members = await groupMembers(groupIds);
  const matchRows = await db
    .select()
    .from(matches)
    .where(inArray(matches.groupId, groupIds))
    .orderBy(asc(matches.week), asc(matches.id));
  const events = await eventsOf(matchRows.map((m) => m.id));
  const states = new Map(
    matchRows.map((m) => [m.id, schedulingState((events.get(m.id) ?? []).map((e) => toSchedulingEvent(e, m.pairA)), now)]),
  );
  // The match's own club too: one given with the result (D146).
  const venues = await clubNames([
    ...[...states.values()].map((s) => (s.status === "to_schedule" ? null : s.clubId)),
    ...matchRows.map((m) => m.clubId),
  ]);
  const venueOf = (m: { id: number; clubId: number | null }) => {
    const state = states.get(m.id)!;
    return (state.status === "to_schedule" ? null : (venues.get(state.clubId ?? -1) ?? null)) ?? (m.clubId ? (venues.get(m.clubId) ?? null) : null);
  };
  const results = await resultsOf(matchRows);

  return Promise.all(
    mine.map(async (g) => {
      const pairsOf = members.get(g.groupId) ?? [];
      const byId = new Map(pairsOf.map((p) => [p.pairId, p]));
      const ours = matchRows.filter((m) => m.groupId === g.groupId && (m.pairA === g.pairId || m.pairB === g.pairId));
      const own = ours.filter((m) => !voided(m, byId));
      const other = (m: { pairA: number; pairB: number }) => byId.get(m.pairA === g.pairId ? m.pairB : m.pairA);
      const groupMatches = matchRows.filter((m) => m.groupId === g.groupId);
      // Only a final outcome counts (#186, #201): the public page's rule.
      const table = groupTable(
        pairsOf.map((p) => ({ id: p.pairId, elo: p.elo, withdrawn: p.withdrawn })),
        groupMatches.map((m) => ({ a: m.pairA, b: m.pairB, outcome: countedOutcome(m) })),
        g.setGames,
      );
      const ranked = isRanked(table);
      const groupCountNow = await groupCount(g.seasonId, g.phase);
      const zones = moveZones(table.length, g.number, groupCountNow, ranked);
      // One screen (#419): the group's table, matches and withdrawn pairs
      // share the clash rule, so every player of the group counts.
      const label = teamLabeler(pairsOf.flatMap((p) => p.players));
      const labelOf = (pairId: number) => {
        const p = byId.get(pairId);
        return p ? label(p.players) : "";
      };
      // No week is current during an extension (#356).
      const { week, started, extension } = phaseSpan(budapestDay(g.startsAt), budapestDay(g.deadline), budapestDay(now));
      return {
        groupId: g.groupId,
        pairId: g.pairId,
        seasonId: g.seasonId,
        league: g.league,
        leagueSlug: g.leagueSlug,
        season: g.season,
        phase: g.phase,
        number: g.number,
        groupCount: groupCountNow,
        division: DIVISION_NAMES[divisionOf(g.number, groupCountNow)],
        phaseStartsAt: g.startsAt,
        deadline: g.deadline,
        week: started && !extension ? week : null,
        pairs: table.map((row, i) => {
          const p = byId.get(row.pairId)!;
          return { ...row, label: label(p.players), mine: p.pairId === g.pairId, zone: zones[i]! };
        }),
        ranked,
        standing: ladderStanding(g.number, groupCountNow, g.phase),
        fixtures: fixtureWeeks(
          pairsOf.filter((p) => !p.withdrawn).map((p) => ({ id: p.pairId, label: label(p.players) })),
          groupMatches.map((m) => {
            const counted = countedOutcome(m);
            return {
              id: m.id,
              a: m.pairA,
              b: m.pairB,
              week: m.week,
              status: m.status,
              scheduledAt: m.scheduledAt,
              outcome: counted && isValidOutcome(counted, g.setGames) ? counted : null,
              venue: venueOf(m),
            };
          }),
          { phaseStartsAt: g.startsAt, currentWeek: started && !extension ? week : null, mine: g.pairId, setGames: g.setGames },
        ),
        withdrawn: pairsOf.filter((p) => p.withdrawn).map((p) => label(p.players)),
        matches: own.map((m) => {
          const side: Side = m.pairA === g.pairId ? "a" : "b";
          const them = other(m);
          const state = states.get(m.id)!;
          const result = results.get(m.id)?.state ?? { status: "none" as const };
          const us = byId.get(g.pairId);
          return {
            id: m.id,
            week: m.week,
            opponents: them ? labelOf(them.pairId) : "",
            badge: them ? badgeOf(them) : null,
            contacts: (them?.players ?? []).map(contactOf),
            message: them && us && result.status !== "final" ? groupMessageOf(us.players, them.players, userId) : null,
            side,
            state,
            venue: venueOf(m),
            result,
            setGames: g.setGames,
          };
        }),
      };
    }),
  );
}

// --- Reminders (#31) ----------------------------------------------------------

export type RunningMatch = {
  id: number;
  week: number;
  phaseStartsAt: Date;
  deadline: Date;
  status: string;
  state: SchedulingState;
  kinds: SchedulingEventKind[];
  venue: string | null;
  // A "Nem jöttek el" report is waiting for the organizer (#430).
  openNoShow: boolean;
  // Pair a's and pair b's players (emails go only to the outbox).
  pairs: { a: [Person, Person]; b: [Person, Person] };
};

const IDS_PER_QUERY = 90;

function chunked<T>(list: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += IDS_PER_QUERY) out.push(list.slice(i, i + IDS_PER_QUERY));
  return out;
}

/**
 * Every match of a published group whose phase deadline resolution hasn't run
 * yet, with its state, its log's kinds, the venue, whether a no-show report is
 * open, and both pairs' players, for the reminders (#31, #430). A withdrawn
 * pair's matches (#34) are left out. A few queries for the whole league: the
 * matches, then the players and the logs in chunks of 90 ids (D1: 100 bound
 * parameters).
 */
export async function runningMatches(now = new Date()): Promise<RunningMatch[]> {
  const rows = await db
    .select({ match: matches, phaseStartsAt: seasonPhases.startsAt })
    .from(matches)
    .innerJoin(groups, eq(groups.id, matches.groupId))
    .innerJoin(seasonPhases, and(eq(seasonPhases.seasonId, groups.seasonId), eq(seasonPhases.number, groups.phase)))
    .where(and(isNotNull(groups.publishedAt), gte(matches.deadline, resolutionCutoff(now))))
    .orderBy(asc(matches.id));
  if (rows.length === 0) return [];
  const members = new Map<number, PairPlayers[]>();
  for (const ids of chunked([...new Set(rows.map((r) => r.match.groupId))]))
    for (const [groupId, list] of await groupMembers(ids)) members.set(groupId, list);
  const events = new Map<number, StoredEvent[]>();
  for (const ids of chunked(rows.map((r) => r.match.id))) for (const [id, list] of await eventsOf(ids)) events.set(id, list);
  const states = new Map(
    rows.map(({ match: m }) => [m.id, schedulingState((events.get(m.id) ?? []).map((e) => toSchedulingEvent(e, m.pairA)), now)]),
  );
  const hasScheduled = [...states.values()].some((s) => s.status === "scheduled");
  const [venues, openNoShows] = await Promise.all([
    clubNames([...states.values()].map((s) => (s.status === "scheduled" ? s.clubId : null))),
    hasScheduled
      ? db
          .selectDistinct({ matchId: noShowReports.matchId })
          .from(noShowReports)
          .where(eq(noShowReports.status, "open"))
          .then((list) => new Set(list.map((r) => r.matchId)))
      : Promise.resolve(new Set<number>()),
  ]);
  return rows.flatMap(({ match: m, phaseStartsAt }) => {
    const pairsOf = members.get(m.groupId) ?? [];
    const a = pairsOf.find((p) => p.pairId === m.pairA);
    const b = pairsOf.find((p) => p.pairId === m.pairB);
    if (!a || !b || a.withdrawn || b.withdrawn) return [];
    const state = states.get(m.id)!;
    return [
      {
        id: m.id,
        week: m.week,
        phaseStartsAt,
        deadline: m.deadline,
        status: m.status,
        state,
        kinds: (events.get(m.id) ?? []).map((e) => e.kind),
        venue: state.status === "scheduled" ? (venues.get(state.clubId ?? -1) ?? null) : null,
        openNoShow: openNoShows.has(m.id),
        pairs: { a: a.players, b: b.players },
      },
    ];
  });
}

// --- The match page (#26) -----------------------------------------------------

export type MatchContext = {
  match: typeof matches.$inferSelect;
  groupNumber: number;
  groupCount: number;
  league: string;
  leagueId: number;
  leagueSlug: string;
  city: string;
  season: string;
  seasonId: number;
  phase: number;
  phaseStartsAt: Date;
  // The round's set format (D173, #396): what its results are checked against.
  setGames: SetGames;
  pairs: { a: PairPlayers; b: PairPlayers };
  events: StoredEvent[];
  // A pair of the match was withdrawn mid-phase (#34): it doesn't count and
  // takes no step any more.
  voided: boolean;
};

export async function loadMatch(matchId: number): Promise<MatchContext | null> {
  const [row] = await db
    .select({
      match: matches,
      groupNumber: groups.number,
      seasonId: groups.seasonId,
      phase: groups.phase,
      season: seasons.name,
      league: leagues.name,
      leagueId: leagues.id,
      leagueSlug: leagues.slug,
      city: leagues.city,
      phaseStartsAt: seasonPhases.startsAt,
      setGames: seasonPhases.setGames,
    })
    .from(matches)
    .innerJoin(groups, eq(groups.id, matches.groupId))
    .innerJoin(seasons, eq(seasons.id, groups.seasonId))
    .innerJoin(leagues, eq(leagues.id, seasons.leagueId))
    .innerJoin(seasonPhases, and(eq(seasonPhases.seasonId, groups.seasonId), eq(seasonPhases.number, groups.phase)))
    .where(and(eq(matches.id, matchId), isNotNull(groups.publishedAt)));
  if (!row) return null;
  const members = (await groupMembers([row.match.groupId])).get(row.match.groupId) ?? [];
  const a = members.find((p) => p.pairId === row.match.pairA);
  const b = members.find((p) => p.pairId === row.match.pairB);
  if (!a || !b) return null;
  return {
    match: row.match,
    groupNumber: row.groupNumber,
    groupCount: await groupCount(row.seasonId, row.phase),
    league: row.league,
    leagueId: row.leagueId,
    leagueSlug: row.leagueSlug,
    city: row.city,
    season: row.season,
    seasonId: row.seasonId,
    phase: row.phase,
    phaseStartsAt: row.phaseStartsAt,
    setGames: row.setGames,
    pairs: { a, b },
    events: (await eventsOf([matchId])).get(matchId) ?? [],
    voided: a.withdrawn || b.withdrawn,
  };
}

// Which side the user plays on; null: not one of the two pairs' players
// (#26 requirement 6).
export function sideOf(ctx: MatchContext, userId: string): Side | null {
  if (ctx.pairs.a.players.some((p) => p.id === userId)) return "a";
  if (ctx.pairs.b.players.some((p) => p.id === userId)) return "b";
  return null;
}

export const stateOf = (ctx: MatchContext, now: Date) =>
  schedulingState(ctx.events.map((e) => toSchedulingEvent(e, ctx.match.pairA)), now);

export type MatchPage = {
  id: number;
  week: number;
  deadline: Date;
  phase: number;
  phaseStartsAt: Date;
  // The round's set format (D173, #396): the result form's hint and checks.
  setGames: SetGames;
  league: string;
  season: string;
  groupNumber: number;
  groupCount: number;
  side: Side;
  us: string;
  opponents: string;
  // The two pairs' badges (#421): the pair id (the colour) and the initials.
  badges: { us: TeamBadgeData; them: TeamBadgeData };
  // Only while the phase runs (spec 3); empty afterwards.
  contacts: Opponent[];
  // Írj mindenkinek (D147): while `contacts` shows and the result isn't final.
  message: GroupMessageData | null;
  state: SchedulingState;
  venue: string | null;
  // The summary's "Helyszín": the fixed time's venue and court, else the club
  // given with the result (D146), else a proposal's club.
  where: string | null;
  // Recording the result asks where it was played: no club is known (D146).
  venueAsked: boolean;
  actions: ReturnType<typeof schedulingActions>;
  // Cancelling now would be late (under 24 hours before the slot, #27).
  cancelLate: boolean;
  clubs: { id: number; name: string }[];
  // The result (#28): its state, what this player can do, when a waiting one
  // is accepted by itself.
  result: ResultState;
  resultActions: ReturnType<typeof resultActions>;
  autoAcceptAt: Date | null;
  roundClosed: boolean;
  afterDeadline: boolean;
  // Scheduling and result steps and rulings, oldest first. `by`: a pair's
  // player, the organizer (#29) or the 48-hour rule (#28).
  log: { key: string; at: Date; who: string; ours: boolean; by: "pair" | "organizer" | "auto"; text: string }[];
  // Why the match no longer counts (#34), or null.
  voided: string | null;
  // Add to calendar (#192): the links, or null while no time was ever fixed.
  calendar: CalendarLinks | null;
};

// Once a result is recorded, disputed or final, scheduling is over (#28).
const NO_SCHEDULING: SchedulingActions = { propose: false, recordAgreed: false, accept: [], confirm: false, decline: false, venue: false, cancel: false };
const NO_RESULT_ACTIONS = { record: false, confirm: false, dispute: false };

// Whether a match of the group has a withdrawn pair (#34), by the group's
// members.
export function voided(m: { pairA: number; pairB: number }, members: ReadonlyMap<number, PairPlayers>): boolean {
  return !!members.get(m.pairA)?.withdrawn || !!members.get(m.pairB)?.withdrawn;
}

const withdrawnOf = (ctx: MatchContext): PairPlayers => (ctx.pairs.a.withdrawn ? ctx.pairs.a : ctx.pairs.b);

// On the match page of a withdrawn pair's match (#34). `label`: the
// withdrawn pair's team label on that page (#419).
export function voidedText(withdrawn: PairPlayers, ourPairId: number, label: string): string {
  return withdrawn.pairId === ourPairId
    ? "Visszaléptetek a körből: ez a meccs elmarad, és nem számít bele a tabellába."
    : `${label} visszalépett a körből: ez a meccs elmarad, és nem számít bele a tabellába.`;
}

// The same as a condition on `matches`, for queries that read matches alone.
export const noWithdrawnPair = sql`not exists (select 1 from group_pairs gp where gp.group_id = ${matches.groupId}
  and gp.pair_id in (${matches.pairA}, ${matches.pairB}) and gp.withdrawn_at is not null)`;

// The match page for a player of either pair; null for anyone else, or a
// match that doesn't exist (the page answers 404 either way).
// `loaded`: the match, when the caller already loaded it.
export async function matchPage(matchId: number, userId: string, now = new Date(), loaded?: MatchContext): Promise<MatchPage | null> {
  const ctx = loaded ?? (await loadMatch(matchId));
  if (!ctx) return null;
  const side = sideOf(ctx, userId);
  if (!side) return null;
  const state = stateOf(ctx, now);
  const running = ctx.match.deadline.getTime() >= now.getTime();
  const [ours, theirs] = side === "a" ? [ctx.pairs.a, ctx.pairs.b] : [ctx.pairs.b, ctx.pairs.a];
  // The page names the two pairs by team label (#419), the clash rule over its four players.
  const label = teamLabeler([...ours.players, ...theirs.players]);
  // A withdrawn pair's match (#34): the two are no opponents any more.
  const reachable = running && !ctx.voided;
  const cityClubs = await db
    .select({ id: clubs.id, name: clubs.name })
    .from(clubs)
    .where(and(eq(clubs.city, ctx.city), eq(clubs.active, true)))
    .orderBy(asc(clubs.name));
  const results = await resultOf(ctx.match);
  // The club given with the result (D146): the last one that carried it.
  const played = [...results.events].reverse().find((e) => e.kind === "result_recorded" && e.clubId !== null);
  const venues = await clubNames([...ctx.events.map((e) => e.clubId), state.status === "to_schedule" ? null : state.clubId, ctx.match.clubId]);
  const venue = state.status === "to_schedule" ? null : (venues.get(state.clubId ?? -1) ?? null);
  const known = knownClubId(ctx, state);
  const result = results.state;
  const scheduling = schedulingActions(state, side, now, ctx.match.deadline);
  const log: MatchPage["log"] = [
    ...ctx.events.map((e) => ({
      key: `e${e.id}`,
      id: e.id,
      at: e.at,
      who: eventWho(e),
      ours: !isSystemEvent(e) && e.pairId === ours.pairId,
      by: isSystemEvent(e) ? ("auto" as const) : ("pair" as const),
      text: storedEventText(e, venues),
    })),
    ...results.events.map((e) => ({
      key: `e${e.id}`,
      id: e.id,
      at: e.at,
      who: e.userName || "Törölt játékos",
      ours: e.pairId === ours.pairId,
      by: "pair" as const,
      text: resultEventText(e, side),
    })),
    ...results.decisions.map((d) => ({
      key: `d${d.id}`,
      id: Number.MAX_SAFE_INTEGER,
      at: d.at,
      who: d.kind === "organizer" ? d.userName || "Szervező" : "Padelpárbaj",
      ours: false,
      by: d.kind === "organizer" ? ("organizer" as const) : ("auto" as const),
      text: decisionText(d, side, ctx.setGames),
    })),
  ]
    // By time; at the same second, in the order they were written.
    .sort((x, y) => x.at.getTime() - y.at.getTime() || x.id - y.id)
    .map(({ id: _, ...e }) => e);
  return {
    id: ctx.match.id,
    week: ctx.match.week,
    deadline: ctx.match.deadline,
    phase: ctx.phase,
    phaseStartsAt: ctx.phaseStartsAt,
    setGames: ctx.setGames,
    league: ctx.league,
    season: ctx.season,
    groupNumber: ctx.groupNumber,
    groupCount: ctx.groupCount,
    side,
    us: label(ours.players),
    opponents: label(theirs.players),
    badges: { us: badgeOf(ours), them: badgeOf(theirs) },
    contacts: reachable ? theirs.players.map(contactOf) : [],
    message: reachable && result.status !== "final" ? groupMessageOf(ours.players, theirs.players, userId) : null,
    state,
    venue,
    where:
      (state.status === "scheduled" ? venueLine(venue, state.court) : null) ??
      (known !== null ? venueLine(venues.get(known), played?.clubId === known ? played.court : null) : venue),
    venueAsked: known === null && cityClubs.length > 0,
    actions: result.status === "none" && !ctx.voided ? scheduling : NO_SCHEDULING,
    cancelLate: !ctx.voided && result.status === "none" && state.status === "scheduled" && isLateCancel(state.slot, now),
    clubs: cityClubs,
    result,
    resultActions: ctx.voided ? NO_RESULT_ACTIONS : resultActions(result, side, resultWindowClosed(ctx.match.deadline, now)),
    autoAcceptAt: ctx.voided ? null : autoAcceptAt(result, ctx.match.deadline),
    roundClosed: resultWindowClosed(ctx.match.deadline, now),
    afterDeadline: now.getTime() > ctx.match.deadline.getTime() && !resultWindowClosed(ctx.match.deadline, now),
    log,
    voided: ctx.voided ? voidedText(withdrawnOf(ctx), ours.pairId, label(withdrawnOf(ctx).players)) : null,
    // Not once the match has a result or ruling (played or decided: nothing to
    // plan any more); a voided match keeps the link that removes the entry.
    calendar: result.status === "none" || ctx.voided ? calendarLinks(calendarEventOf(ctx, side, venues)) : null,
  };
}

// The match's calendar entry (#192, D106): the fixed time (or the one just
// cancelled) with the four players' names, the venue and the match page. No
// contact data: only names are read here. `side`: whose pair is named first.
export function calendarEventOf(ctx: MatchContext, side: Side, venues: ReadonlyMap<number, string>): CalendarEvent | null {
  const slot = calendarSlot(ctx.events.map((e) => toSchedulingEvent(e, ctx.match.pairA)), ctx.voided);
  if (!slot) return null;
  const [ours, theirs] = side === "a" ? [ctx.pairs.a, ctx.pairs.b] : [ctx.pairs.b, ctx.pairs.a];
  return {
    ...slot,
    matchId: ctx.match.id,
    pairs: [pairName(ours.players), pairName(theirs.players)],
    players: [...ours.players, ...theirs.players].map((p) => p.name),
    venue: slot.clubId ? (venues.get(slot.clubId) ?? null) : null,
    url: `${SITE_URL}/matches/${ctx.match.id}`,
  };
}

// The .ics of a match for its players and the league's organizers (and the
// Admin); null for anyone else or a match that doesn't exist or never had a
// time, which the route answers with 404 alike.
export async function matchCalendarEvent(
  matchId: number,
  viewer: { userId: string; manages: (leagueSlug: string) => boolean },
): Promise<CalendarEvent | null> {
  const ctx = await loadMatch(matchId);
  if (!ctx) return null;
  const side = sideOf(ctx, viewer.userId) ?? (viewer.manages(ctx.leagueSlug) ? "a" : null);
  if (!side) return null;
  const venues = await clubNames(ctx.events.map((e) => e.clubId));
  return calendarEventOf(ctx, side, venues);
}

// --- Scheduling steps (#26) ---------------------------------------------------

export type StepInput =
  | { kind: "propose"; ranges: SlotRange[]; clubId: number | null }
  | { kind: "accept"; slot: Date }
  | { kind: "agreed"; slot: Date; clubId: number | null }
  | { kind: "confirm" }
  | { kind: "decline" }
  | { kind: "venue"; clubId: number | null; court: string }
  | { kind: "cancel" };

export type StepResult = { ok: true; notice: string } | { ok: false; error: string; slotErrors?: SlotError[] };

export const NOT_FOUND = "Nincs ilyen meccs.";
export const CHANGED = "Közben változott a meccs. Nézd meg újra, és próbáld még egyszer.";
export const VOIDED = "Ez a meccs elmarad: az egyik pár visszalépett a körből, a meccseik nem számítanak.";
const CLOSED_SCHEDULED = "A meccs időpontja már le van fixálva.";
const CLOSED_RESULT = "A meccs eredménye már rögzítve van, itt már nem lehet egyeztetni.";
const CLOSED_DEADLINE = "Lejárt a kör határideje, itt már nem lehet egyeztetni.";
const BAD_CLUB = "Válassz a listából helyszínt, vagy hagyd üresen.";
const NOTHING_TO_ANSWER = "Erre most nincs mit válaszolni. Frissítsd az oldalt.";
const NOT_SCHEDULED = "A meccsnek most nincs lefixált időpontja. Frissítsd az oldalt.";
const STARTED = "A meccs időpontja már elkezdődött, nem lehet lemondani.";
const NO_CLUB = "Válassz helyszínt a listából.";
const LONG_COURT = `A pálya legfeljebb ${COURT_MAX} karakter lehet.`;

// The venue as the venue step (#27) and a result without one (D146) take it:
// an active club of the league's city and an optional court. The error, or
// null.
export async function venueError(clubId: number | null, court: string, city: string): Promise<string | null> {
  if (clubId === null || !(await clubAllowed(clubId, city))) return NO_CLUB;
  return court.trim().length > COURT_MAX ? LONG_COURT : null;
}

// The match's club once it is known (D146): booked with the fixed time or
// recorded afterwards (#27), or given with the result. The match mirrors it.
export const knownClubId = (ctx: MatchContext, state: SchedulingState): number | null =>
  ctx.match.clubId ?? (state.status === "scheduled" ? state.clubId : null);

// Recording a result asks where it was played while the club isn't known
// (D146); a city with no active club can't be asked.
export async function venueAsked(ctx: MatchContext, state: SchedulingState): Promise<boolean> {
  if (knownClubId(ctx, state) !== null) return false;
  const [row] = await db
    .select({ id: clubs.id })
    .from(clubs)
    .where(and(eq(clubs.city, ctx.city), eq(clubs.active, true)))
    .limit(1);
  return !!row;
}


async function clubAllowed(clubId: number | null, city: string): Promise<boolean> {
  if (clubId === null) return true;
  const [row] = await db
    .select({ id: clubs.id })
    .from(clubs)
    .where(and(eq(clubs.id, clubId), eq(clubs.city, city), eq(clubs.active, true)));
  return !!row;
}

type NewEvent = {
  kind: SchedulingEventKind;
  ranges?: SlotRange[] | null;
  slot?: Date | null;
  clubId?: number | null;
  court?: string | null;
};

// Why a step can't be taken now, or null: recording the venue and cancelling
// need a scheduled match (#27), everything else one that isn't (#26).
function closedReason(input: StepInput, state: SchedulingState, can: ReturnType<typeof schedulingActions>, now: Date, deadline: Date): string | null {
  if (now.getTime() >= deadline.getTime()) return CLOSED_DEADLINE;
  if (input.kind === "venue" || input.kind === "cancel") {
    if (state.status !== "scheduled") return NOT_SCHEDULED;
    return input.kind === "cancel" && !can.cancel ? STARTED : null;
  }
  return can.propose ? null : CLOSED_SCHEDULED;
}

/**
 * One scheduling step by a player of either pair (#26, #27): checked against
 * the slot rules (#8) and the match's state, appended to the log and mirrored
 * on the match in one batch. If someone else's step got in first, nothing is
 * written. Then the other pair is told (spec 13).
 */
export async function matchStep(userId: string, matchId: number, input: StepInput, now = new Date()): Promise<StepResult> {
  const ctx = await loadMatch(matchId);
  if (!ctx) return { ok: false, error: NOT_FOUND };
  const side = sideOf(ctx, userId);
  if (!side) return { ok: false, error: NOT_FOUND };
  if (ctx.voided) return { ok: false, error: VOIDED };
  const deadline = ctx.match.deadline;
  const state = stateOf(ctx, now);
  if ((await resultOf(ctx.match)).state.status !== "none") return { ok: false, error: CLOSED_RESULT };
  const can = schedulingActions(state, side, now, deadline);
  const closed = closedReason(input, state, can, now, deadline);
  if (closed) return { ok: false, error: closed };

  let event: NewEvent;
  let notice: string;
  switch (input.kind) {
    case "venue": {
      const court = input.court.trim();
      const error = await venueError(input.clubId, court, ctx.city);
      if (error) return { ok: false, error };
      event = { kind: "venue", clubId: input.clubId, court: court || null };
      notice = "Rögzítettük a helyszínt.";
      break;
    }
    case "cancel": {
      // closedReason made sure the match is scheduled.
      const slot = (state as Extract<SchedulingState, { status: "scheduled" }>).slot;
      event = { kind: "cancelled", slot };
      notice = isLateCancel(slot, now)
        ? "Lemondtátok. Mivel 24 órán belül volt, nektek kell új időpontokat ajánlani."
        : "Lemondtátok. Egyeztessetek új időpontot.";
      break;
    }
    case "propose": {
      const slotErrors = proposalErrors(input.ranges, now, deadline);
      if (slotErrors.length > 0) return { ok: false, error: slotErrorText(slotErrors), slotErrors };
      if (!(await clubAllowed(input.clubId, ctx.city))) return { ok: false, error: BAD_CLUB };
      // Same-day ranges that overlap or touch are stored as one (D144).
      event = { kind: proposalKind(state, side), ranges: mergeRanges(input.ranges), clubId: input.clubId };
      notice = "Elküldtük a másik párnak, mikor értek rá.";
      break;
    }
    case "accept": {
      // One start inside the other pair's open ranges (D144).
      const slotErrors = acceptErrors(input.slot, can.accept, now);
      if (slotErrors.length > 0) return { ok: false, error: slotErrorText(slotErrors), slotErrors };
      event = { kind: "accepted", slot: input.slot };
      notice = "Lefixáltátok a meccset.";
      break;
    }
    case "agreed": {
      const slotErrors = agreedTimeErrors(input.slot, now, deadline);
      if (slotErrors.length > 0) return { ok: false, error: slotErrorText(slotErrors), slotErrors };
      if (!(await clubAllowed(input.clubId, ctx.city))) return { ok: false, error: BAD_CLUB };
      event = { kind: "agreed_time", slot: input.slot, clubId: input.clubId };
      notice = `Rögzítettük. Fix lesz ${fixesAtText(agreedFixAt(input.slot, now))}, ha a másik pár nem jelez.`;
      break;
    }
    case "confirm":
    case "decline":
      if (state.status !== "agreed_time" || !can.confirm) return { ok: false, error: NOTHING_TO_ANSWER };
      event = { kind: input.kind === "confirm" ? "agreed_confirmed" : "agreed_declined", slot: state.slot };
      notice = input.kind === "confirm" ? "Lefixáltátok a meccset." : "Jeleztük a másik párnak. Egyeztessetek újra.";
      break;
  }

  const pairId = side === "a" ? ctx.match.pairA : ctx.match.pairB;
  const logged = ctx.events.map((e) => toSchedulingEvent(e, ctx.match.pairA));
  // An agreed time that became fixed by itself before the cron wrote its
  // line (D148): this step writes it first, so the log tells it in order.
  const fix = unloggedAutoFix(logged, now);
  const after = schedulingState(
    [
      ...logged,
      ...(fix ? [autoFixEvent(fix)] : []),
      {
        kind: event.kind,
        side,
        at: now,
        ranges: event.ranges,
        slot: event.slot,
        clubId: event.clubId,
        court: event.court,
      },
    ],
    now,
  );
  const revision = ctx.match.revision;
  // One batch (a transaction in D1). The event goes in only while the match
  // is still at the revision checked above: otherwise match_id comes out
  // null, NOT NULL fails and nothing is written.
  try {
    const guarded = sql<number>`(select ${matches.id} from ${matches} where ${matches.id} = ${matchId} and ${matches.revision} = ${revision})`;
    const write = [
      db.insert(matchEvents).values({
        matchId: guarded,
        pairId,
        userId,
        kind: event.kind,
        slots: event.ranges ? toStoredRanges(event.ranges) : null,
        slot: event.slot ?? null,
        clubId: event.clubId ?? null,
        court: event.court ?? null,
        at: now,
      }),
      db
        .update(matches)
        .set({
          revision: revision + 1,
          status: after.status === "scheduled" ? "scheduled" : "open",
          scheduledAt: after.status === "scheduled" ? after.slot : null,
          clubId: after.status === "scheduled" ? after.clubId : null,
        })
        .where(and(eq(matches.id, matchId), eq(matches.revision, revision))),
    ] as const;
    await (fix ? db.batch([db.insert(matchEvents).values(autoFixRow(ctx, fix, guarded)), ...write]) : db.batch(write));
  } catch (e) {
    if (/NOT NULL constraint failed: match_events\.match_id/i.test(`${e} ${(e as Error)?.cause ?? ""}`)) return { ok: false, error: CHANGED };
    throw e;
  }

  await tellOtherPair(ctx, side, event, state, now);
  return { ok: true, notice };
}

// The log line of an agreed time fixed by itself (D148): the system's, so no
// player; its pair is the one that didn't answer, its time the moment it
// became fixed.
export const autoFixEvent = (fix: AutoFix): SchedulingEvent => ({ kind: "agreed_auto_fixed", side: fix.side, at: fix.at, slot: fix.slot, clubId: fix.clubId });

export function autoFixRow(m: { match: { pairA: number; pairB: number } }, fix: AutoFix, matchId: number | ReturnType<typeof sql<number>>) {
  return {
    matchId,
    pairId: fix.side === "a" ? m.match.pairA : m.match.pairB,
    userId: null,
    kind: "agreed_auto_fixed" as const,
    slot: fix.slot,
    clubId: fix.clubId,
    at: fix.at,
  };
}

// The other pair learns about the step (spec 13): a proposal or an agreed
// time instantly (push, the app, and an email for the first such step of the
// Budapest day from this pair, #191); a scheduled match, a declined agreed
// time or a cancellation in the app and by push (the daily digest email is
// #31). Recording the venue tells nobody (#27).
async function tellOtherPair(ctx: MatchContext, side: Side, event: NewEvent, before: SchedulingState, now: Date): Promise<void> {
  if (event.kind === "venue") return;
  const [ours, theirs] = side === "a" ? [ctx.pairs.a, ctx.pairs.b] : [ctx.pairs.b, ctx.pairs.a];
  const matchId = ctx.match.id;
  // ctx.events is the log before this step.
  const emailed = schedulingEmailDue(
    ctx.events.map((e) => toSchedulingEvent(e, ctx.match.pairA)),
    side,
    now,
  );
  const mail = (messages: Parameters<typeof queueMatchEmails>[0]) => (emailed ? queueMatchEmails(messages) : undefined);
  const send = (kind: PlayerKind, message: Message) =>
    notifyPlayers(
      kind,
      theirs.players.map((p) => ({ userId: p.id, message })),
    );
  const venue = event.clubId ? ((await clubNames([event.clubId])).get(event.clubId) ?? null) : null;
  const base = (to: Person) => ({
    to: to.name,
    opponents: ours.players.map((p) => p.name).join(" és "),
    matchId,
    week: ctx.match.week,
    deadline: ctx.match.deadline,
    venue,
  });
  try {
    switch (event.kind) {
      case "proposal":
      case "counter_proposal": {
        const ranges = event.ranges ?? [];
        const counter = event.kind === "counter_proposal";
        const days = new Set(ranges.map((r) => budapestDay(r.start))).size;
        await mail(theirs.players.map((p) => ({ kind: "match_proposal", toEmail: p.email, input: { ...base(p), counter, ranges } })));
        await send("match_proposal", matchProposalMessage({ matchId, week: ctx.match.week, counter, days }));
        break;
      }
      case "agreed_time": {
        const fixesAt = agreedFixAt(event.slot!, now);
        await mail(theirs.players.map((p) => ({ kind: "match_agreed_time", toEmail: p.email, input: { ...base(p), slot: event.slot!, fixesAt } })));
        await send("match_agreed_time", matchAgreedTimeMessage({ matchId, slot: event.slot!, fixesAt }));
        break;
      }
      case "accepted":
        await send("match_scheduled", matchScheduledMessage({ matchId, slot: event.slot!, confirmed: false }));
        break;
      case "agreed_confirmed":
        await send("match_scheduled", matchScheduledMessage({ matchId, slot: event.slot!, confirmed: true }));
        break;
      case "agreed_declined":
        if (before.status === "agreed_time") await send("match_declined", matchDeclinedMessage({ matchId, slot: before.slot }));
        break;
      case "cancelled":
        await send("match_cancelled", matchCancelledMessage({ matchId, slot: event.slot!, late: isLateCancel(event.slot!, now) }));
        break;
    }
  } catch (error) {
    // The step is saved; a failed notice must not undo or hide it.
    logError("match notification failed", { matchId, error });
  }
}

// --- "SMS mindenkinek" / "E-mail mindenkinek" (D148) ----------------------------

/**
 * A player of either pair tapped the SMS or e-mail button: an attempt to
 * schedule, valid activity at the deadline (spec 8). We only know the SMS
 * or mail app opened, so that is what the log says. Logged while the match
 * is open for scheduling (before the deadline, no result, not voided), at
 * most once per pair per Budapest day; any other tap changes nothing. No
 * revision bump (it changes no state, so it can't make a step fail) and no
 * notification: the other three get the SMS or the email itself. Returns
 * whether it was logged.
 */
export async function recordContact(userId: string, matchId: number, channel: ContactChannel, now = new Date()): Promise<boolean> {
  const ctx = await loadMatch(matchId);
  if (!ctx || ctx.voided) return false;
  const side = sideOf(ctx, userId);
  if (!side || now.getTime() >= ctx.match.deadline.getTime()) return false;
  if ((await resultOf(ctx.match)).state.status !== "none") return false;
  if (!contactDue(ctx.events.map((e) => toSchedulingEvent(e, ctx.match.pairA)), side, now)) return false;
  const pairId = side === "a" ? ctx.match.pairA : ctx.match.pairB;
  const dayStart = budapestTime(budapestDay(now), 0, 0);
  // The once-a-day check again inside the insert, so two taps at the same
  // moment (both partners) still leave one line.
  const inserted = await db
    .insert(matchEvents)
    .select(
      rowSelect(
        matchEvents,
        {
          id: sql`null`,
          matchId: sql`${matchId}`,
          pairId: sql`${pairId}`,
          userId: sql`${userId}`,
          kind: sql`'contacted'`,
          slots: sql`null`,
          slot: sql`null`,
          clubId: sql`null`,
          court: sql`null`,
          score: sql`null`,
          note: sql`${channel}`,
          at: sql`${Math.floor(now.getTime() / 1000)}`,
        },
        sql`where not exists (select 1 from ${matchEvents} where ${matchEvents.matchId} = ${matchId} and ${matchEvents.pairId} = ${pairId}
          and ${matchEvents.kind} = 'contacted' and ${matchEvents.at} >= ${Math.floor(dayStart.getTime() / 1000)})`,
      ),
    )
    .returning({ id: matchEvents.id });
  return inserted.length > 0;
}
