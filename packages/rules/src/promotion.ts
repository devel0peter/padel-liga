// The round switch (spec section 10, szabalyzat section 7, #12, #463):
// promotion and relegation of the continuing pairs, leavers removed and holes
// filled top-down by pótfeljutás, permanent partner changes keeping spots, and
// new pairs placed at the bottom of their rating-band division with flexible
// 3-pair groups and zero Elo reshuffling. Pure: no I/O.
import { DIVISIONS, divisionSizes, type Division } from "./divisions";
import { groupSizes, type SeedablePair } from "./seeding";

/** A full group (spec 4). */
export const FULL_GROUP = 4;

/** The default number of fast switches of a league (#463: 1-up/1-down everywhere). */
export const DEFAULT_FAST_SWITCHES = 0;

/**
 * Whether the switch after `endingPhase` is a fast-calibration switch: only
 * in the league's first season, for its first `fastSwitches` switches (the
 * switch after phase 1 is the first).
 */
export function isFastSwitch(input: { firstSeason: boolean; endingPhase: number; fastSwitches: number }): boolean {
  return input.firstSeason && input.endingPhase >= 1 && input.endingPhase <= input.fastSwitches;
}

/**
 * How many pairs swap at the border between two adjacent groups, from the
 * number of pairs in each group's final table: 2 at a fast switch when both
 * have 4, else 1 (spec 10).
 */
export function borderSwaps(upper: number, lower: number, fast: boolean): number {
  return fast && upper >= FULL_GROUP && lower >= FULL_GROUP ? 2 : 1;
}

/**
 * Promotion and relegation (spec 10): each group's final table (pairs in
 * table order, withdrawn pairs left out as in the table, rules 2), top group
 * first. At every border the lower group's top pairs go up and the upper
 * group's bottom pairs go down (borderSwaps); nobody goes up from the top
 * group or down from the bottom one. A group too small for both sends
 * its winners up first (a single pair goes up, never both ways).
 *
 * Each resulting group lists its pairs by origin/merit (relegated from above,
 * stayed by place, promoted from below).
 */
export function promoteAndRelegate<T>(tables: readonly (readonly T[])[], fast: boolean): T[][] {
  const last = tables.length - 1;
  const up = tables.map((t, i) => (i === 0 ? 0 : Math.min(borderSwaps(tables[i - 1]!.length, t.length, fast), t.length)));
  const down = tables.map((t, i) => (i === last ? 0 : Math.min(borderSwaps(t.length, tables[i + 1]!.length, fast), t.length - up[i]!)));
  return tables.map((t, i) => {
    const fromAbove = i === 0 ? [] : tables[i - 1]!.slice(tables[i - 1]!.length - down[i - 1]!);
    const stay = t.slice(up[i]!, t.length - down[i]!);
    const fromBelow = i === last ? [] : tables[i + 1]!.slice(0, up[i + 1]!);
    return [...fromAbove, ...stay, ...fromBelow];
  });
}

/**
 * Group sizes for a pair count: the section 4 sizes, or, for a count that
 * can't be split into 3s and 4s (1, 2 or 5), groups of 4 top-down and the
 * rest in a last, short group, which then blocks publishing until new pairs
 * or the organizer fix it.
 */
export function switchSizes(pairCount: number): number[] {
  if (pairCount <= 0) return [];
  return groupSizes(pairCount) ?? [...Array<number>(Math.floor(pairCount / FULL_GROUP)).fill(FULL_GROUP), pairCount % FULL_GROUP].filter((n) => n > 0);
}

/** Cuts pairs, in order, top-down into groups of the given sizes. */
function cut<T>(order: readonly T[], sizes: readonly number[]): T[][] {
  const out: T[][] = [];
  let start = 0;
  for (const size of sizes) {
    out.push(order.slice(start, start + size));
    start += size;
  }
  return out;
}

/**
 * Target division for a new pair from its own rating band (#463, spec 10):
 * `< 1150` → rookie, `1150..1349` → rez, `>= 1350` → bronz.
 */
