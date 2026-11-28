import { activeSides, schedulingState, type SetGames, type Side } from "@padel-liga/rules";
import { and, asc, eq, gte, inArray, isNotNull } from "drizzle-orm";

import { db } from "~/db/client.server";
import { groups, matches, seasonPhases, seasons } from "~/db/schema";

import { pairName } from "./groups";
import { activityLine, overviewStatus, resultStatus, statusOf, stuckReason, type OverviewStatus, type StuckReason } from "./match-overview";
import { type Tone } from "./matches";
import { clubNames, eventWho, eventsOf, groupCount, groupMembers, isSystemEvent, loadMatch, stateOf, storedEventText, toSchedulingEvent } from "./matches.server";
import { formatPhone } from "./phone";
import { isAnonymizedEmail } from "./account-deletion";
import { resultOf, resultsOf, toResultEvent, toRuling, type MatchResults } from "./result-log.server";
import { neutralDecisionText, resultEventText } from "./results";
import { roundStatus, type RoundMatch, type RoundStatus } from "./round-status";

// The organizer's overview of the running phase's matches and one match's
// log (#158, D76), for the league's Szervező and the Admin (the routes check
// league.manage). Read from match_events (D68), and the result steps and
// rulings (#28, #29) through result-log.server.ts. Names leave this module on
// the list; phone numbers only on one match's page while its phase runs;
// email addresses never.

export type OverviewMatch = {
  id: number;
  groupNumber: number;
  week: number;
  names: Record<Side, string>;
  // The pairs' players, for the Admin's links to their profiles (#301).
  players: Record<Side, { id: string; name: string }[]>;
  status: OverviewStatus;
  label: string;
  tone: Tone;
  // The newest step in the log, any kind; null: nothing yet.
  lastActivity: Date | null;
  active: Record<Side, boolean>;
  activity: string;
  stuck: StuckReason | null;
  // Scheduled match whose agreed time has passed with no result yet (#454).
  missingResult: boolean;
};

export type OverviewPhase = {
  seasonId: number;
  season: string;
  phase: number;
  phaseStartsAt: Date;
  deadline: Date;
  // The round's set format (D173, #396).
  setGames: SetGames;
  groupCount: number;
  groups: number[];
  matches: OverviewMatch[];
  // How the round stands (#350): totals, burn-down and forecast.
  round: RoundStatus;
};

const ID_CHUNK = 90;

async function inChunks<T>(ids: readonly number[], read: (chunk: number[]) => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) out.push(await read(ids.slice(i, i + ID_CHUNK)));
  return out;
}

const EMPTY_RESULT: MatchResults = { state: { status: "none" }, events: [], decisions: [] };

// The latest of some times; null when there is none.
function newest(times: readonly (Date | undefined)[]): Date | null {
  const known = times.filter((t): t is Date => t !== undefined);
  return known.length === 0 ? null : new Date(Math.max(...known.map((t) => t.getTime())));
}

const mergeMaps = <K, V>(maps: readonly Map<K, V>[]): Map<K, V> => new Map(maps.flatMap((m) => [...m]));

/**
 * Every match of the league's running phases (groups published, deadline not
 * passed), by group and week; not those of a pair withdrawn mid-phase (#34),
 * which don't count (the round's numbers count them as "Nem számít" only).
 * Normally one phase; a league running two seasons at once gets one each.
 */
type GroupPhaseRow = {
  id: number;
  number: number;
  seasonId: number;
  phase: number;
  season: string;
  startsAt: Date;
  deadline: Date;
  setGames: SetGames;
};

