import { describe, expect, it } from "vitest";
import {
  borderSwaps,
  changeAtSwitch,
  changeLeaveReason,
  DEFAULT_FAST_SWITCHES,
  divisionBottom,
  isFastSwitch,
  keepSpots,
  leaveReason,
  optedOutAfter,
  promoteAndRelegate,
  roundSwitchDraft,
  switchSizes,
  targetDivision,
  type MoveReason,
} from "./promotion";
import { SHORT_SETS } from "./results";
import { groupStandings, type GroupMatch } from "./standings";

interface Pair {
  readonly id: string;
  readonly averageElo: number;
}

const p = (id: string, averageElo = 1200): Pair => ({ id, averageElo });
const ids = (groups: readonly (readonly { id: string }[])[]) => groups.map((g) => g.map((x) => x.id));
/** Tables of pairs named by group and place: G1P1 is group 1's winner. Elo falls down the ladder. */
function tables(...sizes: number[]): Pair[][] {
  let elo = 2000;
  return sizes.map((n, g) => Array.from({ length: n }, (_, i) => p(`G${g + 1}P${i + 1}`, (elo -= 10))));
}
const none = () => false;

const reasonsById = (reasons: ReadonlyMap<Pair, MoveReason>): Record<string, MoveReason> =>
  Object.fromEntries([...reasons.entries()].map(([pair, r]) => [pair.id, r]));

describe("isFastSwitch (#463: default is 1-up/1-down everywhere)", () => {
  it("defaults to 0 fast switches so even season 1 round 1 uses 1-up/1-down", () => {
    expect(DEFAULT_FAST_SWITCHES).toBe(0);
    expect(isFastSwitch({ firstSeason: true, endingPhase: 1, fastSwitches: DEFAULT_FAST_SWITCHES })).toBe(false);
    expect(isFastSwitch({ firstSeason: true, endingPhase: 2, fastSwitches: DEFAULT_FAST_SWITCHES })).toBe(false);
    expect(isFastSwitch({ firstSeason: false, endingPhase: 1, fastSwitches: DEFAULT_FAST_SWITCHES })).toBe(false);
  });

  it("still honours explicit fastSwitches > 0 in the league's first season", () => {
    expect([1, 2, 3].map((endingPhase) => isFastSwitch({ firstSeason: true, endingPhase, fastSwitches: 2 }))).toEqual([true, true, false]);
    expect(isFastSwitch({ firstSeason: false, endingPhase: 1, fastSwitches: 2 })).toBe(false);
  });
});

describe("borderSwaps (spec 10)", () => {
  it("is 1 at a normal switch", () => {
    expect(borderSwaps(4, 4, false)).toBe(1);
    expect(borderSwaps(3, 3, false)).toBe(1);
  });

  it("is 2 at a fast switch between two groups of 4, 1 when either has 3", () => {
    expect(borderSwaps(4, 4, true)).toBe(2);
    expect(borderSwaps(4, 3, true)).toBe(1);
    expect(borderSwaps(3, 4, true)).toBe(1);
  });
});

