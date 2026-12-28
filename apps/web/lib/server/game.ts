import { elhTeamCards, nhlTeamCards } from "./team-card";
import {
  esportsUrls,
  nhlUrls,
  parseHokejczMatch,
  hokejczPaths,
  parseLiveOdds,
  parseNhlGoals,
  parseNhlLanding,
  parseNhlRoster,
  parseNhlShots,
  parseTicketAnalysis,
  hokejczShotsToEvents,
  hokejczShotsUrl,
  nhlShotsWithXg,
  onlajnyMatchUrls,
  parseHokejczShots,
  parseOnlajnyPlayerStats,
  parseOnlajnyRoster,
  parseOnlajnySummary,
  bestPlayersFromCommentary,
  boxFromS3,
  type HokejczTeam,
  type KnownPlayer,
  type TeamRef,
  penaltyWindows,
  seasonOf,
  shotsWithXg,
  clockAnchor,
  hokejczOnlineUrl,
  parseHokejczOnline,
  type HokejczMatch,
  pragueToUtcIso,
  type BetDistribution,
  type Game,
  type Odds1x2,
  DEFAULT_ELO,
  nhlGamecenterUrls,
  parseNhlBoxscore,
  parseNhlLandingExtras,
  parseNhlRightRail,
  parseScoreboardAlt,
  poisson1x2,
  type NhlRightRail,
  nhlPeriodStats,
} from "@hokejhub/core";
import type { GameDetailResponse } from "../types";
import { dbAvailable } from "./db";
import { matchFromDb } from "./game-db";
import { knownPlayers } from "./known-players";
import { predictMatch } from "./model";
import { fetchJson, type SourceState } from "./fetcher";
import { getHeadToHead, getPhotos, getPlayerNotes, getTeamStreaks, sql } from "./queries";
import { getElhPreview } from "./preview";
import { unstable_cache } from "next/cache";

/*
 * Pre-game material only changes when another game is played, but it costs a dozen season-wide
 * queries (standings, league goalies, team stats, career totals of both rosters). Cached for ten
 * minutes in the shared data cache, so the first visitor pays and everyone else reads it.
 */
const cachedPreview = unstable_cache(getElhPreview, ["elh-preview-v1"], { revalidate: 600 });
const cachedNotes = unstable_cache(getPlayerNotes, ["player-notes-v3"], { revalidate: 600 });

/**
 * Warms the pre-game caches for a day's extraliga games, one game at a time, after a scoreboard
 * response went out — so opening a game hits a ready preview instead of a dozen cold queries.
 * A cache hit costs a few milliseconds, so calling this on every scoreboard view is cheap.
 */
export async function warmGamePreviews(games: Game[]) {
  if (!dbAvailable()) return;
  for (const g of games) {
    if (g.leagueKey !== "cz-elh" || g.status !== "scheduled" || !g.home.hokejczClubId || !g.away.hokejczClubId) continue;
    const home = `hcz-${g.home.hokejczClubId}`;
    const away = `hcz-${g.away.hokejczClubId}`;
    await Promise.all([cachedPreview(home, away, g.startAt), cachedNotes([home, away], g.startAt, null, true)]).catch(() => null);
  }
}
import { getScoreboard, nhlListDate, revalidateFor } from "./scoreboard";

/**
 * hokej.cz blocks some datacenter IPs; in local development point this at the deployed proxy
 * (`https://hokejhub.vercel.app/api/src/hokejcz/`).
 */
const HOKEJCZ_ORIGIN = process.env.HOKEJCZ_ORIGIN ?? "https://www.hokej.cz/";

async function hokejczBox(game: Game, date: string, sources: Record<string, SourceState>) {
  const id = game.external.hokejczId;
  if (!id || game.status === "scheduled" || game.status === "postponed" || game.status === "cancelled") return null;
  const live = game.status === "live" || game.status === "intermission";
  const res = await fetchJson(
    new URL(hokejczPaths.match(id), HOKEJCZ_ORIGIN).toString(),
    (html) => parseHokejczMatch(html as string, id),
    { revalidate: live ? 30 : 3600, text: true },
  );
  sources.hokejcz = res.state;
  // A page read earlier in the game (`stale`) would hide everything that happened since.
  if (res.data?.home.name && (res.state === "ok" || !live)) return res.data;
  // hokej.cz refuses this server: a finished game's box score is in the database (the crawler
  // stores it from the match page or from the S3 files); one that is on, or just ended, comes
  // from the S3 files directly.
  const stored = game.status === "final" ? await matchFromDb(id).catch((e) => (console.error("[db] box", e), null)) : null;
  const box = stored?.box ?? (await s3Box(game, id, date).catch((e) => (console.error("[s3] box", e), null)));
  if (!box) return res.data;
  delete sources.hokejcz;
  return box;
}

