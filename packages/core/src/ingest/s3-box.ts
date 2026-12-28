/**
 * The S3 files of a game (see `processS3Match`) in the shape of a parsed hokej.cz match page, for
 * a game that is on: hokej.cz's own page polls the same commentary file every two seconds, and it
 * carries every goal (scorer, assists, players on ice) and penalty as data, not only as text.
 */
import type { HokejczMatch, HokejczPlayerRef, HokejczTeam } from "../sources/hokejcz.ts";
import { bestPlayersFromCommentary } from "./best-players.ts";
import { processS3Match, type KnownPlayer } from "./s3-match.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

export interface S3BoxInput {
  hokejczId: number;
  home: HokejczTeam;
  away: HokejczTeam;
  homeScore: number | null;
  awayScore: number | null;
  periods: [number, number][];
  decidedIn: "REG" | "OT" | "SO" | null;
  final: boolean;
  statusLabel: string | null;
  competition: string | null;
  playerStats: unknown;
  summary: unknown;
  roster: unknown;
  shots: unknown;
  online: unknown;
  known?: KnownPlayer[];
}

/** The skaters of the line-up in the shape of the player statistics, until those are published. */
function statsFromRoster(roster: unknown): Json {
  const teams = obj(obj(roster).rosters);
  const skaters = (key: string) =>
    Object.entries(obj(teams[key]))
      .filter(([slot, v]) => !slot.startsWith("1") && String(obj(v).position ?? "").toUpperCase() !== "GK")
      .map(([, v]) => {
        const p = obj(v);
        return { id: p.id, name: p.name, surname: p.surname, jersey: p.jersey, position: p.position };
      });
  return { home: skaters("home"), guest: skaters("guest") };
}

/** Latest game second either feed knows about. */
function playedSoFar(online: unknown, shots: unknown): number {
  const raw = obj(obj(online).comments).comment;
  let last = 0;
  for (const c of Array.isArray(raw) ? raw : raw ? [raw] : []) {
    const m = /^(\d+):(\d{2})$/.exec(String(obj(c).time ?? ""));
    if (m) last = Math.max(last, Number(m[1]) * 60 + Number(m[2]));
  }
  const list = obj(obj(shots).match).shots;
  for (const s of Array.isArray(list) ? list : []) last = Math.max(last, Number(obj(s).time) || 0);
  return Math.min(last, 3900);
}

const numericId = (id: unknown) => {
  const m = /^hcz-(\d+)$/.exec(String(id ?? ""));
  return m ? Number(m[1]) : null;
};

/**
 * Goals the score already counts but the commentary has no time for: its entry first says only
 * who scored ("Olomouc právě vstřelila branku"), scorer and time follow a minute or more later.
 * The shot feed has both within seconds; a goal missing there too is listed at the latest known
 * time, so that the list never lags behind the score.
 */
function missingGoals(events: Json[], input: S3BoxInput, latest: number): Json[] {
  const elapsedOf = (e: Json) => (Number(e.period) - 1) * 1200 + Number(e.period_seconds);
  const score = { home: input.homeScore ?? 0, away: input.awayScore ?? 0 };
  // The goal a shootout adds to the score is nobody's.
  if (input.decidedIn === "SO") score[score.home > score.away ? "home" : "away"]--;
  const out: Json[] = [];
  for (const side of ["home", "away"] as const) {
    const listed = events.filter((e) => e.type === "goal" && e.team_id === side);
    const missing = score[side] - listed.length;
    if (missing <= 0) continue;
    const shots = events
      .filter((e) => e.type === "shot" && e.team_id === side && obj(e.payload).result === "goal" && Number(obj(e.payload).elapsed) < 3900)
      .map((e) => ({ at: Number(obj(e.payload).elapsed), ids: e.player_ids as string[] }))
      .sort((a, b) => a.at - b.at);
    for (const g of listed) {
      const near = shots.map((s, i) => ({ i, d: Math.abs(s.at - elapsedOf(g)) })).sort((a, b) => a.d - b.d)[0];
      if (near && near.d <= 60) shots.splice(near.i, 1);
    }
    const found = shots.slice(-missing);
    while (found.length < missing) found.push({ at: latest, ids: [] });
    for (const g of found) {
      const period = Math.min(Math.floor(Math.max(g.at - 1, 0) / 1200) + 1, 4);
      const time = `${String(Math.floor(g.at / 60)).padStart(2, "0")}:${String(g.at % 60).padStart(2, "0")}`;
      out.push({
        type: "goal",
        period,
        period_seconds: g.at - (period - 1) * 1200,
        team_id: side,
        player_ids: g.ids,
        situation: "",
        payload: { time, periodLabel: period <= 3 ? `${period}. třetina` : "prodloužení" },
      });
    }
  }
  return out;
}