describe("promoteAndRelegate (spec 10: 1st up, last down)", () => {
  it("moves the right pairs in a 3-group league; the top winner and the bottom last stay", () => {
    expect(ids(promoteAndRelegate(tables(4, 4, 4), false))).toEqual([
      ["G1P1", "G1P2", "G1P3", "G2P1"],
      ["G1P4", "G2P2", "G2P3", "G3P1"],
      ["G2P4", "G3P2", "G3P3", "G3P4"],
    ]);
  });

  it("relegates the 3rd of a group of 3", () => {
    expect(ids(promoteAndRelegate(tables(4, 3, 3), false))).toEqual([
      ["G1P1", "G1P2", "G1P3", "G2P1"],
      ["G1P4", "G2P2", "G3P1"],
      ["G2P3", "G3P2", "G3P3"],
    ]);
  });

  it("leaves a single group as it is", () => {
    expect(ids(promoteAndRelegate(tables(4), true))).toEqual([["G1P1", "G1P2", "G1P3", "G1P4"]]);
  });

  it("swaps 2 at every border of groups of 4 at a fast switch", () => {
    expect(ids(promoteAndRelegate(tables(4, 4, 4), true))).toEqual([
      ["G1P1", "G1P2", "G2P1", "G2P2"],
      ["G1P3", "G1P4", "G3P1", "G3P2"],
      ["G2P3", "G2P4", "G3P3", "G3P4"],
    ]);
  });

  it("swaps only 1 at a fast switch where a group of 3 borders", () => {
    expect(ids(promoteAndRelegate(tables(4, 4, 3), true))).toEqual([
      ["G1P1", "G1P2", "G2P1", "G2P2"],
      ["G1P3", "G1P4", "G2P3", "G3P1"],
      ["G2P4", "G3P2", "G3P3"],
    ]);
  });

  it("sends a lone pair up, never both ways", () => {
    expect(ids(promoteAndRelegate(tables(4, 1, 4), false))).toEqual([
      ["G1P1", "G1P2", "G1P3", "G2P1"],
      ["G1P4", "G3P1"],
      ["G3P2", "G3P3", "G3P4"],
    ]);
  });

  it("takes the order from the table, so a three-way tie resolved by groupStandings decides who goes up", () => {
    const score = { sets: [[4, 2], [4, 2]] as const };
    const matches: GroupMatch[] = [
      { a: "A", b: "B", outcome: { kind: "played", score } },
      { a: "B", b: "C", outcome: { kind: "played", score } },
      { a: "C", b: "A", outcome: { kind: "played", score } },
    ];
    const elo: Record<string, number> = { A: 1100, B: 1200, C: 1300 };
    const table = groupStandings(
      ["A", "B", "C"].map((id) => ({ id, elo: elo[id]! })),
      matches,
      SHORT_SETS,
    ).map((r) => p(r.id, r.elo));
    const above = [p("X1"), p("X2"), p("X3")];
    expect(ids(promoteAndRelegate([above, table], false))).toEqual([["X1", "X2", "C"], ["X3", "B", "A"]]);
  });

  it("computes switchSizes cleanly", () => {
    expect(switchSizes(5)).toEqual([4, 1]);
    expect(switchSizes(2)).toEqual([2]);
    expect(switchSizes(0)).toEqual([]);
    expect(switchSizes(10)).toEqual([4, 3, 3]);
  });
});

describe("targetDivision and divisionBottom (#463: rating bands and equal thirds)", () => {
  it("maps pair rating solely by band (<1150 rookie, 1150..1349 rez, >=1350 bronz)", () => {
    expect(targetDivision(1000)).toBe("rookie");
    expect(targetDivision(1149.9)).toBe("rookie");
    expect(targetDivision(1150)).toBe("rez");
    expect(targetDivision(1200)).toBe("rez");
    expect(targetDivision(1349.9)).toBe("rez");
    expect(targetDivision(1350)).toBe("bronz");
    expect(targetDivision(1400)).toBe("bronz");
    expect(targetDivision(1600)).toBe("bronz");
  });

  it("finds the bottom group of each division using equal thirds and falls back below 3 groups", () => {
    expect([divisionBottom("bronz", 1), divisionBottom("rez", 1), divisionBottom("rookie", 1)]).toEqual([0, 0, 0]);
    expect([divisionBottom("bronz", 2), divisionBottom("rez", 2), divisionBottom("rookie", 2)]).toEqual([0, 1, 1]);
    expect([divisionBottom("bronz", 3), divisionBottom("rez", 3), divisionBottom("rookie", 3)]).toEqual([0, 1, 2]);
    expect([divisionBottom("bronz", 4), divisionBottom("rez", 4), divisionBottom("rookie", 4)]).toEqual([0, 2, 3]);
    expect([divisionBottom("bronz", 5), divisionBottom("rez", 5), divisionBottom("rookie", 5)]).toEqual([0, 2, 4]);
    expect([divisionBottom("bronz", 6), divisionBottom("rez", 6), divisionBottom("rookie", 6)]).toEqual([1, 3, 5]);
    expect([divisionBottom("bronz", 7), divisionBottom("rez", 7), divisionBottom("rookie", 7)]).toEqual([1, 4, 6]);
  });
});