async function buildOverviewPhases(groupRows: readonly GroupPhaseRow[], now: Date): Promise<OverviewPhase[]> {
  if (groupRows.length === 0) return [];

  // D1 binds at most 100 parameters per statement: a big phase has more
  // groups or matches than that, so every id list goes in chunks.
  const groupIds = groupRows.map((g) => g.id);
  const members = mergeMaps(await inChunks(groupIds, groupMembers));
  const matchRows = (
    await inChunks(groupIds, (ids) => db.select().from(matches).where(inArray(matches.groupId, ids)))
  )
    .flat()
    .sort((x, y) => x.week - y.week || x.id - y.id);
  const events = mergeMaps(await inChunks(matchRows.map((m) => m.id), eventsOf));
  const states = new Map(
    matchRows.map((m) => [m.id, schedulingState((events.get(m.id) ?? []).map((e) => toSchedulingEvent(e, m.pairA)), now)]),
  );
  const venues = await clubNames([...states.values()].map((s) => (s.status === "to_schedule" ? null : s.clubId)));
  const results = await resultsOf(matchRows);
  const groupById = new Map(groupRows.map((g) => [g.id, g]));

  type Building = Omit<OverviewPhase, "round"> & { history: RoundMatch[]; voided: number };
  const phases = new Map<string, Building>();
  for (const g of groupRows) {
    const key = `${g.seasonId}:${g.phase}`;
    if (!phases.has(key))
      phases.set(key, {
        seasonId: g.seasonId,
        season: g.season,
        phase: g.phase,
        phaseStartsAt: g.startsAt,
        deadline: g.deadline,
        setGames: g.setGames,
        groupCount: await groupCount(g.seasonId, g.phase),
        groups: [],
        matches: [],
        history: [],
        voided: 0,
      });
    phases.get(key)!.groups.push(g.number);
  }

  for (const m of matchRows) {
    const g = groupById.get(m.groupId)!;
    const pairsOf = members.get(m.groupId) ?? [];
    const phase = phases.get(`${g.seasonId}:${g.phase}`)!;
    if (pairsOf.some((p) => p.withdrawn && (p.pairId === m.pairA || p.pairId === m.pairB))) {
      phase.voided++;
      continue;
    }
    const name = (pairId: number) => {
      const p = pairsOf.find((x) => x.pairId === pairId);
      return p ? pairName(p.players) : "Ismeretlen pár";
    };
    const names = { a: name(m.pairA), b: name(m.pairB) };
    const playersOf = (pairId: number) => (pairsOf.find((x) => x.pairId === pairId)?.players ?? []).map((p) => ({ id: p.id, name: p.name }));
    const log = events.get(m.id) ?? [];
    const state = states.get(m.id)!;
    const sides = activeSides(
      log.map((e) => toSchedulingEvent(e, m.pairA)),
      m.deadline,
    );
    const active = { a: sides.includes("a"), b: sides.includes("b") };
    const result = results.get(m.id) ?? EMPTY_RESULT;
    const status = resultStatus(result.state, names, g.setGames) ?? overviewStatus(state, names, state.status === "to_schedule" ? null : venues.get(state.clubId ?? -1));
    const overview = statusOf(state, result.state);
    const running = g.deadline.getTime() >= now.getTime();
    const stuck = running ? stuckReason({ state, events: log, result: result.state, phaseStartsAt: g.startsAt, week: m.week, now }) : null;
    phase.history.push({
      groupNumber: g.number,
      week: m.week,
      status: overview,
      stuck: stuck !== null,
      scheduling: log.map((e) => toSchedulingEvent(e, m.pairA)),
      results: result.events.map((e) => toResultEvent(e, m.pairA)),
      rulings: result.decisions.map(toRuling),
    });
    phase.matches.push({
      id: m.id,
      groupNumber: g.number,
      week: m.week,
      names,
      players: { a: playersOf(m.pairA), b: playersOf(m.pairB) },
      status: overview,
      label: status.label,
      tone: status.tone,
      lastActivity: newest([log.at(-1)?.at, result.events.at(-1)?.at, result.decisions.at(-1)?.at]),
      active,
      activity: activityLine(active, names),
      stuck,
      missingResult: state.status === "scheduled" && result.state.status === "none" && state.slot.getTime() <= now.getTime(),
    });
  }
  return [...phases.values()].map(({ history, voided, ...p }) => ({
    ...p,
    round: roundStatus({ phaseStartsAt: p.phaseStartsAt, deadline: p.deadline, groups: p.groups, matches: history, voided, now }),
  }));
}

export async function runningPhases(leagueId: number, now = new Date()): Promise<OverviewPhase[]> {
  const groupRows = await db
    .select({
      id: groups.id,
      number: groups.number,
      seasonId: groups.seasonId,
      phase: groups.phase,
      season: seasons.name,
      startsAt: seasonPhases.startsAt,
      deadline: seasonPhases.deadline,
      setGames: seasonPhases.setGames,
    })
    .from(groups)
    .innerJoin(seasons, eq(seasons.id, groups.seasonId))
    .innerJoin(seasonPhases, and(eq(seasonPhases.seasonId, groups.seasonId), eq(seasonPhases.number, groups.phase)))
    .where(and(eq(seasons.leagueId, leagueId), isNotNull(groups.publishedAt), gte(seasonPhases.deadline, now)))
    .orderBy(asc(seasonPhases.startsAt), asc(groups.seasonId), asc(groups.number));
  return buildOverviewPhases(groupRows, now);
}

/**
 * Published matches and round status for one specific phase (running or
 * finished) of a league (#377). Null when the phase has no published groups.
 */
export async function phaseOverview(leagueId: number, seasonId: number, phaseNumber: number, now = new Date()): Promise<OverviewPhase | null> {
  const groupRows = await db
    .select({
      id: groups.id,
      number: groups.number,
      seasonId: groups.seasonId,
      phase: groups.phase,
      season: seasons.name,
      startsAt: seasonPhases.startsAt,
      deadline: seasonPhases.deadline,
      setGames: seasonPhases.setGames,
    })
    .from(groups)
    .innerJoin(seasons, eq(seasons.id, groups.seasonId))
    .innerJoin(seasonPhases, and(eq(seasonPhases.seasonId, groups.seasonId), eq(seasonPhases.number, groups.phase)))
    .where(and(eq(seasons.leagueId, leagueId), eq(groups.seasonId, seasonId), eq(groups.phase, phaseNumber), isNotNull(groups.publishedAt)))
    .orderBy(asc(groups.number));
  const [phase] = await buildOverviewPhases(groupRows, now);
  return phase ?? null;
}