/** Null when the files name nobody yet (no line-up, no statistics). */
export function boxFromS3(input: S3BoxInput): HokejczMatch | null {
  const has = (v: unknown, k: string) => Array.isArray(obj(v)[k]) && (obj(v)[k] as unknown[]).length > 0;
  const statsReady = has(input.playerStats, "home") && has(input.playerStats, "guest");
  const homeTeamId = "home";
  const awayTeamId = "away";
  const known = input.known?.flatMap((k) => {
    const club = numericId(k.teamId);
    if (club === null) return [];
    if (club === input.home.clubId) return [{ ...k, teamId: homeTeamId }];
    if (club === input.away.clubId) return [{ ...k, teamId: awayTeamId }];
    return [];
  });
  // Up to and including the last second seen.
  const played = playedSoFar(input.online, input.shots) + 1;
  const r = processS3Match({
    gameId: `hcz-${input.hokejczId}`,
    homeTeamId,
    awayTeamId,
    decidedIn: input.decidedIn,
    playerStats: statsReady ? input.playerStats : statsFromRoster(input.roster),
    summary: input.summary,
    roster: input.roster,
    shots: input.shots ?? undefined,
    online: input.online ?? undefined,
    known,
    playedSeconds: input.final ? undefined : played,
  });
  if (!r.rows.box_skater.length && !r.rows.box_goalie.length) return null;
  r.rows.game_event.push(...missingGoals(r.rows.game_event, input, played - 1));

  const names = new Map(r.rows.player.map((p) => [String(p.id), String(p.name ?? "")]));
  const ref = (id: unknown): HokejczPlayerRef => ({ name: names.get(String(id ?? "")) ?? "", id: numericId(id) });
  const abbrev = (teamId: unknown) => (teamId === homeTeamId ? input.home.abbrev : input.away.abbrev);
  const ids = (v: unknown) => (Array.isArray(v) ? v : []).map(ref);
  const goals = r.rows.game_event.filter((e) => e.type === "goal");
  const penalties = r.rows.game_event.filter((e) => e.type === "penalty");
  const of = (rows: Json[], teamId: string) => rows.filter((b) => b.team_id === teamId).sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  const nn = (v: unknown) => (typeof v === "number" ? v : null);

  const skaters = (teamId: string): HokejczMatch["skaters"]["home"] =>
    of(r.rows.box_skater, teamId).map((s) => ({
      number: nn(s.number),
      position: String(s.position ?? ""),
      player: ref(s.player_id),
      toiSeconds: nn(s.toi_s),
      ppToiSeconds: nn(s.pp_toi_s),
      shToiSeconds: nn(s.sh_toi_s),
      goals: n(s.g),
      assists: n(s.a),
      points: n(s.pts),
      pim: n(s.pim),
      plusMinus: n(s.pm),
      hits: n(s.hits),
      shots: n(s.sog),
      blocks: n(s.blk),
      faceoffsWon: nn(s.fo_w),
      faceoffsTaken: nn(s.fo_taken),
      radegastIndex: nn(s.ri),
    }));
  /**
   * The line-up file brings goalies' saves late, for some games only after a period or two. The
   * starter is listed first, and while nobody else has faced a shot, the shot feed has his numbers.
   */
  const starterLive = (teamId: string) => {
    const mine = r.rows.box_goalie.filter((g) => g.team_id === teamId);
    const starter = mine[0];
    if (input.final || !starter || played <= 1 || mine.slice(1).some((g) => n(g.saves) + n(g.ga) > 0)) return null;
    const against = r.rows.game_event.filter((e) => e.team_id !== teamId);
    const saves = Math.max(n(starter.saves), against.filter((e) => e.type === "shot" && obj(e.payload).result === "saved").length);
    const ga = Math.max(n(starter.ga), against.filter((e) => e.type === "goal" && e.situation !== "EN").length);
    return { id: starter.player_id, toiSeconds: played, saves, goalsAgainst: ga, savePct: saves + ga ? Math.round((saves / (saves + ga)) * 10000) / 100 : null };
  };
  const goalies = (teamId: string): HokejczMatch["goalies"]["home"] => {
    const live = starterLive(teamId);
    return of(r.rows.box_goalie, teamId).map((g) => ({
      number: nn(g.number),
      player: ref(g.player_id),
      toiSeconds: nn(g.toi_s),
      saves: n(g.saves),
      goalsAgainst: n(g.ga),
      savePct: nn(g.sv_pct),
      assists: n(obj(g.extra).assists),
      pim: n(obj(g.extra).pim),
      ...(live && live.id === g.player_id
        ? { toiSeconds: live.toiSeconds, saves: live.saves, goalsAgainst: live.goalsAgainst, savePct: live.savePct }
        : {}),
    }));
  };

  const refsOf = (teamId: string) => [...of(r.rows.box_skater, teamId), ...of(r.rows.box_goalie, teamId)].map((b) => ref(b.player_id));

  return {
    id: input.hokejczId,
    competition: input.competition,
    startLocal: null,
    round: null,
    home: input.home,
    away: input.away,
    homeScore: input.homeScore,
    awayScore: input.awayScore,
    statusLabel: input.statusLabel,
    periods: input.periods,
    decidedIn: input.decidedIn,
    series: null,
    attendance: null,
    venue: null,
    capacity: null,
    referees: r.game.referees ?? [],
    linesmen: [],
    // Without the summary every number would read zero.
    teamStats: input.summary ? r.game.team_stats : {},
    shotsByPeriod: [],
    goals: goals.map((e) => {
      const p = obj(e.payload);
      const [scorer, ...assists] = (e.player_ids as string[]) ?? [];
      return {
        period: String(p.periodLabel ?? ""),
        time: String(p.time ?? ""),
        team: abbrev(e.team_id),
        scorer: scorer ? ref(scorer) : { name: "Střelec se upřesňuje", id: null },
        scorerSeasonGoals: null,
        assists: assists.map(ref),
        situation: String(e.situation ?? ""),
        onIcePlus: ids(p.onIcePlus),
        onIceMinus: ids(p.onIceMinus),
      };
    }),
    penalties: penalties.map((e) => {
      const p = obj(e.payload);
      return {
        period: String(p.periodLabel ?? ""),
        time: String(p.time ?? ""),
        team: abbrev(e.team_id),
        player: ref((e.player_ids as string[])?.[0]),
        minutes: nn(p.minutes),
        reason: String(p.reason ?? ""),
      };
    }),
    skaters: statsReady ? { home: skaters(homeTeamId), away: skaters(awayTeamId) } : { home: [], away: [] },
    goalies: { home: goalies(homeTeamId), away: goalies(awayTeamId) },
    bestPlayers: bestPlayersFromCommentary(input.online, refsOf(homeTeamId), refsOf(awayTeamId)),
  };
}