describe("roundSwitchDraft: hole filling by pótfeljutás (#463 req 3)", () => {
  it("fills a hole in an upper group by extra-promoting 2nd place from below while relegated pairs stay down", () => {
    const { groups, reasons } = roundSwitchDraft({
      tables: tables(4, 4, 4),
      fast: false,
      leaves: (x) => x.id === "G2P1", // promoted winner of G2 leaves, opening a hole in G1
      newPairs: [],
    });
    expect(ids(groups)).toEqual([
      ["G1P1", "G1P2", "G1P3", "G2P2"],
      ["G1P4", "G2P3", "G3P1", "G3P2"],
      ["G2P4", "G3P3", "G3P4"],
    ]);
    expect(reasonsById(reasons)).toMatchObject({
      G1P1: "stayed",
      G1P4: "relegated",
      G2P2: "extra_promoted",
      G2P4: "relegated",
      G3P1: "promoted",
      G3P2: "extra_promoted",
    });
  });

  it("only pulls a relegated pair back up if the lower group has no non-relegated pair left", () => {
    const out = new Set(["G1P1", "G2P2", "G2P3", "G3P1"]);
    const { groups, reasons } = roundSwitchDraft({
      tables: tables(4, 4),
      fast: false,
      leaves: (x) => out.has(x.id),
      newPairs: [],
    });
    // G1 has G1P2, G1P3, G2P1 (3); G2 only has G1P4 (relegated) and G2P4 (stay) -> wait G2 has G2P4 (stay) so G2P4 moves up first!
    expect(ids(groups)).toEqual([["G1P2", "G1P3", "G2P1", "G2P4"], ["G1P4"]]);
    expect(reasonsById(reasons).G2P4).toBe("extra_promoted");

    // When G2 truly only has G1P4 (relegated), G1 pulls G1P4 back up:
    const out2 = new Set(["G1P1", "G2P2", "G2P3", "G2P4"]);
    const onlyRelegated = roundSwitchDraft({ tables: tables(4, 4), fast: false, leaves: (x) => out2.has(x.id), newPairs: [] });
    expect(ids(onlyRelegated.groups)).toEqual([["G1P2", "G1P3", "G2P1", "G1P4"]]);
  });

  it("handles multiple leavers top-down: 24 -> 22 gives 4+4+4+4+3+3 and 24 -> 21 gives 4+4+4+3+3+3", () => {
    const leaveTwo = new Set(["G1P2", "G2P3"]);
    const res22 = roundSwitchDraft({ tables: tables(4, 4, 4, 4, 4, 4), fast: false, leaves: (x) => leaveTwo.has(x.id), newPairs: [] });
    expect(res22.groups.map((g) => g.length)).toEqual([4, 4, 4, 4, 3, 3]);

    const leaveThree = new Set(["G1P2", "G2P3", "G3P3"]);
    const res21 = roundSwitchDraft({ tables: tables(4, 4, 4, 4, 4, 4), fast: false, leaves: (x) => leaveThree.has(x.id), newPairs: [] });
    expect(res21.groups.map((g) => g.length)).toEqual([4, 4, 4, 3, 3, 3]);

    const leaveFour = new Set(["G1P2", "G2P3", "G3P3", "G4P3"]);
    const res20 = roundSwitchDraft({ tables: tables(4, 4, 4, 4, 4, 4), fast: false, leaves: (x) => leaveFour.has(x.id), newPairs: [] });
    expect(res20.groups.map((g) => g.length)).toEqual([4, 4, 4, 4, 4]);
  });

  it("stops cascading when a new pair fills the open seat at its division bottom, leaving lower divisions untouched", () => {
    const t = tables(4, 4, 4, 4, 4, 4); // 6 groups: Bronz(1-2), Réz(3-4), Rookie(5-6)
    const { groups, reasons } = roundSwitchDraft({
      tables: t,
      fast: false,
      leaves: (x) => x.id === "G3P2", // hole in Réz top (G3)
      newPairs: [p("NewRez", 1200)],
    });
    expect(groups.map((g) => g.length)).toEqual([4, 4, 4, 4, 4, 4]);
    // G4P2 moves up to fill G3; NewRez fills G4 (bottom of Réz); Rookie G5 and G6 do not move at all!
    expect(ids(groups)[2]).toContain("G4P2");
    expect(ids(groups)[3]).toContain("NewRez");
    expect(reasonsById(reasons).NewRez).toBe("new");
    expect(reasonsById(reasons).G4P2).toBe("extra_promoted");
    expect(ids(groups).slice(4)).toEqual(ids(promoteAndRelegate(t, false)).slice(4));
  });

  it("repairs bottom groups under 3 pairs after leavers when continuing total is splittable", () => {
    const res8 = roundSwitchDraft({ tables: tables(4, 4), fast: false, leaves: (x) => x.id === "G2P3" || x.id === "G2P4", newPairs: [] });
    expect(res8.groups.map((g) => g.length)).toEqual([3, 3]);
  });
});