export function targetDivision(rating: number): Division {
  if (rating < 1150) return "rookie";
  if (rating < 1350) return "rez";
  return "bronz";
}

/**
 * 0-based index of the bottom group of `division` in a `groupCount`-group
 * ladder (`divisionSizes` / `divisionOf` equal thirds). Falls back to the
 * lowest available division when fewer than 3 groups exist.
 */
export function divisionBottom(division: Division, groupCount: number): number {
  if (groupCount <= 0) return 0;
  const sizes = divisionSizes(groupCount);
  if (division === "bronz") return sizes.bronz - 1;
  if (division === "rez") return sizes.rez > 0 ? sizes.bronz + sizes.rez - 1 : groupCount - 1;
  return groupCount - 1;
}

/**
 * Why a pair of the ending phase is not in the next phase's draft (spec 8,
 * 10): withdrawn mid-phase (out of the tables already), a 3rd strike, opted
 * out ("Nem folytatja", #395), dissolved, or taken out of the season.
 */
export type LeaveReason = "withdrawn" | "strikes" | "opted_out" | "dissolved" | "taken_out";

/** What decides whether a pair of the final tables leaves at the switch. */
export interface LeaverFacts {
  /** Its 3rd strike sends it off after the phase (spec 8). */
  readonly strikes: boolean;
  /** A player of the pair opted out of the next phase before the deadline (#395). */
  readonly optedOut: boolean;
  /** The pair is still active (not dissolved). */
  readonly active: boolean;
  /** Its season entry still counts (not taken out). */
  readonly entered: boolean;
}

/**
 * The reason a pair of the final tables leaves after promotion and
 * relegation, or null when it plays on (default in, #395): a 3rd strike
 * first, then an opt-out, then a dissolved pair, then an entry taken out.
 * An opted-out pair that dissolves after the deadline (to form new pairs)
 * still leaves as "Nem folytatja".
 */
export function leaveReason(f: LeaverFacts): Exclude<LeaveReason, "withdrawn"> | null {
  if (f.strikes) return "strikes";
  if (f.optedOut) return "opted_out";
  if (!f.active) return "dissolved";
  if (!f.entered) return "taken_out";
  return null;
}

/**
 * What a permanent partner change does at the round switch it starts at
 * (#403, D179, with #395's opt-out):
 * - "ends": the staying player (who would play on in the new pair) opted
 *   out: the old pair leaves as "Nem folytatja" like any opted-out pair, and
 *   the change doesn't start.
 * - "new_pair": the old pair leaves by a 3rd strike: the new pair is placed
 *   by the new-pair rules.
 * - "keeps_spot": otherwise the new pair takes the old pair's spot. The
 *   leaving player's opt-out changes nothing (they leave anyway), nor does a
 *   dissolved pair or a taken-out entry (the change ends the old pair).
 */
export type ChangeAtSwitch = "keeps_spot" | "new_pair" | "ends";

export function changeAtSwitch(f: { readonly strikes: boolean; readonly optedOutBy: "staying" | "leaving" | null }): ChangeAtSwitch {
  if (f.optedOutBy === "staying") return "ends";
  if (f.strikes) return "new_pair";
  return "keeps_spot";
}

/** The leave reason of the old pair of a partner change (changeAtSwitch): only a 3rd strike or the staying player's opt-out. */
export function changeLeaveReason(f: { readonly strikes: boolean; readonly optedOutBy: "staying" | "leaving" | null }): "strikes" | "opted_out" | null {
  const at = changeAtSwitch(f);
  return at === "ends" ? (f.strikes ? "strikes" : "opted_out") : at === "new_pair" ? "strikes" : null;
}

/**
 * Whether an opt-out made in `optOutPhase` (null: none) ends the pair's
 * season after `endingPhase` (#395): the pair plays the phase it opted out
 * in to the end and leaves at the switch after it.
 */
export function optedOutAfter(optOutPhase: number | null, endingPhase: number): boolean {
  return optOutPhase !== null && optOutPhase <= endingPhase;
}

