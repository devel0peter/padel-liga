import { DIVISIONS, DIVISION_NAMES, divisionOf, type Division } from "@padel-liga/rules";
import { ArrowDown, ArrowRight, ArrowUp, RefreshCw, Send, Sparkles } from "lucide-react";
import { data, Form, Link, useLocation, useNavigation, useSubmit } from "react-router";

import type { Route } from "./+types/admin.round-switch";
import { Page, PageHeader, SectionLabel, StatusPill as BlockStatusPill } from "~/components/blocks";
import { PairNames } from "~/components/person-link";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "~/components/ui/alert-dialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { requirePermission } from "~/lib/auth/admin.server";
import { formatDateTime } from "~/lib/format";
import { FIRST_PHASE, formatElo, groupAverage, pairName, publishBlocker, sizeWarning, withArticle } from "~/lib/groups";
import { type GroupPair, moveDraftPair, phaseGroups, type StoredGroup } from "~/lib/groups.server";
import { getLeague } from "~/lib/leagues.server";
import {
  BLOCKER_KINDS,
  changeText,
  DISPUTES_BLOCK,
  LEAVE_REASONS,
  MOVE_REASON_LABELS,
  type MoveReason,
  moveTone,
  movement,
  NOTHING_TO_DRAFT,
  type Origin,
  originText,
  OUTDATED_DRAFT,
  PREVIEW_TITLE,
  previewText,
  RECOMPUTE_HINT,
  switchBalance,
  switchRuleLabel,
  undecidedText,
  waitingText,
} from "~/lib/round-switch";
import {
  draftOutdated,
  generateRoundSwitchDraft,
  publishRoundSwitch,
  roundSwitch,
  roundSwitchPreview,
  type RoundSwitch,
} from "~/lib/round-switch.server";
import { seasonOfLeague } from "~/lib/season-entries.server";
import { isWaiting, WAITING_NO_GROUPS } from "~/lib/seasons";
import { levelLabel } from "~/lib/signups-admin";
import { SITE_NAME } from "~/lib/site";
import { cn } from "~/lib/utils";

// Dedicated Körváltás page (#464): connects the live next-round preview
// (while the ending round runs/resolves) to the editable draft and publish
// step (after Monday 12:00), and displays a notice with link once published.

export function meta({ loaderData }: Route.MetaArgs) {
  const label = loaderData ? `Körváltás – ${loaderData.phaseNumber}. kör – ${loaderData.season.name}` : "Körváltás";
  return [{ title: `${label} – ${SITE_NAME}` }, { name: "robots", content: "noindex" }];
}

async function scope(request: Request, params: Route.LoaderArgs["params"]) {
  const league = await getLeague(params.league);
  if (!league) throw data("Nincs ilyen liga.", { status: 404 });
  const actor = await requirePermission(request, { kind: "league.manage", league: league.slug });
  const seasonId = Number(params.season);
  const season = Number.isInteger(seasonId) && seasonId > 0 ? await seasonOfLeague(seasonId, league.id) : undefined;
  if (!season) throw data("Nincs ilyen szezon.", { status: 404 });
  const phaseNumber = Number(params.round);
  if (
    !Number.isInteger(phaseNumber) ||
    phaseNumber < 2 ||
    (!isWaiting(season) && !season.phases.some((p) => p.number === phaseNumber))
  ) {
    throw data("Nincs ilyen körváltás.", { status: 404 });
  }
  return { league, actor, season, phaseNumber };
}

type MovePresentation = {
  tone: "up" | "down" | "stay" | "new";
  originText: string;
  reasonKind: MoveReason | "manual";
  reasonLabel: string | null;
};

type GroupItem = {
  number: number;
  division: Division;
  average: string | null;
  warning: string | null;
  pairs: {
    id: number;
    name: string;
    players: { id: string; name: string }[];
    elo: string;
    active: boolean;
    withdrawn: boolean;
    withdrawalReason: string | null;
    move: MovePresentation | null;
    change: string | null;
  }[];
};

