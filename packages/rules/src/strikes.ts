// Strikes ("fekete pont", spec section 8, issue #294; decision log
// D82, D103). A strike belongs to a player, not to a pair: it follows them
// across partner changes and counts per season, so a new season starts from
// zero. A cancelled strike doesn't count. Pure: no I/O.

/** Where a strike came from: the deadline resolution (#11) or a no-show the organizer confirmed (#33). */
export const STRIKE_SOURCES = ["deadline", "no_show"] as const;
export type StrikeSource = (typeof STRIKE_SOURCES)[number];

/** The 2nd strike is the warning (an email, spec 13). */
export const STRIKE_WARNING = 2;
/** The 3rd strike: highlighted to organizers, who may manually remove the pair from the next round (#453). */
export const STRIKE_LIMIT = 3;

export type StrikeRecord = {
  userId: string;
  seasonId: number;
  cancelled: boolean;
};

/** Each player's strikes in `seasonId`, cancelled ones left out; a player without any is missing. */
export function strikeCounts(strikes: readonly StrikeRecord[], seasonId: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of strikes) if (s.seasonId === seasonId && !s.cancelled) out.set(s.userId, (out.get(s.userId) ?? 0) + 1);
  return out;
}

/** One player's strikes in `seasonId`. */
export function strikeCount(strikes: readonly StrikeRecord[], userId: string, seasonId: number): number {
  return strikeCounts(strikes, seasonId).get(userId) ?? 0;
}

export type StrikeNotice = "strike" | "warning" | "limit";

/**
 * What a player is told after a strike that brought them to `count` (spec 13, #453):
 * the 1st with the count, the 2nd as the warning (also by email), and 3+ as the
 * limit notice. Pairs are no longer automatically removed on the 3rd strike (#453),
 * so each player's notice follows their own count.
 */
export function strikeNotice(count: number, _pairCount = count): StrikeNotice | null {
  if (count < 1) return null;
  if (count >= STRIKE_LIMIT) return "limit";
  if (count < STRIKE_WARNING) return "strike";
  return "warning";
}

/**
 * Gives one strike to each player of each grant (a pair's players for one
 * match), in order, on top of `counts` (by the caller's player key, updated
 * in place): each player's new count, and the pair's highest count after
 * the grant. The deadline run (deadline.server.ts) and its projection (#362)
 * count with it.
 */
export function applyStrikes(
  counts: Map<string, number>,
  grants: readonly { pairId: number; players: readonly string[] }[],
): { pairId: number; player: string; count: number; pairCount: number }[] {
  return grants.flatMap((g) => {
    const steps = g.players.map((player) => {
      const count = (counts.get(player) ?? 0) + 1;
      counts.set(player, count);
      return { pairId: g.pairId, player, count };
    });
    const pairCount = Math.max(...steps.map((s) => s.count));
    return steps.map((s) => ({ ...s, pairCount }));
  });
}

/**
 * Pairs with at least one player at STRIKE_LIMIT (3) or more live strikes this
 * season: highlighted to organizers so they can decide whether to warn or
 * manually remove the pair from the next round (#453).
 */
export function pairsAtStrikeLimit<P extends { players: readonly string[] }>(pairs: readonly P[], counts: ReadonlyMap<string, number>): P[] {
  return pairs.filter((p) => p.players.some((id) => (counts.get(id) ?? 0) >= STRIKE_LIMIT));
}

/**
 * Automatic 3-strike removal at the round switch was turned off (#453, D190):
 * pairs with 3+ strikes stay in the next round by default unless the organizer
 * removes them manually. Always returns [].
 */
export function pairsLeaving<P extends { players: readonly string[] }>(_pairs: readonly P[], _counts: ReadonlyMap<string, number>): P[] {
  return [];
}