/** Players two clubs fielded in the last year: gives the S3 files' players their hokej.cz ids. */
const cachedKnown = unstable_cache(
  async (home: string, away: string): Promise<KnownPlayer[]> =>
    (await knownPlayers(home, away)).map((k) => ({ id: k.id, teamId: k.team_id, number: k.number, name: k.name })),
  ["known-players-v1"],
  { revalidate: 3600 },
);

/** Seconds a file of the game may be reused; the same for every reader of the file. */
const detailTtl = (game: Game) => (game.status === "live" || game.status === "intermission" ? 20 : game.status === "final" ? 3600 : 300);
const onlineTtl = (game: Game) =>
  game.status === "live" || game.status === "intermission" ? 10 : justEnded(game) ? Math.min(60, detailTtl(game)) : detailTtl(game);

/** The commentator still writes a few minutes after the siren: result, best players, quotes. */
export const justEnded = (game: Game) => game.status === "final" && Date.now() - Date.parse(game.startAt) < 5 * 3_600_000;

/** Best players of a finished game the box score came without: from its commentary. */
async function withBestPlayers(game: Game, box: HokejczMatch | null): Promise<HokejczMatch | null> {
  const id = game.external.hokejczId;
  if (!box || box.bestPlayers || !id || game.status !== "final" || Date.now() - Date.parse(game.startAt) > 7 * 86_400_000) return box;
  const res = await fetchJson<unknown>(hokejczOnlineUrl(seasonOf(game.startAt), id), (j) => j, { revalidate: onlineTtl(game), notFoundIsEmpty: true, raw: true });
  const refs = (side: "home" | "away") => [...box.skaters[side], ...box.goalies[side]].map((p) => p.player);
  return { ...box, bestPlayers: bestPlayersFromCommentary(res.data, refs("home"), refs("away")) };
}

/** Goals, penalties, players and goalies of a running game from the files hokej.cz itself polls. */
async function s3Box(game: Game, hczId: number, date: string): Promise<HokejczMatch | null> {
  const onl = game.external.onlajnyId;
  if (!onl) return null;
  const season = seasonOf(game.startAt);
  const raw = (url: string, revalidate: number) =>
    fetchJson<unknown>(url, (j) => j, { revalidate, notFoundIsEmpty: true, raw: true }).then((r) => r.data);
  const ttl = detailTtl(game);
  const [playerStats, summary, roster, shots, online, clubs] = await Promise.all([
    raw(onlajnyMatchUrls.playerStats(season, onl), ttl),
    raw(onlajnyMatchUrls.summary(season, onl), ttl),
    raw(onlajnyMatchUrls.roster(season, onl), ttl),
    raw(hokejczShotsUrl(hczId), ttl),
    raw(hokejczOnlineUrl(season, hczId), onlineTtl(game)),
    clubIdsFor(game, date).catch(() => null),
  ]);
  const known = clubs && dbAvailable() ? await cachedKnown(`hcz-${clubs.home}`, `hcz-${clubs.away}`).catch(() => []) : [];
  const team = (t: TeamRef, clubId: number | null): HokejczTeam => ({
    name: t.name,
    shortName: t.shortName,
    abbrev: t.abbrev,
    clubId,
    logoUrl: t.logoUrl,
  });
  return boxFromS3({
    hokejczId: hczId,
    home: team(game.home, clubs?.home ?? null),
    away: team(game.away, clubs?.away ?? null),
    homeScore: game.homeScore,
    awayScore: game.awayScore,
    periods: game.periods,
    decidedIn: game.decidedIn,
    final: game.status === "final",
    statusLabel: game.statusLabel,
    competition: game.leagueName,
    playerStats,
    summary,
    roster,
    shots,
    online,
    known,
  });
}