function withChanges(g: StoredGroup, s: { draft: GroupPair[][]; changes: Map<number, unknown> }): StoredGroup {
  const computed = new Map(s.draft.flat().filter((p) => s.changes.has(p.pairId)).map((p) => [p.pairId, p]));
  return { ...g, pairs: g.pairs.map((p) => computed.get(p.pairId) ?? p) };
}

function buildMovePresentation(
  pairId: number,
  groupNumber: number,
  s: Pick<RoundSwitch, "origins" | "moves" | "draft">,
  checkManual: boolean,
  computedGroupByPair: ReadonlyMap<number, number>,
): MovePresentation | null {
  const origin = s.origins.get(pairId);
  if (!origin) return null;
  const computedGroup = computedGroupByPair.get(pairId);
  if (checkManual && computedGroup !== undefined && computedGroup !== groupNumber) {
    const dir = movement(origin, groupNumber);
    return {
      tone: dir,
      originText: originText(origin),
      reasonKind: "manual",
      reasonLabel: "Kézzel áthelyezve",
    };
  }
  const reason = s.moves.get(pairId);
  if (reason) {
    return {
      tone: moveTone(reason),
      originText: originText(origin),
      reasonKind: reason,
      reasonLabel: MOVE_REASON_LABELS[reason],
    };
  }
  const dir = movement(origin, groupNumber);
  return {
    tone: dir,
    originText: originText(origin),
    reasonKind: dir === "new" ? "new" : dir === "up" ? "promoted" : dir === "down" ? "relegated" : "stayed",
    reasonLabel: null,
  };
}

function groupView(
  g: { number: number; pairs: GroupPair[] },
  groupCount: number,
  s: Pick<RoundSwitch, "origins" | "moves" | "draft" | "changes">,
  checkManual: boolean,
  computedGroupByPair: ReadonlyMap<number, number>,
): GroupItem {
  const average = groupAverage(g.pairs);
  return {
    number: g.number,
    division: divisionOf(g.number, groupCount),
    average: average === null ? null : formatElo(average),
    warning: sizeWarning(g.pairs.length),
    pairs: g.pairs.map((p) => ({
      id: p.pairId,
      name: pairName(p.players),
      players: p.players.map((x) => ({ id: x.id, name: x.name })),
      elo: formatElo(p.averageElo),
      active: p.active,
      withdrawn: p.withdrawn,
      withdrawalReason: p.withdrawalReason,
      move: buildMovePresentation(p.pairId, g.number, s, checkManual, computedGroupByPair),
      change: changeText(s.changes.get(p.pairId)),
    })),
  };
}

function buildSectionData(s: RoundSwitch) {
  const disputes = s.disputes.map((d) => ({
    matchId: d.matchId,
    kind: BLOCKER_KINDS[d.kind],
    group: d.group,
    names: d.pairs.map((x) => pairName(x.players)).join(" – "),
  }));
  const incoming = s.newPairs.map((n) => ({
    id: n.pair.pairId,
    players: n.pair.players.map((x) => ({ id: x.id, name: x.name })),
    levels: n.pair.players.map((x) => (x.level ? levelLabel(x.level) : "Nincs szint")).join(" / "),
    elo: formatElo(n.rating),
    targetDivision: n.targetDivision,
    targetDivisionName: DIVISION_NAMES[n.targetDivision],
  }));
  const leaving = s.leaving.map((l) => ({
    id: l.pair.pairId,
    players: l.pair.players.map((x) => ({ id: x.id, name: x.name })),
    reason: LEAVE_REASONS[l.reason],
  }));
  const partnerChanges = [...s.changes.entries()].map(([pairId, info]) => {
    const found = s.draft.flat().find((p) => p.pairId === pairId);
    const origin = s.origins.get(pairId);
    return {
      id: pairId,
      players: found ? found.players.map((x) => ({ id: x.id, name: x.name })) : [],
      text: changeText(info)!,
      origin: origin ? originText(origin) : null,
    };
  });
  return { disputes, incoming, leaving, partnerChanges };
}