// --- One match ----------------------------------------------------------------

// A withdrawn pair's match (#34): out of the table, nothing left to do.
const VOIDED_STATUS: { label: string; tone: Tone } = { label: "Nem számít: visszalépés", tone: "done" };

export type OrganizerMatch = {
  id: number;
  week: number;
  season: string;
  phase: number;
  phaseStartsAt: Date;
  deadline: Date;
  groupNumber: number;
  groupCount: number;
  running: boolean;
  label: string;
  tone: Tone;
  stuck: StuckReason | null;
  activity: string;
  // Both pairs with their players; phones and email addresses only while the
  // phase runs (Peter, 2026-11-28: the organizer writes to a stuck match).
  // id: for the Admin's link to the player's profile (#301).
  pairs: { side: Side; name: string; active: boolean; players: { id: string; name: string; phone: string | null; email: string | null }[] }[];
  log: { id: number; at: Date; who: string; whoId: string | null; pair: string; text: string }[];
};

/**
 * One match of this league for its Szervező or the Admin: status, activity,
 * both pairs' phones while the phase runs, and the full log. Null when the
 * match doesn't exist, isn't published, or belongs to another league.
 */
export async function organizerMatch(leagueId: number, matchId: number, now = new Date()): Promise<OrganizerMatch | null> {
  const [owner] = await db
    .select({ leagueId: seasons.leagueId })
    .from(matches)
    .innerJoin(groups, eq(groups.id, matches.groupId))
    .innerJoin(seasons, eq(seasons.id, groups.seasonId))
    .where(eq(matches.id, matchId));
  if (owner?.leagueId !== leagueId) return null;
  const ctx = await loadMatch(matchId);
  if (!ctx) return null;

  const state = stateOf(ctx, now);
  const running = ctx.match.deadline.getTime() >= now.getTime();
  const names = { a: pairName(ctx.pairs.a.players), b: pairName(ctx.pairs.b.players) };
  const sides = activeSides(
    ctx.events.map((e) => toSchedulingEvent(e, ctx.match.pairA)),
    ctx.match.deadline,
  );
  const active = { a: sides.includes("a"), b: sides.includes("b") };
  const venues = await clubNames([...ctx.events.map((e) => e.clubId), state.status === "to_schedule" ? null : state.clubId]);
  const results = await resultOf(ctx.match);
  const status = ctx.voided
    ? VOIDED_STATUS
    : (resultStatus(results.state, names, ctx.setGames) ?? overviewStatus(state, names, state.status === "to_schedule" ? null : venues.get(state.clubId ?? -1)));
  const pairOf = (pairId: number) => (pairId === ctx.match.pairA ? names.a : names.b);
  return {
    id: ctx.match.id,
    week: ctx.match.week,
    season: ctx.season,
    phase: ctx.phase,
    phaseStartsAt: ctx.phaseStartsAt,
    deadline: ctx.match.deadline,
    groupNumber: ctx.groupNumber,
    groupCount: ctx.groupCount,
    running,
    label: status.label,
    tone: status.tone,
    stuck: running && !ctx.voided
      ? stuckReason({ state, events: ctx.events, result: results.state, phaseStartsAt: ctx.phaseStartsAt, week: ctx.match.week, now })
      : null,
    activity: activityLine(active, names),
    pairs: (["a", "b"] as const).map((side) => ({
      side,
      name: names[side],
      active: active[side],
      players: ctx.pairs[side].players.map((p) => ({
        id: p.id,
        name: p.name,
        phone: running ? formatPhone(p.phone) || null : null,
        email: running && !isAnonymizedEmail(p.email) ? p.email : null,
      })),
    })),
    // Scheduling and result steps in order, then the rulings by time; a
    // ruling's id is negative so it can't clash with a step's.
    log: [
      ...ctx.events.map((e) => ({
        id: e.id,
        at: e.at,
        who: eventWho(e),
        whoId: isSystemEvent(e) ? null : e.userId,
        pair: isSystemEvent(e) ? "automatikus" : pairOf(e.pairId),
        text: storedEventText(e, venues),
      })),
      ...results.events.map((e) => ({
        id: e.id,
        at: e.at,
        who: e.userName || "Törölt játékos",
        whoId: e.userId,
        pair: pairOf(e.pairId),
        // The score from the 1st pair's side, as the status line.
        text: resultEventText(e, "a"),
      })),
      ...results.decisions.map((d) => ({
        id: -d.id,
        at: d.at,
        who: d.kind === "organizer" ? d.userName || "Szervező" : "Padelpárbaj",
        whoId: d.kind === "organizer" ? d.userId : null,
        pair: d.kind === "organizer" ? "szervező" : "automatikus",
        text: neutralDecisionText(d, names, ctx.setGames),
      })),
    ].sort((x, y) => x.at.getTime() - y.at.getTime() || Number(x.id < 0) - Number(y.id < 0) || Math.abs(x.id) - Math.abs(y.id)),
  };
}