/** Line-ups, per-period team/player stats (onlajny S3) and the shot feed (hokej.cz S3). */
async function czDetails(game: Game, box: HokejczMatch | null, sources: Record<string, SourceState>) {
  const live = game.status === "live" || game.status === "intermission";
  const revalidate = detailTtl(game);
  const onl = game.external.onlajnyId;
  const season = seasonOf(game.startAt);
  const hcz = game.external.hokejczId;
  const [roster, summary, players, shotFeed, online] = await Promise.all([
    onl ? fetchJson(onlajnyMatchUrls.roster(season, onl), parseOnlajnyRoster, { revalidate, notFoundIsEmpty: true }) : null,
    onl && game.status !== "scheduled"
      ? fetchJson(onlajnyMatchUrls.summary(season, onl), parseOnlajnySummary, { revalidate, notFoundIsEmpty: true })
      : null,
    onl && game.status !== "scheduled"
      ? fetchJson(onlajnyMatchUrls.playerStats(season, onl), parseOnlajnyPlayerStats, { revalidate, notFoundIsEmpty: true })
      : null,
    hcz && game.status !== "scheduled"
      ? fetchJson(hokejczShotsUrl(hcz), parseHokejczShots, { revalidate, notFoundIsEmpty: true })
      : null,
    hcz
      ? fetchJson(hokejczOnlineUrl(season, hcz), parseHokejczOnline, { revalidate: onlineTtl(game), notFoundIsEmpty: true })
      : null,
  ]);
  if (roster) sources.lineups = roster.state;
  if (shotFeed) sources.shots = shotFeed.state;
  let shots = null;
  if (shotFeed?.data) {
    const pens = box ? penaltyWindows(box.penalties, box.home.abbrev) : [];
    shots = hokejczShotsToEvents(shotsWithXg(shotFeed.data, pens), game.home.id, game.away.id);
  }
  return {
    lineups: roster?.data?.available ? roster.data : null,
    periodStats: summary?.data ?? null,
    playerStats: players?.data ?? null,
    shots,
    faceoffZones: shotFeed?.data?.faceoffZones ?? null,
    commentary: online?.data?.length ? online.data : null,
    clock: live && online?.data ? clockAnchor(online.data) : null,
  };
}

/** North American (Eastern) calendar date of a start time — the NHL API's date key. */
export function nhlDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(iso));
}

async function extras(game: Game, sources: Record<string, SourceState>) {
  const live = game.status === "live" || game.status === "intermission";
  const onlajnyId = game.external.onlajnyId;
  let liveOdds: Odds1x2 | null = null;
  let bets: BetDistribution | null = null;
  if (onlajnyId) {
    const year = new Date(game.startAt).getUTCFullYear();
    const [odds, ta] = await Promise.all([
      live ? fetchJson(esportsUrls.liveOdds(), parseLiveOdds, { revalidate: 20 }) : null,
      fetchJson(esportsUrls.ticketAnalysis(year, onlajnyId), parseTicketAnalysis, {
        revalidate: live ? 60 : 300,
        notFoundIsEmpty: true,
      }),
    ]);
    if (odds) {
      sources.odds = odds.state;
      liveOdds = odds.data?.get(onlajnyId) ?? null;
    }
    sources.bets = ta.state;
    bets = ta.data;
  }
  return { liveOdds, bets };
}

/** Per-request step timings, surfaced as a Server-Timing header by the game API. */
export type Timings = Record<string, number>;
async function timed<T>(t: Timings | undefined, label: string, p: Promise<T>): Promise<T> {
  if (!t) return p;
  const start = performance.now();
  try {
    return await p;
  } finally {
    t[label] = Math.round(performance.now() - start);
  }
}