export async function loader({ request, params }: Route.LoaderArgs) {
  const { league, season, phaseNumber } = await scope(request, params);
  const endingPhase = phaseNumber - 1;
  const now = new Date();
  const baseMeta = {
    league: { name: league.name, slug: league.slug },
    season: { id: season.id, name: season.name },
    phaseNumber,
    endingPhase,
  };

  if (isWaiting(season)) {
    return { ...baseMeta, mode: "unavailable" as const, reason: WAITING_NO_GROUPS };
  }

  const stored = await phaseGroups(season.id, phaseNumber);
  const publishedAt = stored.find((g) => g.publishedAt)?.publishedAt ?? null;
  if (publishedAt) {
    return {
      ...baseMeta,
      mode: "published" as const,
      publishedAt,
      groupCount: stored.length,
      playersCount: stored.reduce((n, g) => n + 2 * g.pairs.length, 0),
    };
  }

  const s = await roundSwitch(season.id, phaseNumber, now);
  if (!s) {
    return {
      ...baseMeta,
      mode: "unavailable" as const,
      reason: `${withArticle(endingPhase).replace(/^a/, "A")} kör csoportjai még nincsenek közzétéve.`,
    };
  }

  const hasStoredDraft = stored.length > 0;
  if (!hasStoredDraft && s.state !== "ready") {
    const preview = (await roundSwitchPreview(season.id, phaseNumber, now)) ?? { ...s, undecided: 0 };
    const computedGroupByPair = new Map<number, number>();
    preview.draft.forEach((g, idx) => g.forEach((p) => computedGroupByPair.set(p.pairId, idx + 1)));
    const groupCount = preview.draft.length;
    const totalPairs = preview.draft.flat().length;
    const balance = switchBalance({
      staying: totalPairs - preview.newPairs.length,
      leaving: preview.leaving.length,
      incoming: preview.newPairs.length,
    });
    return {
      ...baseMeta,
      mode: "preview" as const,
      state: s.state,
      waitingLine: waitingText(s.state, s.endingPhase),
      ruleLabel: switchRuleLabel(preview.fast),
      balance,
      endingGroupCount: preview.tables.length,
      nextGroupCount: groupCount,
      undecided: preview.undecided,
      ...buildSectionData(preview),
      groups: preview.draft.map((pairs, i) => groupView({ number: i + 1, pairs }, groupCount, preview, false, computedGroupByPair)),
    };
  }

  const computedGroupByPair = new Map<number, number>();
  s.draft.forEach((g, idx) => g.forEach((p) => computedGroupByPair.set(p.pairId, idx + 1)));
  const displayedGroups = hasStoredDraft
    ? stored.map((g) => withChanges(g, s))
    : s.draft.map((pairs, i) => ({ number: i + 1, pairs }));
  const groupCount = displayedGroups.length;
  const totalPairs = displayedGroups.reduce((n, g) => n + g.pairs.length, 0);
  const computedTotal = s.draft.flat().length;
  const stale = hasStoredDraft && draftOutdated(stored, s);
  const sizesBlocker = hasStoredDraft ? (stale ? OUTDATED_DRAFT : publishBlocker({ sizes: stored.map((g) => g.pairs.length), stale: false })) : null;
  const blocker = sizesBlocker ?? (s.disputes.length > 0 ? DISPUTES_BLOCK : null);
  const balance = switchBalance({
    staying: computedTotal - s.newPairs.length,
    leaving: s.leaving.length,
    incoming: s.newPairs.length,
  });

  return {
    ...baseMeta,
    mode: "draft" as const,
    hasStoredDraft,
    stale,
    blocker,
    playersCount: totalPairs * 2,
    ruleLabel: switchRuleLabel(s.fast),
    balance,
    endingGroupCount: s.tables.length,
    nextGroupCount: groupCount,
    ...buildSectionData(s),
    groups: displayedGroups.map((g) => groupView(g, groupCount, s, hasStoredDraft, computedGroupByPair)),
  };
}

type ActionData = { error?: string; notice?: string };