describe("roundSwitchDraft: new pairs at division bottom with flexible 3-pair groups (#463 req 4-6)", () => {
  it("3, 4, 6, 7 new pairs in a full division form dedicated groups at division bottom with 0 continuing pairs displaced", () => {
    for (const [count, expectedAddedSizes] of [
      [3, [3]],
      [4, [4]],
      [6, [3, 3]],
      [7, [4, 3]],
      [8, [4, 4]],
    ] as const) {
      const t = tables(4, 4, 4, 4, 4, 4);
      const base = promoteAndRelegate(t, false);
      const newPairs = Array.from({ length: count }, (_, i) => p(`NB${i + 1}`, 1400)); // all Bronz
      const { groups, reasons } = roundSwitchDraft({ tables: t, fast: false, leaves: none, newPairs });
      expect(groups.map((g) => g.length)).toEqual([4, 4, ...expectedAddedSizes, 4, 4, 4, 4]);
      // Every continuing group kept its exact pairs without displacement!
      expect(ids(groups.slice(0, 2))).toEqual(ids(base.slice(0, 2)));
      expect(ids(groups.slice(2 + expectedAddedSizes.length))).toEqual(ids(base.slice(2)));
      for (const np of newPairs) expect(reasons.get(np)).toBe("new");
    }
  });

  it("2 or 5 new pairs targeting a full division split only division bottom E into 3+3 (or 3+3+3), touching no other group", () => {
    for (const count of [2, 5] as const) {
      const t = tables(4, 4, 4, 4, 4, 4); // Bronz E = G2 (index 1)
      const base = promoteAndRelegate(t, false);
      const newPairs = Array.from({ length: count }, (_, i) => p(`NB${i + 1}`, 1400));
      const { groups, reasons } = roundSwitchDraft({ tables: t, fast: false, leaves: none, newPairs });
      const expected = count === 2 ? [4, 3, 3, 4, 4, 4, 4] : [4, 3, 3, 3, 4, 4, 4, 4];
      expect(groups.map((g) => g.length)).toEqual(expected);
      // G1 untouched, G3..G6 untouched!
      expect(ids(groups)[0]).toEqual(ids(base)[0]);
      expect(ids(groups).slice(count === 2 ? 3 : 4)).toEqual(ids(base).slice(2));
      // G2's worst-placed staying pair (G2P3) joins NB1, NB2 in the new 3-pair group; promoted G3P1 stays in G2!
      expect(ids(groups)[1]).toEqual(["G1P4", "G2P2", "G3P1"]);
      expect(ids(groups)[2]).toEqual(["G2P3", "NB1", "NB2"]);
      expect(reasonsById(reasons).G2P3).toBe("shifted_for_new_pair");
      expect(reasonsById(reasons).G3P1).toBe("promoted");
    }
  });

  it("1 new pair targeting a full division shifts 1 pair per border into an existing 3-pair group below, protecting promoted winners", () => {
    const t = tables(4, 4, 4, 4, 4, 3); // 3-pair group at G6
    const { groups, reasons } = roundSwitchDraft({
      tables: t,
      fast: false,
      leaves: none,
      newPairs: [p("NewBronz", 1400)], // targets E = G2 (index 1)
    });
    expect(groups.map((g) => g.length)).toEqual([4, 4, 4, 4, 4, 4]);
    // G1 untouched; NewBronz enters G2; G2P3 -> G3, G3P3 -> G4, G4P3 -> G5, G5P3 -> G6
    expect(ids(groups)[0]).toEqual(["G1P1", "G1P2", "G1P3", "G2P1"]);
    expect(ids(groups)[1]).toContain("NewBronz");
    expect(ids(groups)[1]).toContain("G3P1"); // promoted winner protected!
    expect(ids(groups)[2]).toContain("G2P3");
    expect(ids(groups)[3]).toContain("G3P3");
    expect(ids(groups)[4]).toContain("G4P3");
    expect(ids(groups)[5]).toContain("G5P3");
    expect(reasonsById(reasons)).toMatchObject({
      NewBronz: "new",
      G2P3: "shifted_for_new_pair",
      G3P3: "shifted_for_new_pair",
      G4P3: "shifted_for_new_pair",
      G5P3: "shifted_for_new_pair",
      G3P1: "promoted",
    });
  });

  it("1 new pair with all groups full splits only E and E+1 locally from 4+4+1 into 3+3+3, leaving all other groups untouched", () => {
    const t = tables(4, 4, 4, 4, 4, 4); // Bronz E = G2 (index 1), E+1 = G3 (index 2)
    const base = promoteAndRelegate(t, false);
    const { groups, reasons } = roundSwitchDraft({
      tables: t,
      fast: false,
      leaves: none,
      newPairs: [p("NewBronz", 1400)],
    });
    expect(groups.map((g) => g.length)).toEqual([4, 3, 3, 3, 4, 4, 4]);
    // G1 untouched, and G4..G6 untouched (flexible 3-pair groups stay in place)!
    expect(ids(groups)[0]).toEqual(ids(base)[0]);
    expect(ids(groups).slice(4)).toEqual(ids(base).slice(3));
    // G2 keeps G1P4, G2P2, G3P1; middle group has G2P3 (shifted, 3rd place) + G2P4 (relegated, 4th place) + NewBronz; old G3 keeps G3P2, G3P3, G4P1
    expect(ids(groups)[1]).toEqual(["G1P4", "G2P2", "G3P1"]);
    expect(ids(groups)[2]).toEqual(["G2P3", "G2P4", "NewBronz"]);
    expect(ids(groups)[3]).toEqual(["G3P2", "G3P3", "G4P1"]);
    expect(reasonsById(reasons)).toMatchObject({
      G2P4: "relegated",
      G2P3: "shifted_for_new_pair",
      NewBronz: "new",
    });
  });

  it("1 new pair at the very bottom (E = last) with all groups full splits (E-1)+E+1 into 3+3+3 locally", () => {
    const t = tables(4, 4, 4, 4, 4, 4); // Rookie E = G6 (index 5), E-1 = G5 (index 4)
    const base = promoteAndRelegate(t, false);
    const { groups, reasons } = roundSwitchDraft({
      tables: t,
      fast: false,
      leaves: none,
      newPairs: [p("NewRookie", 1000)],
    });
    expect(groups.map((g) => g.length)).toEqual([4, 4, 4, 4, 3, 3, 3]);
    expect(ids(groups).slice(0, 4)).toEqual(ids(base).slice(0, 4));
    expect(ids(groups)[4]).toEqual(["G4P4", "G5P2", "G6P1"]);
    expect(ids(groups)[5]).toEqual(["G5P3", "G5P4", "G6P2"]);
    expect(ids(groups)[6]).toEqual(["G6P3", "G6P4", "NewRookie"]);
    expect(reasonsById(reasons)).toMatchObject({
      G5P3: "shifted_for_new_pair",
      G6P3: "shifted_for_new_pair",
      G6P4: "shifted_for_new_pair",
      NewRookie: "new",
    });
  });

  it("fills an open 3-pair E-1 group when 1 new pair targets a full bottom group E ([3, 4]+1 -> [4, 4], [4, 3, 4]+1 -> [4, 4, 4])", () => {
    const res34 = roundSwitchDraft({
      tables: tables(3, 4),
      fast: false,
      leaves: none,
      newPairs: [p("NewRookie", 1000)],
    });
    expect(res34.groups.map((g) => g.length)).toEqual([4, 4]);
    expect(ids(res34.groups)[1]).toContain("NewRookie");
    expect(reasonsById(res34.reasons).NewRookie).toBe("new");
    expect(reasonsById(res34.reasons).G2P2).toBe("extra_promoted");

    const res434 = roundSwitchDraft({
      tables: tables(4, 3, 4),
      fast: false,
      leaves: none,
      newPairs: [p("NewRookie", 1000)],
    });
    expect(res434.groups.map((g) => g.length)).toEqual([4, 4, 4]);
    expect(ids(res434.groups)[2]).toContain("NewRookie");
    expect(reasonsById(res434.reasons).NewRookie).toBe("new");
    expect(reasonsById(res434.reasons).G3P2).toBe("extra_promoted");
  });

  it("keeps existing local 3-pair groups in place on subsequent round switches with no forced cascade", () => {
    const t = tables(4, 3, 4, 4); // local 3-pair group at G2
    const { groups } = roundSwitchDraft({ tables: t, fast: false, leaves: none, newPairs: [] });
    expect(groups.map((g) => g.length)).toEqual([4, 3, 4, 4]);
    expect(ids(groups)[1]).toEqual(["G1P4", "G2P2", "G3P1"]);
  });

  it("drafts only new pairs when nobody continues, in entry order within each group", () => {
    const { groups, reasons } = roundSwitchDraft({
      tables: [],
      fast: false,
      leaves: none,
      newPairs: [p("R1", 1001), p("B1", 1400), p("R2", 1002)],
    });
    expect(ids(groups)).toEqual([["R1", "B1", "R2"]]);
    expect([...reasons.values()]).toEqual(["new", "new", "new"]);
  });
});