export async function getGameDetail(id: string, date?: string, t?: Timings): Promise<GameDetailResponse | null> {
  const sources: Record<string, SourceState> = {};

  if (id.startsWith("nhl-")) {
    const nhlId = Number(id.slice(4));
    const [landing, pbp, boxscore, rail] = await Promise.all([
      fetchJson(nhlUrls.landing(nhlId), (j) => ({ game: parseNhlLanding(j), goals: parseNhlGoals(j), extras: parseNhlLandingExtras(j) }), {
        revalidate: 15,
      }),
      fetchJson(
        nhlUrls.playByPlay(nhlId),
        (j) => ({ shots: parseNhlShots(j), players: Object.fromEntries(parseNhlRoster(j)), periods: nhlPeriodStats(j) }),
        { revalidate: 15 },
      ),
      fetchJson(nhlUrls.boxscore(nhlId), parseNhlBoxscore, { revalidate: 15, notFoundIsEmpty: true }),
      fetchJson(nhlGamecenterUrls.rightRail(nhlId), parseNhlRightRail, { revalidate: 60, notFoundIsEmpty: true }),
    ]);
    sources.nhl = landing.state;
    if (!landing.data) return null;
    let game = landing.data.game;
    // Pull Tipsport odds / onlajny id from the combined scoreboard of that day.
    const board = await getScoreboard(nhlListDate(game.startAt));
    const fromBoard = board.games.find((g) => g.id === id);
    if (fromBoard) game = { ...game, preOdds: fromBoard.preOdds, external: fromBoard.external };
    const [{ liveOdds, bets }, teamCards] = await Promise.all([
      extras(game, sources),
      nhlTeamCards(nhlDate(game.startAt), game.home.abbrev, game.away.abbrev).catch(() => null),
    ]);
    return {
      teamCards,
      game,
      liveOdds,
      bets,
      box: null,
      teamIds: null,
      h2h: null,
      photos: null,
      insights: null,
      prediction: nhlPrediction(rail.data),
      preview: null,
      nhl: {
        box: boxscore.data && (boxscore.data.skaters.home.length || boxscore.data.goalies.home.length) ? boxscore.data : null,
        rail: rail.data,
        extras: landing.data.extras,
        periods: pbp.data?.periods.periods.length ? pbp.data.periods : null,
      },
      shots: pbp.data ? nhlShotsWithXg(pbp.data.shots, game.home.id) : null,
      lineups: null,
      periodStats: null,
      playerStats: null,
      faceoffZones: null,
      commentary: null,
      clock: null,
      goals: landing.data.goals,
      players: pbp.data?.players ?? null,
      sources,
      fetchedAt: new Date().toISOString(),
    };
  }

  if (id.startsWith("cz-") && date) {
    const board = await timed(t, "board", getScoreboard(date));
    sources.esports = board.sources.esports ?? "error";
    const game = board.games.find((g) => g.id === id);
    if (!game) return null;
    const [{ liveOdds, bets }, box] = await Promise.all([timed(t, "extras", extras(game, sources)), timed(t, "hcz", hokejczBox(game, date, sources).then((b) => withBestPlayers(game, b)))]);
    const clubs = box?.home.clubId ? null : await clubIdsFor(game, date).catch(() => null);
    const [details, links] = await Promise.all([timed(t, "details", czDetails(game, box, sources)), timed(t, "db", dbLinks(box, game, clubs, t))]);
    const teamCards = links.teamIds ? await timed(t, "table", elhTeamCards(links.teamIds.home, links.teamIds.away, game.startAt)).catch(() => null) : null;
    return {
      teamCards,
      game,
      liveOdds,
      bets,
      box,
      ...details,
      ...links,
      goals: null,
      players: null,
      sources,
      fetchedAt: new Date().toISOString(),
    };
  }

  // Historical / archived Czech game from our database (hokej.cz match id).
  if (id.startsWith("hcz-")) {
    const hczId = Number(id.slice(4));
    let game: { game: Game; box: HokejczMatch | null } | null = await gameFromHokejcz(hczId, sources);
    if (!game) {
      // The match page did not get through: the game as the database holds it.
      game = await matchFromDb(hczId).catch((e) => (console.error("[db] game", e), null));
      if (!game) return null;
      if (game.box) delete sources.hokejcz;
    }
    const box = await withBestPlayers(game.game, game.box);
    const details = await czDetails(game.game, box, sources);
    const links = await dbLinks(box, game.game);
    const teamCards = links.teamIds ? await elhTeamCards(links.teamIds.home, links.teamIds.away, game.game.startAt).catch(() => null) : null;
    return {
      teamCards,
      game: game.game,
      liveOdds: null,
      bets: null,
      box,
      ...details,
      ...links,
      goals: null,
      players: null,
      sources,
      fetchedAt: new Date().toISOString(),
    };
  }

  return null;
}

/** Builds a Game from the hokej.cz match page (used for archive games without a live feed). */
async function gameFromHokejcz(hczId: number, sources: Record<string, SourceState>) {
  const res = await fetchJson(new URL(hokejczPaths.match(hczId), HOKEJCZ_ORIGIN).toString(), (html) => parseHokejczMatch(html as string, hczId), {
    revalidate: 3600,
    text: true,
  });
  sources.hokejcz = res.state;
  const box = res.data;
  if (!box || !box.home.name) return null;
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/.exec(box.startLocal ?? "");
  const startAt = m
    ? pragueToUtcIso(`${m[3]}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`, m[4] ? `${m[4].padStart(2, "0")}:${m[5]}` : "00:00")
    : new Date(0).toISOString();
  const final = /konec/i.test(box.statusLabel ?? "");
  const team = (t: HokejczMatch["home"]) => ({
    id: t.clubId ? `hcz-${t.clubId}` : `hcz-n-${t.abbrev}`,
    name: t.name,
    shortName: t.shortName || t.name,
    abbrev: t.abbrev,
    logoUrl: t.logoUrl,
  });
  const game: Game = {
    id: `hcz-${hczId}`,
    source: "esports",
    leagueKey: "cz-elh",
    leagueName: box.competition ?? "Tipsport extraliga",
    startAt,
    status: final ? "final" : box.homeScore !== null ? "live" : "scheduled",
    statusLabel: box.statusLabel ?? "",
    period: null,
    clock: null,
    home: team(box.home),
    away: team(box.away),
    homeScore: box.homeScore,
    awayScore: box.awayScore,
    periods: box.periods,
    decidedIn: box.decidedIn,
    series: box.series,
    preOdds: null,
    external: { hokejczId: hczId },
  };
  return { game, box };
}