export async function action({ request, params }: Route.ActionArgs): Promise<ActionData> {
  const { actor, season, phaseNumber } = await scope(request, params);
  if (isWaiting(season)) return { error: WAITING_NO_GROUPS };
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "generate") {
    const result = await generateRoundSwitchDraft(season.id, phaseNumber, actor.id);
    return result.ok ? { notice: "Újraszámoltuk a tervezetet a mostani eredményekből." } : { error: result.error };
  }
  if (intent === "move") {
    const pair = Number(form.get("pair") || 0);
    const group = Number(form.get("group") || 0);
    if (!Number.isInteger(pair) || pair <= 0 || !Number.isInteger(group) || group <= 0) {
      throw new Response("Hibás kérés.", { status: 400 });
    }
    const result = await moveDraftPair(season.id, pair, group, actor.id, phaseNumber);
    return result.ok ? {} : { error: result.error };
  }
  if (intent === "publish") {
    const result = await publishRoundSwitch(season.id, phaseNumber, actor.id);
    return result.ok ? { notice: "Közzétetted a csoportokat. A játékosok most kapják meg az e-mailt." } : { error: result.error };
  }
  throw new Response("Hibás kérés.", { status: 400 });
}

const DOT: Record<Division, string> = {
  bronz: "bg-division-bronz",
  rez: "bg-division-rez",
  rookie: "bg-division-rookie",
};

const MOVE_TONE_CLASSES: Record<MovePresentation["tone"], string> = {
  up: "bg-success-tint text-success border-success/30",
  down: "bg-danger-tint text-danger border-danger/30",
  stay: "bg-surface-3 text-soft-foreground border-border",
  new: "bg-info-tint text-info border-info/30",
};

function MoveBadge({ move }: { move: MovePresentation }) {
  const isShift = move.reasonKind === "shifted_for_new_pair" || move.reasonKind === "manual";
  const toneClass =
    move.reasonKind === "shifted_for_new_pair"
      ? "bg-warning-tint text-warning border-warning/30"
      : MOVE_TONE_CLASSES[move.tone];
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge variant="outline" className={cn("font-medium", toneClass)}>
        {move.tone === "up" && <ArrowUp aria-label="feljutott" />}
        {move.tone === "down" && <ArrowDown aria-label={isShift ? "lejjebb került" : "kiesett"} />}
        {move.tone === "stay" && <ArrowRight aria-label="marad" />}
        {move.originText}
      </Badge>
      {move.reasonLabel && (
        <Badge
          variant="outline"
          className={cn(
            "font-medium",
            move.reasonKind === "extra_promoted"
              ? "bg-success-tint text-success border-success/30"
              : "bg-warning-tint text-warning border-warning/30",
          )}
        >
          {move.reasonLabel}
        </Badge>
      )}
    </span>
  );
}

function MovePair({ pair, from, groups }: { pair: GroupItem["pairs"][number]; from: number; groups: GroupItem[] }) {
  const submit = useSubmit();
  const busy = useNavigation().state !== "idle";
  return (
    <Select
      value=""
      disabled={busy}
      onValueChange={(group) => submit({ intent: "move", pair: String(pair.id), group }, { method: "post", preventScrollReset: true })}
    >
      <SelectTrigger size="sm" aria-label={`Áthelyezés: ${pair.name}`} className="w-36">
        <SelectValue placeholder="Áthelyezés" />
      </SelectTrigger>
      <SelectContent>
        {groups
          .filter((g) => g.number !== from)
          .map((g) => (
            <SelectItem key={g.number} value={String(g.number)}>
              {g.number}. csoportba
            </SelectItem>
          ))}
      </SelectContent>
    </Select>
  );
}