export interface RoundSwitchInput<T extends SeedablePair> {
  /** The ending phase's final tables, top group first, each in table order (withdrawn pairs left out). */
  readonly tables: readonly (readonly T[])[];
  /** Whether this is a fast-calibration switch (isFastSwitch). */
  readonly fast: boolean;
  /** Pairs of the tables that leave after promotion and relegation: a 3rd strike, opted out, dissolved, taken out (leaveReason). */
  readonly leaves: (pair: T) => boolean;
  /** New pairs (late entries, re-formed pairs, returning players), in entry order. */
  readonly newPairs: readonly T[];
  /** Permanent partner changes that start at this switch (#403), in the order they became final. */
  readonly changes?: readonly PartnerChange<T>[];
}

/**
 * A permanent partner change (#402, #403, D179): the pair of the ending
 * phase's tables (`old`) and the pair formed from its staying player and the
 * new partner (`pair`), rated as any pair (its players' average Elo).
 */
export interface PartnerChange<T> {
  readonly old: T;
  readonly pair: T;
}

/**
 * The new pairs of permanent partner changes take their old pairs' spots
 * (#403, spec 10, D179): each old pair still in the groups after promotion,
 * relegation and leavers is replaced, in place, by its new pair. A change
 * whose old pair is not there has no spot to keep: its new pair comes back in
 * `unplaced`. Returns new groups.
 */
export function keepSpots<T>(groups: readonly (readonly T[])[], changes: readonly PartnerChange<T>[]): { groups: T[][]; unplaced: T[] } {
  const by = new Map(changes.map((c) => [c.old, c.pair]));
  const kept = new Set<T>();
  const out = groups.map((g) =>
    g.map((p) => {
      const pair = by.get(p);
      if (pair === undefined) return p;
      kept.add(p);
      return pair;
    }),
  );
  return { groups: out, unplaced: changes.filter((c) => !kept.has(c.old)).map((c) => c.pair) };
}

/** Structured movement reason for every pair in the next round (#463). */
export type MoveReason = "promoted" | "relegated" | "stayed" | "extra_promoted" | "shifted_for_new_pair" | "new";

export interface RoundSwitchDraft<T> {
  readonly groups: T[][];
  readonly reasons: Map<T, MoveReason>;
}

type OriginRole = "fromAbove" | "stay" | "fromBelow" | "new";

interface Entry<T> {
  pair: T;
  role: OriginRole;
  origGroup: number | null;
  origPlace: number;
  reason: MoveReason;
}

const ROLE_ORDER: Record<OriginRole, number> = { fromAbove: 0, stay: 1, fromBelow: 2, new: 3 };

/**
 * Picks the best pair from a lower group to move up by pótfeljutás (#463):
 * 1. Best `stay` pair (lowest `origPlace`, tie: lowest `origGroup`).
 * 2. Else best `fromBelow` pair (`promoted` before `extra_promoted`, then lowest `origPlace`).
 * 3. Else (only when no non-relegated pair remains) best `fromAbove` pair (lowest `origPlace`).
 */
function pickForExtraPromotion<T>(group: readonly Entry<T>[]): number {
  let best = -1;
  const tier = (e: Entry<T>) => (e.role === "stay" ? 0 : e.role === "fromBelow" ? (e.reason === "promoted" ? 1 : 2) : e.role === "new" ? 3 : 4);
  for (let i = 0; i < group.length; i++) {
    if (best < 0) {
      best = i;
      continue;
    }
    const a = group[i]!;
    const b = group[best]!;
    const ta = tier(a);
    const tb = tier(b);
    if (
      ta < tb ||
      (ta === tb &&
        (a.origPlace < b.origPlace ||
          (a.origPlace === b.origPlace && (a.origGroup ?? Number.MAX_SAFE_INTEGER) < (b.origGroup ?? Number.MAX_SAFE_INTEGER))))
    ) {
      best = i;
    }
  }
  return best;
}