/** Database links for a Czech game: team ids (for /tym links) and head-to-head history. */
async function dbLinks(box: HokejczMatch | null, game?: Game, clubs?: { home: number; away: number } | null, t?: Timings) {
  const none = { teamIds: null, h2h: null, photos: null, insights: null, prediction: null, preview: null };
  if ((!box && !clubs) || !dbAvailable()) return none;
  const ids = box
    ? [...box.skaters.home, ...box.skaters.away, ...box.goalies.home, ...box.goalies.away]
        .map((p) => p.player.id)
        .filter((x): x is number => Boolean(x))
        .map((x) => `hcz-${x}`)
    : [];
  const photos = ids.length ? await getPhotos(ids).catch(() => null) : null;
  const homeClub = box?.home.clubId ?? clubs?.home;
  const awayClub = box?.away.clubId ?? clubs?.away;
  if (!homeClub || !awayClub) return { ...none, photos };
  const home = `hcz-${homeClub}`;
  const away = `hcz-${awayClub}`;
  try {
    const [exists] = await sql<{ n: number }>("select count(*)::int as n from team where id in ($1, $2)", [home, away]);
    if (!exists || exists.n < 2) return { ...none, photos };
    const before = game?.startAt ?? new Date().toISOString();
    const dbGameId = game?.external.hokejczId ? `hcz-${game.external.hokejczId}` : null;
    const [h2h, homeStreak, awayStreak, players] = await Promise.all([
      timed(t, "h2h", getHeadToHead(home, away, 30)),
      timed(t, "streakH", getTeamStreaks(home, before)),
      timed(t, "streakA", getTeamStreaks(away, before)),
      timed(t, "notes", cachedNotes([home, away], before, game?.status === "final" ? dbGameId : null, game?.status === "scheduled")),
    ]);
    const [extra, prediction, preview] = await Promise.all([
      timed(t, "photos", getPhotos(players.notes.map((n) => n.player_id))).catch(() => ({})),
      timed(t, "elo", predictMatch("cz-elh", home, away, game?.status === "scheduled" ? undefined : (dbGameId ?? undefined))).catch(() => null),
      game && game.status !== "final"
        ? timed(t, "preview", cachedPreview(home, away, game.startAt)).catch((e) => (console.error("[db] preview", e), null))
        : null,
    ]);
    return {
      preview,
      teamIds: { home, away },
      h2h,
      photos: { ...extra, ...(photos ?? {}) },
      insights: { home: homeStreak, away: awayStreak, notes: players.notes, reached: players.reached },
      prediction,
    };
  } catch (e) {
    console.error("[db] links", e);
    return { ...none, photos };
  }
}

/** hokej.cz club ids for a Czech-feed game: the main feed lacks them, the ELH variant has them. */
async function clubIdsFor(game: Game, date: string) {
  if (game.home.hokejczClubId && game.away.hokejczClubId) return { home: game.home.hokejczClubId, away: game.away.hokejczClubId };
  if (game.leagueKey !== "cz-elh") return null;
  const alt = await fetchJson(esportsUrls.scoreboardAlt(date), parseScoreboardAlt, { revalidate: 3600, notFoundIsEmpty: true });
  const g = alt.data?.find((x) => x.id === game.id);
  return g?.home.hokejczClubId && g.away.hokejczClubId ? { home: g.home.hokejczClubId, away: g.away.hokejczClubId } : null;
}

/**
 * NHL pre-game model: expected goals from both teams' season scoring and conceding rates
 * (with a small home edge), then the same Poisson 1X2 as the extraliga model.
 */
export function nhlPrediction(rail: NhlRightRail | null) {
  const t = rail?.teamSeason;
  if (!t?.home.gfPerGame || !t.home.gaPerGame || !t.away.gfPerGame || !t.away.gaPerGame) return null;
  const expHome = ((t.home.gfPerGame + t.away.gaPerGame) / 2) * 1.04;
  const expAway = ((t.away.gfPerGame + t.home.gaPerGame) / 2) * 0.96;
  const r = poisson1x2(expHome, expAway, DEFAULT_ELO.drawInflation);
  return { ...r, homeWin: r.home + r.draw * (expHome / (expHome + expAway)), expHome, expAway, homeElo: null, awayElo: null };
}

export { revalidateFor };