describe("roundSwitchDraft: Elo invariance & merit order (#463 req 7)", () => {
  it("never moves or reorders continuing pairs when their Elo values change dramatically", () => {
    const t1 = [
      [p("A1", 1000), p("A2", 1200), p("A3", 1400), p("A4", 2000)],
      [p("B1", 900), p("B2", 1500), p("B3", 1800), p("B4", 1900)],
      [p("C1", 800), p("C2", 1600), p("C3", 1700), p("C4", 2200)],
    ];
    // Flip Elos completely while keeping identical table standings:
    const t2 = t1.map((g, gi) => g.map((x, pi) => p(x.id, 2500 - gi * 10 - pi * 100)));

    const d1 = roundSwitchDraft({ tables: t1, fast: false, leaves: (x) => x.id === "B3", newPairs: [p("New", 1200)] });
    const d2 = roundSwitchDraft({ tables: t2, fast: false, leaves: (x) => x.id === "B3", newPairs: [p("New", 1200)] });

    expect(ids(d1.groups)).toEqual(ids(d2.groups));
    expect(reasonsById(d1.reasons)).toEqual(reasonsById(d2.reasons));
  });

  it("orders every group strictly by origin/merit: fromAbove -> stay by place -> promoted -> extra_promoted -> new in entry order", () => {
    const t = tables(4, 4, 4);
    const { groups } = roundSwitchDraft({
      tables: t,
      fast: false,
      leaves: (x) => x.id === "G2P2",
      newPairs: [p("N1", 1200), p("N2", 1210), p("N3", 1190)],
    });
    // G2 has G1P4 (fromAbove), G2P3 (stay), G3P1 (promoted), G3P2 (extra_promoted)
    expect(ids(groups)[1]).toEqual(["G1P4", "G2P3", "G3P1", "G3P2"]);
    // New group below G2 keeps exact entry order N1, N2, N3 despite N2 having higher Elo
    expect(ids(groups)[2]).toEqual(["N1", "N2", "N3"]);
  });
});