/**
 * Picks the pair to shift down out of a group by standings priority (#463),
 * protecting promoted 1st-place winners (`fromBelow`) until last:
 * 1. `stay` — worst `origPlace` first.
 * 2. `new` — last entered first.
 * 3. `fromAbove` — worst `origPlace` first.
 * 4. `fromBelow` — `extra_promoted` before `promoted`, then worst `origPlace` first.
 */
function pickForShiftDown<T>(group: readonly Entry<T>[], exclude?: Entry<T>): number {
  let best = -1;
  const tier = (e: Entry<T>) =>
    e.role === "stay" ? 0 : e.role === "new" ? 1 : e.role === "fromAbove" ? 2 : e.reason === "extra_promoted" ? 3 : 4;
  for (let i = 0; i < group.length; i++) {
    const a = group[i]!;
    if (a === exclude) continue;
    if (best < 0) {
      best = i;
      continue;
    }
    const b = group[best]!;
    const ta = tier(a);
    const tb = tier(b);
    if (
      ta < tb ||
      (ta === tb &&
        (a.origPlace > b.origPlace ||
          (a.origPlace === b.origPlace && (a.origGroup ?? -1) > (b.origGroup ?? -1))))
    ) {
      best = i;
    }
  }
  return best;
}

/**
 * Picks the top-merit pair from `E + 1` to join the new middle group during a
 * local `4 + 4 + 1 -> 3 + 3 + 3` split:
 * 1. `fromAbove` (the pair relegated from `E`, keeping its `"relegated"` reason).
 * 2. Else best `stay` (lowest `origPlace`).
 * 3. Else best `fromBelow` (`promoted` before `extra_promoted`, lowest `origPlace`).
 * 4. Else first `new`.
 */
function pickTopFromLower<T>(group: readonly Entry<T>[]): number {
  let best = -1;
  const tier = (e: Entry<T>) => (e.role === "fromAbove" ? 0 : e.role === "stay" ? 1 : e.role === "fromBelow" ? (e.reason === "promoted" ? 2 : 3) : 4);
  for (let i = 0; i < group.length; i++) {
    if (best < 0) {
      best = i;
      continue;
    }
    const a = group[i]!;
    const b = group[best]!;
    const ta = tier(a);
    const tb = tier(b);
    if (
      ta < tb ||
      (ta === tb &&
        (a.origPlace < b.origPlace ||
          (a.origPlace === b.origPlace && (a.origGroup ?? Number.MAX_SAFE_INTEGER) < (b.origGroup ?? Number.MAX_SAFE_INTEGER))))
    ) {
      best = i;
    }
  }
  return best;
}

/**
 * Whether an open-seat group of 3 at a division bottom should absorb one pair
 * from a batch of `batchLen` new pairs targeting that division (so 1, 2, or 4
 * new pairs fill it cleanly; 3, 6, ... form dedicated new groups below with
 * zero displacement).
 */
function shouldFillThree(batchLen: number): boolean {
  return batchLen === 1 || batchLen === 2 || groupSizes(batchLen - 1) !== null;
}

/**
 * The next phase's draft groups (#463, spec 10):
 * A. 1-up/1-down (or fast switch if `input.fast`) on final tables.
 * B. Remove leavers and apply `keepSpots` for permanent partner changes.
 * C. Fill holes top-down by pótfeljutás (or a matching division-bottom new pair).
 * D. Place remaining new pairs at their rating-band division bottom (`< 1150`
 *    rookie, `< 1350` rez, `>= 1350` bronz) using flexible 3-pair groups.
 * E. Order each group by origin/merit (`fromAbove` -> `stay` by place ->
 *    `fromBelow` promoted then extra-promoted -> `new` in entry order), with
 *    zero Elo reshuffling of continuing pairs.
 */
