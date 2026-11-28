// Per-player summary of the previous round for the "Itt a csoportod" email
// and push/in-app notification of round 2+ (#452, D191, spec 13). Pure: the
// server hands in the stored previous-round groups, matches, Elo changes and
// live strike counts. Never names another pair or reveals another player's
// strikes or contact details.

import type { MatchOutcome, SetGames } from "@padel-liga/rules";

import { formatElo, withArticle } from "./groups";
import { groupTable, type TableRow } from "./ladder";

export type Movement = "up" | "stay" | "down";

export type PreviousRoundSummary = {
  previousPhase: number;
  previousGroup: number;
  newGroup: number;
  place: number;
  matches: number;
  wins: number;
  setDiff: number;
  gameDiff: number;
  movement: Movement;
  elo: { before: number; after: number; delta: number } | null;
  /** The player's own live strike count in this season (0 = omitted). */
  strikes: number;
};

export type PreviousGroupInput = {
  number: number;
  setGames: SetGames;
  pairs: readonly { pairId: number; playerIds: readonly [string, string]; elo: number; withdrawn?: boolean }[];
  matches: readonly { a: number; b: number; outcome: MatchOutcome | null }[];
};

export type NewGroupInput = {
  number: number;
  pairs: readonly { pairId: number; playerIds: readonly [string, string] }[];
};

export type RoundEloChange = {
  userId: string;
  matchId: number;
  ratingBefore: number;
  ratingAfter: number;
  delta: number;
  at: Date | number;
};

export type PreviousRoundSummariesInput = {
  previousPhase: number;
  previousGroups: readonly PreviousGroupInput[];
  newGroups: readonly NewGroupInput[];
  /** Stored elo_changes rows for matches of `previousPhase`. */
  eloChanges: readonly RoundEloChange[];
  /** Each player's current Elo (fallback when they had no rated match in the round). */
  currentElos?: ReadonlyMap<string, number>;
  /** Each player's own live strike count in this season. */
  liveStrikes?: ReadonlyMap<string, number>;
};

const toTime = (at: Date | number): number => (at instanceof Date ? at.getTime() : at);

const round1 = (n: number): number => {
  const rounded = Math.round(n * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
};

/**
 * Computes each continuing player's personal summary of `previousPhase` for
 * the round-publish email and push/in-app notice (#452). Keyed by `userId`.
 * Players who did not finish in a non-withdrawn pair in `previousGroups` (e.g.
 * a new pair or a newly joined partner) are omitted so they get the standard
 * email unchanged.
 */
export function previousRoundSummaries(input: PreviousRoundSummariesInput): Map<string, PreviousRoundSummary> {
  // 1. Final standings of the previous round, indexed by player id.
  const prevByPlayer = new Map<string, { group: number; row: TableRow }>();
  for (const g of input.previousGroups) {
    const withdrawn = new Set(g.pairs.filter((p) => p.withdrawn).map((p) => p.pairId));
    const countedMatches = g.matches.filter((m) => !withdrawn.has(m.a) && !withdrawn.has(m.b));
    const table = groupTable(
      g.pairs.map((p) => ({ id: p.pairId, elo: p.elo, withdrawn: p.withdrawn })),
      countedMatches,
      g.setGames,
    );
    const byPair = new Map(g.pairs.map((p) => [p.pairId, p]));
    for (const row of table) {
      const pair = byPair.get(row.pairId);
      if (!pair) continue;
      for (const userId of pair.playerIds) prevByPlayer.set(userId, { group: g.number, row });
    }
  }

  // 2. Elo changes in the previous round, grouped by player in chronological order.
  const eloByPlayer = new Map<string, RoundEloChange[]>();
  for (const c of input.eloChanges) {
    const list = eloByPlayer.get(c.userId);
    if (list) list.push(c);
    else eloByPlayer.set(c.userId, [c]);
  }
  for (const list of eloByPlayer.values()) {
    list.sort((a, b) => toTime(a.at) - toTime(b.at) || a.matchId - b.matchId);
  }

  // 3. Build one summary per player in the newly published groups who played in the previous round.
  const out = new Map<string, PreviousRoundSummary>();
  for (const g of input.newGroups) {
    for (const pair of g.pairs) {
      for (const userId of pair.playerIds) {
        const prev = prevByPlayer.get(userId);
        if (!prev) continue;
        const movement: Movement = g.number < prev.group ? "up" : g.number > prev.group ? "down" : "stay";
        const changes = eloByPlayer.get(userId);
        let elo: PreviousRoundSummary["elo"] = null;
        if (changes && changes.length > 0) {
          const before = round1(changes[0]!.ratingBefore);
          const after = round1(changes[changes.length - 1]!.ratingAfter);
          elo = { before, after, delta: round1(after - before) };
        } else if (input.currentElos?.has(userId)) {
          const current = round1(input.currentElos.get(userId)!);
          elo = { before: current, after: current, delta: 0 };
        }
        out.set(userId, {
          previousPhase: input.previousPhase,
          previousGroup: prev.group,
          newGroup: g.number,
          place: prev.row.rank,
          matches: prev.row.matches,
          wins: prev.row.wins,
          setDiff: prev.row.setDiff,
          gameDiff: prev.row.gameDiff,
          movement,
          elo,
          strikes: input.liveStrikes?.get(userId) ?? 0,
        });
      }
    }
  }
  return out;
}

const capitalize = (s: string): string => (s.length === 0 ? s : s[0]!.toUpperCase() + s.slice(1));

function formatSignedInt(n: number): string {
  return n > 0 ? `+${n}` : `${n}`;
}

function formatSignedElo(n: number): string {
  const v = round1(n);
  if (v > 0) return `+${formatElo(v)}`;
  if (v < 0) return `-${formatElo(Math.abs(v))}`;
  return "0";
}

export function movementPhrase(movement: Movement, newGroup: number): string {
  if (movement === "up") return `feljutottatok ${withArticle(newGroup)} csoportba`;
  if (movement === "down") return `kiestetek ${withArticle(newGroup)} csoportba`;
  return `maradtok ${withArticle(newGroup)} csoportban`;
}

/**
 * The opening summary paragraph of the round 2+ "Itt a csoportod" email (#452).
 * Plain text, no other pairs' names, no contact details, and only the player's
 * own live strikes (omitted when 0).
 */
export function formatPreviousRoundEmail(s: PreviousRoundSummary): string {
  const lines = [
    `${capitalize(withArticle(s.previousPhase))} kör összefoglalója:`,
    `${capitalize(withArticle(s.previousGroup))} csoportban ${s.place}. lettetek (${s.wins}/${s.matches} győzelem, szettkülönbség ${formatSignedInt(s.setDiff)}, játékkülönbség ${formatSignedInt(s.gameDiff)}) – ${movementPhrase(s.movement, s.newGroup)}.`,
  ];
  if (s.elo) {
    lines.push(`Élő-pontod: ${formatElo(s.elo.before)} → ${formatElo(s.elo.after)} (${formatSignedElo(s.elo.delta)}).`);
  }
  if (s.strikes > 0) {
    lines.push(`Fekete pontod: ${s.strikes}.`);
  }
  return lines.join("\n");
}

/**
 * One short line for the push/in-app notification body: place and up/stay/down,
 * no names (#452).
 */
export function formatPreviousRoundNotice(
  s: Pick<PreviousRoundSummary, "previousGroup" | "newGroup" | "place" | "movement">,
): string {
  return `${capitalize(withArticle(s.previousGroup))} csoportban ${s.place}. lettetek, ${movementPhrase(s.movement, s.newGroup)}.`;
}