describe("default in and opting out (#395)", () => {
  const stays = { strikes: false, optedOut: false, active: true, entered: true };

  it("keeps every pair that does nothing: default in", () => {
    expect(leaveReason(stays)).toBeNull();
    const { groups } = roundSwitchDraft({ tables: tables(4, 4, 4), fast: false, leaves: () => leaveReason(stays) !== null, newPairs: [] });
    expect(groups.flat()).toHaveLength(12);
  });

  it("names an opted-out pair's reason, after a 3rd strike and before a dissolved pair or a taken-out entry", () => {
    expect(leaveReason({ ...stays, optedOut: true })).toBe("opted_out");
    expect(leaveReason({ ...stays, optedOut: true, strikes: true })).toBe("strikes");
    expect(leaveReason({ ...stays, optedOut: true, active: false })).toBe("opted_out");
    expect(leaveReason({ ...stays, optedOut: true, entered: false })).toBe("opted_out");
    expect(leaveReason({ ...stays, active: false })).toBe("dissolved");
    expect(leaveReason({ ...stays, entered: false })).toBe("taken_out");
  });

  it("ends the season after the phase the pair opted out in, not before", () => {
    expect(optedOutAfter(null, 1)).toBe(false);
    expect(optedOutAfter(1, 1)).toBe(true);
    expect(optedOutAfter(2, 1)).toBe(false);
    expect(optedOutAfter(1, 2)).toBe(true);
  });

  it("leaves out two pairs of one group that opt out, and the pairs below move up: 12 become 4+3+3", () => {
    const out = new Set(["G2P2", "G2P3"]);
    const { groups } = roundSwitchDraft({ tables: tables(4, 4, 4), fast: false, leaves: (x) => out.has(x.id), newPairs: [] });
    expect(ids(groups)).toEqual([
      ["G1P1", "G1P2", "G1P3", "G2P1"],
      ["G1P4", "G3P1", "G3P2"],
      ["G2P4", "G3P3", "G3P4"],
    ]);
  });

  it("leaves out a group's winner and last that opt out: the relegated pair stays down and 2nd/3rd move up by pótfeljutás", () => {
    const out = new Set(["G2P1", "G2P4"]);
    const { groups } = roundSwitchDraft({ tables: tables(4, 4, 4), fast: false, leaves: (x) => out.has(x.id), newPairs: [] });
    expect(ids(groups)).toEqual([
      ["G1P1", "G1P2", "G1P3", "G2P2"],
      ["G1P4", "G2P3", "G3P1"],
      ["G3P2", "G3P3", "G3P4"],
    ]);
  });
});