function GroupCard({ group, groups, editable }: { group: GroupItem; groups: GroupItem[]; editable: boolean }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-display text-lg font-bold">{group.number}. csoport</CardTitle>
        <CardDescription>
          {group.pairs.length} pár{group.average !== null && <> · átlag Elo: {group.average}</>}
        </CardDescription>
        {group.warning && (
          <Badge variant="destructive" className="w-fit" role="alert">
            {group.warning}
          </Badge>
        )}
      </CardHeader>
      <CardContent>
        {group.pairs.length === 0 ? (
          <p className="text-muted-foreground">Üres csoport.</p>
        ) : (
          <ol className="grid gap-3">
            {group.pairs.map((p, i) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="w-5 text-muted-foreground tabular-nums">{i + 1}.</span>
                <div className="grid min-w-0 flex-1 basis-40 gap-1">
                  <span className="font-medium">
                    <PairNames players={p.players} />
                    {!p.active && (
                      <Badge variant="outline" className="ml-2">
                        megszűnt
                      </Badge>
                    )}
                    {p.withdrawn && (
                      <Badge variant="outline" className="ml-2">
                        visszalépett
                      </Badge>
                    )}
                  </span>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span>Elo: {p.elo}</span>
                    {p.move && <MoveBadge move={p.move} />}
                    {p.change && <span>{p.change}</span>}
                    {p.withdrawalReason && <span>({p.withdrawalReason})</span>}
                  </div>
                </div>
                {editable && groups.length > 1 && <MovePair pair={p} from={group.number} groups={groups} />}
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}

function SummaryBar({
  ruleLabel,
  balance,
  endingGroupCount,
  nextGroupCount,
  undecided,
}: {
  ruleLabel: string;
  balance: { staying: number; before: number; leaving: number; incoming: number; total: number };
  endingGroupCount: number;
  nextGroupCount: number;
  undecided?: number;
}) {
  return (
    <Card aria-label="Körváltás összesítő">
      <CardContent className="grid gap-3 pt-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="grid gap-0.5">
          <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Szabály</span>
          <span className="text-sm font-semibold">{ruleLabel}</span>
        </div>
        <div className="grid gap-0.5">
          <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Párok mérlege</span>
          <span className="text-sm font-semibold tabular-nums">
            {balance.staying} maradó ({balance.leaving > 0 ? `−${balance.leaving} kilépő` : "0 kilépő"}) + {balance.incoming} új = {balance.total} pár
          </span>
        </div>
        <div className="grid gap-0.5">
          <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Csoportok száma</span>
          <span className="text-sm font-semibold tabular-nums">
            {endingGroupCount} → {nextGroupCount} csoport
          </span>
        </div>
        {undecided !== undefined && (
          <div className="grid gap-0.5">
            <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Nyitott meccsek</span>
            <span className="text-sm font-semibold">{undecidedText(undecided)}</span>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function OverviewSections({
  disputes,
  incoming,
  leaving,
  partnerChanges,
  leagueSlug,
  backUrl,
}: {
  disputes: { matchId: number; kind: string; group: number; names: string }[];
  incoming: { id: number; players: { id: string; name: string }[]; levels: string; elo: string; targetDivision: Division; targetDivisionName: string }[];
  leaving: { id: number; players: { id: string; name: string }[]; reason: string }[];
  partnerChanges: { id: number; players: { id: string; name: string }[]; text: string; origin: string | null }[];
  leagueSlug: string;
  backUrl: string;
}) {
  if (disputes.length === 0 && incoming.length === 0 && leaving.length === 0 && partnerChanges.length === 0) return null;
  return (
    <div className="grid gap-4">
      {disputes.length > 0 && (
        <Card className="border-destructive/50">
          <CardHeader>
            <CardTitle className="font-display text-base font-bold text-destructive">
              Közzététel előtt rendezendő ({disputes.length})
            </CardTitle>
            <CardDescription>{DISPUTES_BLOCK}</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="grid gap-2 text-sm">
              {disputes.map((d) => (
                <li key={d.matchId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2.5">
                  <div>
                    <p className="font-medium">{d.names}</p>
                    <p className="text-xs text-muted-foreground">
                      {d.group}. csoport · {d.kind}
                    </p>
                  </div>
                  <Button variant="outline" size="sm" asChild>
                    <Link to={`/admin/leagues/${leagueSlug}/matches/${d.matchId}?decide=1&back=${encodeURIComponent(backUrl)}`}>
                      Döntés
                    </Link>
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {incoming.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="font-display text-base font-bold">Új párok ({incoming.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="grid gap-2 text-sm">
              {incoming.map((n) => (
                <li key={n.id} className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium">
                      <PairNames players={n.players} />
                    </span>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {n.levels} · Elo: {n.elo}
                    </span>
                  </div>
                  <Badge variant="outline" className="gap-1.5 bg-info-tint text-info border-info/30">
                    <span aria-hidden className={cn("size-2 rounded-full", DOT[n.targetDivision])} />
                    {n.targetDivisionName} divízió
                  </Badge>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {leaving.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="font-display text-base font-bold">Kimaradó párok ({leaving.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="grid gap-1.5 text-sm">
              {leaving.map((l) => (
                <li key={l.id}>
                  <PairNames players={l.players} /> — <span className="text-muted-foreground">{l.reason}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {partnerChanges.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="font-display text-base font-bold">Állandó partnercserék ({partnerChanges.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="grid gap-1.5 text-sm">
              {partnerChanges.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {c.players.length > 0 && (
                    <span className="font-medium">
                      <PairNames players={c.players} />
                    </span>
                  )}
                  <span className="text-muted-foreground">{c.text}</span>
                  {c.origin && <Badge variant="outline">{c.origin}</Badge>}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function DivisionGroups({ groups, editable }: { groups: GroupItem[]; editable: boolean }) {
  if (groups.length === 0) return null;
  return (
    <div className="grid gap-6">
      {DIVISIONS.map((div) => {
        const list = groups.filter((g) => g.division === div);
        if (list.length === 0) return null;
        const label = `${DIVISION_NAMES[div]} divízió`;
        return (
          <section key={div} aria-label={label} className="grid gap-3">
            <h2 className="m-0 flex items-center gap-2 text-base font-bold">
              <span aria-hidden className={cn("size-2.5 rounded-full", DOT[div])} />
              {label}
            </h2>
            <div className="grid gap-4 md:grid-cols-2">
              {list.map((g) => (
                <GroupCard key={g.number} group={g} groups={groups} editable={editable} />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export default function AdminRoundSwitch({ loaderData, actionData }: Route.ComponentProps) {
  const { league, season, phaseNumber, endingPhase } = loaderData;
  const location = useLocation();
  const busy = useNavigation().state !== "idle";
  const backUrl = `${location.pathname}${location.search}`;
  const baseSeason = `/admin/leagues/${league.slug}/seasons/${season.id}`;

  const aside =
    loaderData.mode === "published" ? (
      <BlockStatusPill tone="success">Közzétéve</BlockStatusPill>
    ) : loaderData.mode === "preview" ? (
      <BlockStatusPill tone="info">Előzetes</BlockStatusPill>
    ) : loaderData.mode === "draft" ? (
      <BlockStatusPill tone="warning">Tervezet</BlockStatusPill>
    ) : (
      <BlockStatusPill tone="neutral">Nem elérhető</BlockStatusPill>
    );

  return (
    <Page>
      <PageHeader
        eyebrow={`${league.name} · ${season.name}`}
        title={`Körváltás – ${phaseNumber}. kör`}
        back={{ to: `${baseSeason}/rounds/${endingPhase}?tab=groups`, label: `${endingPhase}. kör` }}
        aside={aside}
      />

      {actionData?.notice && (
        <p role="status" className="rounded-md border border-nav-active bg-nav-active-bg p-3 text-sm font-medium">
          {actionData.notice}
        </p>
      )}
      {actionData?.error && (
        <p role="alert" className="text-sm font-semibold text-destructive">
          {actionData.error}
        </p>
      )}

      {loaderData.mode === "unavailable" && (
        <Card>
          <CardContent className="grid gap-3 pt-4 text-sm">
            <p className="m-0 text-muted-foreground">{loaderData.reason}</p>
            <div>
              <Button variant="outline" size="sm" asChild>
                <Link to={`${baseSeason}/rounds/${FIRST_PHASE}?tab=groups`}>1. kör csoportjai</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {loaderData.mode === "published" && (
        <Card>
          <CardHeader>
            <CardTitle className="font-display text-lg font-bold">
              {withArticle(phaseNumber).replace(/^a/, "A")} kör már közzé van téve
            </CardTitle>
            <CardDescription>
              Közzétéve: {formatDateTime(loaderData.publishedAt)} · {loaderData.groupCount} csoport · {loaderData.playersCount} játékos. A csoportok már nem módosíthatók.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" size="sm" asChild>
              <Link to={`${baseSeason}/rounds/${phaseNumber}?tab=groups`}>{phaseNumber}. kör csoportjai</Link>
            </Button>
          </CardContent>
        </Card>
      )}

      {loaderData.mode === "preview" && (
        <>
          <SummaryBar
            ruleLabel={loaderData.ruleLabel}
            balance={loaderData.balance}
            endingGroupCount={loaderData.endingGroupCount}
            nextGroupCount={loaderData.nextGroupCount}
            undecided={loaderData.undecided}
          />

          <p className="text-sm text-muted-foreground">{loaderData.waitingLine}</p>

          <OverviewSections
            disputes={loaderData.disputes}
            incoming={loaderData.incoming}
            leaving={loaderData.leaving}
            partnerChanges={loaderData.partnerChanges}
            leagueSlug={league.slug}
            backUrl={backUrl}
          />

          <section className="grid gap-3 pt-2" aria-label={PREVIEW_TITLE}>
            <SectionLabel>{PREVIEW_TITLE}</SectionLabel>
            <p className="text-sm text-muted-foreground">
              {previewText(phaseNumber, endingPhase)}
            </p>
            <DivisionGroups groups={loaderData.groups} editable={false} />
          </section>
        </>
      )}

      {loaderData.mode === "draft" && (
        <>
          <SummaryBar
            ruleLabel={loaderData.ruleLabel}
            balance={loaderData.balance}
            endingGroupCount={loaderData.endingGroupCount}
            nextGroupCount={loaderData.nextGroupCount}
          />

          {loaderData.stale && (
            <p role="alert" className="rounded-md border border-destructive/50 bg-destructive/5 p-3 text-sm font-medium text-destructive">
              {OUTDATED_DRAFT} {RECOMPUTE_HINT}
            </p>
          )}

          <div className="grid gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {loaderData.groups.length === 0 ? (
                <p className="text-sm text-muted-foreground">{NOTHING_TO_DRAFT}</p>
              ) : (
                <Form method="post">
                  <input type="hidden" name="intent" value="generate" />
                  <Button type="submit" variant={loaderData.hasStoredDraft ? "outline" : "default"} disabled={busy}>
                    {loaderData.hasStoredDraft ? <RefreshCw className="size-4" /> : <Sparkles className="size-4" />}
                    {loaderData.hasStoredDraft ? "Tervezet újraszámolása" : "Tervezet elkészítése"}
                  </Button>
                </Form>
              )}

              {loaderData.hasStoredDraft && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button disabled={busy || Boolean(loaderData.blocker)}>
                      <Send className="size-4" />
                      Közzététel
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Közzéteszed a csoportokat?</AlertDialogTitle>
                      <AlertDialogDescription>
                        Létrejönnek {withArticle(phaseNumber)} kör meccsei, és mind a {loaderData.playersCount} játékos most értesítést kap e-mailben. Utána a csoportok már nem módosíthatók.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Mégse</AlertDialogCancel>
                      <Form method="post">
                        <input type="hidden" name="intent" value="publish" />
                        <AlertDialogAction type="submit" disabled={busy}>
                          Közzététel
                        </AlertDialogAction>
                      </Form>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}

              {loaderData.blocker && <p className="text-sm text-destructive">{loaderData.blocker}</p>}
            </div>
          </div>

          <OverviewSections
            disputes={loaderData.disputes}
            incoming={loaderData.incoming}
            leaving={loaderData.leaving}
            partnerChanges={loaderData.partnerChanges}
            leagueSlug={league.slug}
            backUrl={backUrl}
          />

          <DivisionGroups groups={loaderData.groups} editable={loaderData.hasStoredDraft} />
        </>
      )}
    </Page>
  );
}