export function roundSwitchDraft<T extends SeedablePair>(input: RoundSwitchInput<T>): RoundSwitchDraft<T> {
  const { tables, fast, leaves, newPairs, changes = [] } = input;
  const last = tables.length - 1;
  const up = tables.map((t, i) => (i === 0 ? 0 : Math.min(borderSwaps(tables[i - 1]!.length, t.length, fast), t.length)));
  const down = tables.map((t, i) => (i === last ? 0 : Math.min(borderSwaps(t.length, tables[i + 1]!.length, fast), t.length - up[i]!)));

  // Step A — 1-up / 1-down (or fast switch if `fast`)
  let groups: Entry<T>[][] = tables.map((t, i) => {
    const entries: Entry<T>[] = [];
    if (i > 0) {
      const above = tables[i - 1]!;
      for (let idx = above.length - down[i - 1]!; idx < above.length; idx++) {
        entries.push({ pair: above[idx]!, role: "fromAbove", origGroup: i - 1, origPlace: idx, reason: "relegated" });
      }
    }
    for (let idx = up[i]!; idx < t.length - down[i]!; idx++) {
      entries.push({ pair: t[idx]!, role: "stay", origGroup: i, origPlace: idx, reason: "stayed" });
    }
    if (i < last) {
      const below = tables[i + 1]!;
      for (let idx = 0; idx < up[i + 1]!; idx++) {
        entries.push({ pair: below[idx]!, role: "fromBelow", origGroup: i + 1, origPlace: idx, reason: "promoted" });
      }
    }
    return entries;
  });

  // Track each ending group's pre-leaver size (capped at 4) so pre-existing
  // flexible 3-pair groups stay 3 unless a leaver creates a hole or pairs below
  // would otherwise be stranded with < 3 pairs.
  const targetSizes = tables.map((t) => Math.min(FULL_GROUP, t.length));

  // Step B — Remove leavers & apply keepSpots for permanent partner changes
  groups = groups.map((g) => g.filter((e) => !leaves(e.pair)));
  const changeByOld = new Map(changes.map((c) => [c.old, c.pair]));
  const kept = new Set<T>();
  for (const g of groups) {
    for (const e of g) {
      const nextPair = changeByOld.get(e.pair);
      if (nextPair !== undefined) {
        kept.add(e.pair);
        e.pair = nextPair;
      }
    }
  }
  const unplaced = changes.filter((c) => !kept.has(c.old)).map((c) => c.pair);
  const allNew = [...newPairs, ...unplaced];
  const newByDiv: Record<Division, Entry<T>[]> = { bronz: [], rez: [], rookie: [] };
  allNew.forEach((pair, entryIdx) => {
    newByDiv[targetDivision(pair.averageElo)].push({ pair, role: "new", origGroup: null, origPlace: entryIdx, reason: "new" });
  });

  // Step C — Fill holes top-down via pótfeljutás and division-bottom new pairs
  const initialCount = groups.length;
  if (initialCount > 0) {
    const matchingDivisions = (groupIdx: number): Division[] =>
      DIVISIONS.filter((d) => divisionBottom(d, initialCount) === groupIdx);

    const remainingNewAtOrBelow = (groupIdx: number): number =>
      DIVISIONS.reduce((sum, d) => sum + (divisionBottom(d, initialCount) >= groupIdx ? newByDiv[d].length : 0), 0);

    const extraFromAbove = (groupIdx: number): number =>
      DIVISIONS.reduce((count, d) => {
        const E = divisionBottom(d, initialCount);
        if (E >= groupIdx || newByDiv[d].length !== 1) return count;
        for (let k = E; k < groupIdx; k++) {
          if (groups[k]!.length < FULL_GROUP) return count;
        }
        return count + 1;
      }, 0);

    for (let i = 0; i < initialCount; i++) {
      // Absorb matching division-bottom new pairs into open seats first.
      while (groups[i]!.length < FULL_GROUP) {
        const div = matchingDivisions(i).find((d) => {
          const len = newByDiv[d].length;
          return len > 0 && (groups[i]!.length < 3 || shouldFillThree(len));
        });
        if (!div) break;
        groups[i]!.push(newByDiv[div].shift()!);
      }

      const incoming = extraFromAbove(i);
      const rem = groups.slice(i).reduce((n, g) => n + g.length, 0) + remainingNewAtOrBelow(i) + incoming;
      if (rem === 0) continue;

      const cap = Math.max(targetSizes[i] ?? FULL_GROUP, groups[i]!.length);
      const desired = Math.min(cap, switchSizes(rem)[0] ?? FULL_GROUP);
      while (groups[i]!.length + incoming < desired) {
        let donor = -1;
        for (let j = i + 1; j < initialCount; j++) {
          if (groups[j]!.length > 0) {
            donor = j;
            break;
          }
        }
        if (donor < 0) break;
        const idx = pickForExtraPromotion(groups[donor]!);
        const moved = groups[donor]!.splice(idx, 1)[0]!;
        moved.role = "fromBelow";
        moved.reason = "extra_promoted";
        groups[i]!.push(moved);
      }
    }

    groups = groups.filter((g) => g.length > 0);

    // Tail repair when leavers left the bottom group with < 3 pairs and the
    // continuing total admits valid 3/4 groups (e.g. 4+2 -> 3+3, 4+3+2 -> 3+3+3,
    // 3+3+2 -> 4+4).
    const continuingTotal = groups.reduce((n, g) => n + g.length, 0);
    if (groups.length >= 2 && groups[groups.length - 1]!.length < 3 && groupSizes(continuingTotal) !== null) {
      while (groups.length >= 2 && groups[groups.length - 1]!.length < 3) {
        const lastIdx = groups.length - 1;
        let fullIdx = -1;
        for (let j = lastIdx - 1; j >= 0; j--) {
          if (groups[j]!.length >= FULL_GROUP) {
            fullIdx = j;
            break;
          }
        }
        if (fullIdx >= 0) {
          for (let j = fullIdx; j < lastIdx; j++) {
            const moved = groups[j]!.splice(pickForShiftDown(groups[j]!), 1)[0]!;
            moved.role = "fromAbove";
            moved.reason = "relegated";
            groups[j + 1]!.push(moved);
          }
        } else {
          let targetIdx = -1;
          for (let j = lastIdx - 1; j >= 0; j--) {
            if (groups[j]!.length < FULL_GROUP) {
              targetIdx = j;
              break;
            }
          }
          if (targetIdx < 0) break;
          const moved = groups[lastIdx]!.splice(pickForExtraPromotion(groups[lastIdx]!), 1)[0]!;
          moved.role = "fromBelow";
          moved.reason = "extra_promoted";
          groups[targetIdx]!.push(moved);
          if (groups[lastIdx]!.length === 0) groups.pop();
        }
      }
    }
  }

  // Step D — Place remaining new pairs at division bottoms with flexible 3-pair groups
  if (groups.length === 0) {
    const combined = [...newByDiv.bronz, ...newByDiv.rez, ...newByDiv.rookie];
    if (combined.length > 0) groups = cut(combined, switchSizes(combined.length));
  } else {
    for (const div of DIVISIONS) {
      const batch = newByDiv[div];
      if (batch.length === 0) continue;

      const E = divisionBottom(div, groups.length);
      if (groups[E]!.length < FULL_GROUP) {
        if (groups[E]!.length < 3) {
          while (batch.length > 0 && groups[E]!.length < FULL_GROUP) {
            groups[E]!.push(batch.shift()!);
          }
        } else if (shouldFillThree(batch.length)) {
          groups[E]!.push(batch.shift()!);
        }
        if (batch.length === 0) continue;
      }

      const k = batch.length;
      const directSizes = groupSizes(k);
      if (directSizes !== null) {
        // 3, 4, 6, 7, ... new pairs form dedicated group(s) right below E.
        groups.splice(E + 1, 0, ...cut(batch, directSizes));
      } else if (k === 2 || k === 5) {
        // Split only E into 3 + 3 (or 3 + 3 + 3).
        const picked = groups[E]!.splice(pickForShiftDown(groups[E]!), 1)[0]!;
        picked.role = "fromAbove";
        picked.reason = "shifted_for_new_pair";
        const added: Entry<T>[][] =
          k === 2 ? [[picked, batch[0]!, batch[1]!]] : [[picked, batch[0]!, batch[1]!], [batch[2]!, batch[3]!, batch[4]!]];
        groups.splice(E + 1, 0, ...added);
      } else {
        // k === 1
        const np = batch[0]!;
        const spot = groups.findIndex((g, idx) => idx >= E && g.length < FULL_GROUP);
        if (spot === E) {
          groups[E]!.push(np);
        } else if (spot > E) {
          groups[E]!.push(np);
          for (let j = E; j < spot; j++) {
            const shifted = groups[j]!.splice(pickForShiftDown(groups[j]!, j === E ? np : undefined), 1)[0]!;
            shifted.role = "fromAbove";
            shifted.reason = "shifted_for_new_pair";
            groups[j + 1]!.push(shifted);
          }
        } else if (E + 1 < groups.length) {
          // Local split: E (4) + (E+1) (4) + np (1) -> 3 + 3 + 3
          const pE = groups[E]!.splice(pickForShiftDown(groups[E]!), 1)[0]!;
          pE.role = "fromAbove";
          pE.reason = "shifted_for_new_pair";
          const pNext = groups[E + 1]!.splice(pickTopFromLower(groups[E + 1]!), 1)[0]!;
          if (pNext.role !== "fromAbove") {
            pNext.role = "fromBelow";
            pNext.reason = "extra_promoted";
          }
          groups.splice(E + 1, 0, [pE, pNext, np]);
        } else if (E - 1 >= 0) {
          if (groups[E - 1]!.length >= FULL_GROUP) {
            // Local split at the bottom: (E-1) (4) + E (4) + np (1) -> 3 + 3 + 3
            const pPrev = groups[E - 1]!.splice(pickForShiftDown(groups[E - 1]!), 1)[0]!;
            pPrev.role = "fromAbove";
            pPrev.reason = "shifted_for_new_pair";
            const pE1 = groups[E]!.splice(pickForShiftDown(groups[E]!), 1)[0]!;
            pE1.role = "fromAbove";
            pE1.reason = "shifted_for_new_pair";
            const pE2 = groups[E]!.splice(pickForShiftDown(groups[E]!), 1)[0]!;
            pE2.role = "fromAbove";
            pE2.reason = "shifted_for_new_pair";
            groups[E]!.push(pPrev);
            groups.splice(E + 1, 0, [pE1, pE2, np]);
          } else {
            // E-1 has an open seat (e.g. [3, 4] + 1 -> [4, 4]): extra-promote 1 from E into E-1 and place np in E.
            const movedUp = groups[E]!.splice(pickForExtraPromotion(groups[E]!), 1)[0]!;
            movedUp.role = "fromBelow";
            movedUp.reason = "extra_promoted";
            groups[E - 1]!.push(movedUp);
            groups[E]!.push(np);
          }
        } else {
          // Single 4-pair group + 1 new pair (5 pairs total, flagged for organizer).
          groups[0]!.push(np);
        }
      }
    }
  }

  // Step E — Merit/origin order inside every group (never Elo-sorted)
  const reasons = new Map<T, MoveReason>();
  const out = groups.map((g) => {
    const sorted = [...g].sort((a, b) => {
      const r = ROLE_ORDER[a.role] - ROLE_ORDER[b.role];
      if (r !== 0) return r;
      if (a.role === "fromBelow") {
        const promo = (a.reason === "promoted" ? 0 : 1) - (b.reason === "promoted" ? 0 : 1);
        if (promo !== 0) return promo;
      }
      const og = (a.origGroup ?? Number.MAX_SAFE_INTEGER) - (b.origGroup ?? Number.MAX_SAFE_INTEGER);
      if (og !== 0) return og;
      return a.origPlace - b.origPlace;
    });
    for (const e of sorted) reasons.set(e.pair, e.reason);
    return sorted.map((e) => e.pair);
  });

  return { groups: out, reasons };
}