describe("keepSpots and roundSwitchDraft with permanent partner changes (#403, spec 10, D179)", () => {
  const changed = (old: Pair, averageElo = old.averageElo): Pair => p(`${old.id}+new`, averageElo);
  const at = (draft: readonly (readonly { id: string }[])[], id: string) => draft.findIndex((g) => g.some((x) => x.id === id));

  it("an old pair that won its group: the new pair starts one group higher, in the winner's spot", () => {
    const t = tables(4, 4, 4);
    const winner = t[1]![0]!; // G2P1
    const { groups, reasons } = roundSwitchDraft({ tables: t, fast: false, leaves: none, newPairs: [], changes: [{ old: winner, pair: changed(winner) }] });
    expect(at(groups, "G2P1+new")).toBe(0);
    expect(at(groups, "G2P1")).toBe(-1);
    expect(ids(groups)).toEqual([
      ["G1P1", "G1P2", "G1P3", "G2P1+new"],
      ["G1P4", "G2P2", "G2P3", "G3P1"],
      ["G2P4", "G3P2", "G3P3", "G3P4"],
    ]);
    expect(reasons.get(groups[0]![3]!)).toBe("promoted");
  });

  it("an old pair that finished last: the new pair starts one group lower", () => {
    const t = tables(4, 4, 4);
    const last = t[1]![3]!; // G2P4
    const { groups, reasons } = roundSwitchDraft({ tables: t, fast: false, leaves: none, newPairs: [], changes: [{ old: last, pair: changed(last) }] });
    expect(at(groups, "G2P4+new")).toBe(2);
    expect(reasons.get(groups[2]![0]!)).toBe("relegated");
  });

  it("keeps the spot and merit position whatever the new pair's rating (no Elo reordering)", () => {
    const t = tables(4, 4, 4);
    const mid = t[2]![1]!; // G3P2 stays in group 3
    const { groups } = roundSwitchDraft({ tables: t, fast: false, leaves: none, newPairs: [], changes: [{ old: mid, pair: changed(mid, 2500) }] });
    // Still in group 3, and still after G2P4 (fromAbove) in merit order!
    expect(ids(groups)[2]).toEqual(["G2P4", "G3P2+new", "G3P3", "G3P4"]);
  });

  it("an old pair that leaves by a 3rd strike: the new pair is placed by the new-pair rules", () => {
    const t = tables(4, 4, 4);
    const winner = t[0]![0]!; // G1P1, rated 1990: the new pair, 1000, goes to rookie bottom
    const { groups } = roundSwitchDraft({
      tables: t,
      fast: false,
      leaves: (x) => x.id === "G1P1",
      newPairs: [],
      changes: [{ old: winner, pair: changed(winner, 1000) }],
    });
    expect(at(groups, "G1P1")).toBe(-1);
    expect(at(groups, "G1P1+new")).toBe(2);
    const late = roundSwitchDraft({ tables: t, fast: false, leaves: (x) => x.id === "G1P1", newPairs: [p("G1P1+new", 1000)] });
    expect(ids(groups)).toEqual(ids(late.groups));
  });

  it("a group where two pairs change partners: both keep their spots", () => {
    const t = tables(4, 4, 4);
    const [first, , third] = t[1]!; // G2P1 goes up, G2P3 stays
    const { groups } = roundSwitchDraft({
      tables: t,
      fast: false,
      leaves: none,
      newPairs: [],
      changes: [
        { old: first!, pair: changed(first!) },
        { old: third!, pair: changed(third!) },
      ],
    });
    expect(at(groups, "G2P1+new")).toBe(0);
    expect(at(groups, "G2P3+new")).toBe(1);
    expect(groups.flat()).toHaveLength(12);
  });

  it("a group where one pair opts out (#395) and another changes partner: the change keeps its spot, pairs below move up", () => {
    const t = tables(4, 4, 4);
    const stays = t[1]![1]!; // G2P2
    const { groups } = roundSwitchDraft({
      tables: t,
      fast: false,
      leaves: (x) => x.id === "G2P3",
      newPairs: [],
      changes: [{ old: stays, pair: changed(stays) }],
    });
    expect(ids(groups)).toEqual([
      ["G1P1", "G1P2", "G1P3", "G2P1"],
      ["G1P4", "G2P2+new", "G3P1", "G3P2"],
      ["G2P4", "G3P3", "G3P4"],
    ]);
  });

  it("late entries are placed after spots are kept, and a change without a spot after them", () => {
    const t = tables(4, 4);
    const gone = t[0]![1]!; // G1P2 leaves
    const keep = t[1]![2]!; // G2P3
    const { groups } = roundSwitchDraft({
      tables: t,
      fast: false,
      leaves: (x) => x.id === "G1P2",
      newPairs: [p("Late", 1000)],
      changes: [
        { old: gone, pair: changed(gone, 1000) },
        { old: keep, pair: changed(keep) },
      ],
    });
    expect(at(groups, "G2P3+new")).toBe(1);
    expect(groups.flat().map((x) => x.id)).toEqual(expect.arrayContaining(["Late", "G1P2+new"]));
    expect(groups.map((g) => g.length)).toEqual([3, 3, 3]);
    expect(ids(groups)[2]).toContain("Late");
    expect(ids(groups)[2]).toContain("G1P2+new");
  });

  it("keepSpots returns the changes without a spot, in their order, and leaves the input as it was", () => {
    const groups = [[p("A"), p("B")], [p("C")]];
    const out = keepSpots(groups, [
      { old: groups[0]![1]!, pair: p("B2") },
      { old: p("X"), pair: p("X2") },
    ]);
    expect(ids(out.groups)).toEqual([["A", "B2"], ["C"]]);
    expect(out.unplaced.map((x) => x.id)).toEqual(["X2"]);
    expect(ids(groups)).toEqual([["A", "B"], ["C"]]);
  });

  it("with an opt-out (#395): the staying player's ends the change and the pair leaves as opted out; the leaving player's changes nothing", () => {
    expect(changeAtSwitch({ strikes: false, optedOutBy: null })).toBe("keeps_spot");
    expect(changeAtSwitch({ strikes: false, optedOutBy: "leaving" })).toBe("keeps_spot");
    expect(changeAtSwitch({ strikes: true, optedOutBy: "leaving" })).toBe("new_pair");
    expect(changeAtSwitch({ strikes: false, optedOutBy: "staying" })).toBe("ends");
    expect(changeAtSwitch({ strikes: true, optedOutBy: "staying" })).toBe("ends");
    expect(changeLeaveReason({ strikes: false, optedOutBy: "leaving" })).toBeNull();
    expect(changeLeaveReason({ strikes: false, optedOutBy: "staying" })).toBe("opted_out");
    expect(changeLeaveReason({ strikes: true, optedOutBy: null })).toBe("strikes");

    const t = tables(4, 4, 4);
    const winner = t[1]![0]!;
    const kept = roundSwitchDraft({ tables: t, fast: false, leaves: none, newPairs: [], changes: [{ old: winner, pair: changed(winner) }] });
    expect(at(kept.groups, "G2P1+new")).toBe(0);
    const ended = roundSwitchDraft({ tables: t, fast: false, leaves: (x) => x.id === "G2P1", newPairs: [], changes: [] });
    expect(at(ended.groups, "G2P1")).toBe(-1);
    expect(at(ended.groups, "G2P1+new")).toBe(-1);
    expect(ended.groups.flat()).toHaveLength(11);
  });

  it("without changes the draft is unchanged", () => {
    const t = tables(4, 4, 4);
    expect(ids(roundSwitchDraft({ tables: t, fast: false, leaves: none, newPairs: [], changes: [] }).groups)).toEqual(
      ids(roundSwitchDraft({ tables: t, fast: false, leaves: none, newPairs: [] }).groups),
    );
  });
});
