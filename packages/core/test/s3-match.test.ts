import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { processJob } from "../src/ingest/hokejcz-crawler.ts";
import { boxFromS3 } from "../src/ingest/s3-box.ts";
import { processS3Match, type KnownPlayer } from "../src/ingest/s3-match.ts";

const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const json = (name: string) => JSON.parse(fx(name));

// Plzeň – Třinec 4:2, 30. 10. 2026: the match page and the S3 files of the same game.
const page = processJob({ kind: "match", params: { id: 2928362, season: 2026 } }, fx("hokejcz-match-2928362.html"), json("hokejcz-shots-2928362.json")).rows;
const input = {
  gameId: "hcz-2928362",
  homeTeamId: "hcz-917",
  awayTeamId: "hcz-11",
  decidedIn: "REG",
  playerStats: json("onlajny-player-stats-533020.json"),
  summary: json("onlajny-summary-533020.json"),
  roster: json("onlajny-roster-533020.json"),
  shots: json("hokejcz-shots-2928362.json"),
  online: json("hokejcz-online-2928362.json"),
};
/** What the database knows of these teams: the players of this game, from the match page. */
const known: KnownPlayer[] = [...page.box_skater, ...page.box_goalie].map((b) => ({
  id: String(b.player_id),
  teamId: String(b.team_id),
  number: b.number as number,
  name: String(page.player.find((p) => p.id === b.player_id)?.name),
}));
const byJersey = (rows: Record<string, unknown>[]) => new Map(rows.map((r) => [`${r.team_id}#${r.number}`, r]));

describe("box score from the S3 files", () => {
  it("skater lines match the match page", () => {
    const r = processS3Match({ ...input, known });
    expect(r.unresolved).toEqual([]);
    const s3 = byJersey(r.rows.box_skater);
    expect(s3.size).toBe(page.box_skater.length);
    for (const want of page.box_skater) {
      const got = s3.get(`${want.team_id}#${want.number}`)!;
      for (const k of ["player_id", "position", "toi_s", "g", "a", "pts", "pim", "pm", "hits", "sog", "blk", "fo_w", "fo_taken", "ri"])
        expect([want.number, k, got[k]]).toEqual([want.number, k, want[k]]);
    }
  });

  it("goalies, team statistics, referees and shots match the match page", () => {
    const r = processS3Match({ ...input, known });
    const g = byJersey(r.rows.box_goalie);
    for (const want of page.box_goalie) {
      expect(g.get(`${want.team_id}#${want.number}`)).toMatchObject({ player_id: want.player_id, saves: want.saves, ga: want.ga, sv_pct: want.sv_pct });
    }
    // Only one goalie per team played: the whole game (the match page knows Mazanec sat 85 s out).
    expect(g.get("hcz-11#2")!.toi_s).toBe(3600);
    expect(g.get("hcz-11#1")!.toi_s).toBeNull();
    expect(r.game.team_stats).toEqual(page.game[0]!.team_stats);
    expect(r.game.referees).toEqual(page.game[0]!.referees);
    expect(r.rows.game_event.filter((e) => e.type === "shot")).toEqual(page.game_event.filter((e) => e.type === "shot"));
  });

  it("goals and penalties from the commentary", () => {
    const r = processS3Match({ ...input, known });
    const events = (rows: typeof page) => rows.game_event.filter((e) => e.type !== "shot");
    const s3 = events(r.rows);
    const html = events(page);
    expect(s3.map((e) => [e.seq, e.type, e.period, e.team_id])).toEqual(html.map((e) => [e.seq, e.type, e.period, e.team_id]));
    // Scorers are the same; the commentary credits Plzeň's goalie with an assist the match page does not.
    expect(s3.filter((e) => e.type === "goal").map((e) => (e.player_ids as string[])[0])).toEqual(
      html.filter((e) => e.type === "goal").map((e) => (e.player_ids as string[])[0]),
    );
    expect(s3.filter((e) => e.type === "goal").map((e) => e.situation)).toEqual(["5/5", "5/5", "5/5", "5/5", "5/5", "5/5"]);
    // Both Petman brothers on ice, told apart by nothing but being two of them.
    expect([...((s3[4]!.payload as { onIcePlus: string[] }).onIcePlus)].sort()).toEqual(expect.arrayContaining(["hcz-10082886", "hcz-10083154"]));
    // "Merežko" in the commentary, "Merezhko" in the statistics.
    expect((s3[5]!.payload as { onIcePlus: string[] }).onIcePlus).toContain("hcz-10110308");
    expect(s3.filter((e) => e.type === "penalty").map((e) => [(e.player_ids as string[])[0], (e.payload as { reason: string }).reason])).toEqual([
      ["hcz-10097899", "vražení na hrazení"],
      ["hcz-14888", "hrubost"],
      ["hcz-14110", "vysoká hůl"],
      ["hcz-n-hracska-lavice", "příliš mnoho hráčů na ledě (Matěj Kubiesa)"],
      ["hcz-10842", "vysoká hůl"],
    ]);
  });

  it("one entry with several penalties: both teams, a game misconduct, the bench", () => {
    const pen = (length: string, offense: string) => ({ "@attributes": { length, offense } });
    const none = { "@attributes": { id: "0" } };
    const detail = (code: string, player1: object) => ({ opponent: { "@attributes": { code } }, player1, player2: none, player3: none });
    const entry = (time: string, d: unknown) => ({ "@attributes": { label: "penalty", order: "1" }, time, details: { detail: d }, message: "Současné vyloučení" });
    const template = input.online.comments.comment.filter((c: { "@attributes": { label: string } }) => c["@attributes"].label === "penalty");
    const named = template.map((c: { details: { detail: { opponent: { "@attributes": { code: string } }; player1: { "@attributes": { id: string } } } } }) => c.details.detail);
    const real = named.filter((d: { player1: { "@attributes": { id: string } } }) => d.player1["@attributes"].id !== "0");
    const codes = [...new Set(real.map((d: { opponent: { "@attributes": { code: string } } }) => d.opponent["@attributes"].code))] as string[];
    const of = (code: string) => real.find((d: { opponent: { "@attributes": { code: string } } }) => d.opponent["@attributes"].code === code).player1["@attributes"];
    expect(codes).toHaveLength(2);
    const extra = [
      entry("59:01", [
        detail(codes[0]!, { "@attributes": of(codes[0]!), penalties: { penalty: [pen("5", "KROS"), pen("20 OK", "KROS")] } }),
        detail(codes[1]!, { "@attributes": of(codes[1]!), penalties: { penalty: pen("2+2", "HRUB") } }),
      ]),
      entry("59:02", detail(codes[0]!, { "@attributes": { id: "0" }, penalties: { penalty: pen("2 HL", "PMH") } })),
    ];
    const r = processS3Match({ ...input, known, online: { comments: { comment: [...input.online.comments.comment, ...extra] } } });
    const got = r.rows.game_event.filter((e) => e.type === "penalty").slice(5).map((e) => {
      const p = e.payload as { minutes: number; reason: string };
      return [p.minutes, p.reason, e.team_id];
    });
    const teams = got.map((g) => g[2]);
    expect(got.map((g) => g.slice(0, 2))).toEqual([[5, "krosček"], [20, "krosček"], [4, "hrubost"], [2, "příliš mnoho hráčů na ledě"]]);
    expect(teams[0]).toBe(teams[1]);
    expect(teams[0]).not.toBe(teams[2]);
  });

  it("without the database, players get hokej.cz ids from the summary and the shot feed", () => {
    const r = processS3Match(input);
    const ids = r.rows.box_skater.map((b) => String(b.player_id));
    expect(ids.filter((id) => /^hcz-\d+$/.test(id)).length).toBe(35);
    expect(r.unresolved).toEqual(["Jakub Chromiak", "David Musil", "David Aubrecht", "Miloš Roman", "Denis Čelko"]);
    // Nobody got a wrong id: every numeric one is the match page's.
    const truth = byJersey(page.box_skater);
    for (const b of r.rows.box_skater) if (/^hcz-\d+$/.test(String(b.player_id))) expect(b.player_id).toBe(truth.get(`${b.team_id}#${b.number}`)!.player_id);
  });
});

describe("match page shape while the game is on", () => {
  const team = (name: string, abbrev: string, clubId: number) => ({ name, shortName: name, abbrev, clubId, logoUrl: null });
  /** The commentary and the shot feed as they stood at a given second of the game. */
  const until = (s: number) => {
    const secs = (t: unknown) => (typeof t === "string" ? Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]) : Infinity);
    return {
      online: { comments: { comment: input.online.comments.comment.filter((c: { time: unknown }) => secs(c.time) <= s) } },
      shots: { match: { ...input.shots.match, shots: input.shots.match.shots.filter((x: { time: number }) => x.time <= s) } },
    };
  };
  const base = {
    hokejczId: 2928362, home: team("Plzeň", "PLZ", 917), away: team("Třinec", "TRI", 11), homeScore: 0, awayScore: 0,
    periods: [] as [number, number][], decidedIn: null, final: false, statusLabel: "2. třetina", competition: null,
    playerStats: input.playerStats, summary: input.summary, roster: input.roster, known,
  };
  const all = boxFromS3({ ...base, ...until(9999) })!;

  it("lists only what has happened, with names and ids", () => {
    const at = boxFromS3({ ...base, ...until(1800) })!;
    const early = (e: { time: string }) => Number(e.time.split(":")[0]) * 60 + Number(e.time.split(":")[1]) <= 1800;
    // Who was on ice can still be ambiguous (brothers) until a later entry names them in full.
    const core = ({ onIcePlus: _p, onIceMinus: _m, ...g }: (typeof all.goals)[number]) => g;
    expect(at.goals.map(core)).toEqual(all.goals.filter(early).map(core));
    expect(at.penalties).toEqual(all.penalties.filter(early));
    expect(all.goals).toHaveLength(6);
    expect(all.goals.every((g) => g.scorer.name && g.scorer.id && ["PLZ", "TRI"].includes(g.team))).toBe(true);
    const toi = at.goalies.home.find((g) => g.toiSeconds)!.toiSeconds!;
    expect(toi).toBeGreaterThan(1700);
    expect(toi).toBeLessThanOrEqual(1801);
  });

  it("names scorers from the line-up before player statistics are published", () => {
    const at = boxFromS3({ ...base, ...until(9999), playerStats: null, summary: null })!;
    expect(at.goals.map((g) => g.scorer)).toEqual(all.goals.map((g) => g.scorer));
    expect(at.skaters.home).toEqual([]);
    expect(at.teamStats).toEqual({});
  });

  it("the starter's saves come from the shot feed while the line-up file has none", () => {
    const blank = structuredClone(input.roster) as { rosters: Record<string, Record<string, Record<string, unknown>>> };
    for (const t of Object.values(blank.rosters))
      for (const [slot, p] of Object.entries(t)) if (slot.startsWith("1")) Object.assign(p, { saves: { total: 0 }, obtained: { total: 0 } });
    const at = boxFromS3({ ...base, ...until(9999), roster: blank })!;
    for (const side of ["home", "away"] as const) {
      const real = all.goalies[side].find((g) => g.toiSeconds)!;
      const got = at.goalies[side].filter((g) => g.toiSeconds);
      expect(got.map((g) => g.player.id)).toEqual([real.player.id]);
      expect(Math.abs(got[0]!.saves - real.saves)).toBeLessThanOrEqual(2);
      expect(got[0]!.goalsAgainst).toBe(real.goalsAgainst);
    }
  });

  it("a goal the commentary has no time for yet: from the shot feed, else at the latest time", () => {
    // The last goal as it first appears: only which team scored.
    const online = structuredClone(input.online);
    const goals = online.comments.comment.filter((c: { "@attributes": { label: string } }) => c["@attributes"].label === "goal");
    const secs = (t: string) => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
    const last = goals.sort((a: { time: string }, b: { time: string }) => secs(b.time) - secs(a.time))[0];
    const real = all.goals.find((g) => g.time === last.time)!;
    last.time = { "@attributes": { period: "3PER" } };
    const score = { homeScore: 4, awayScore: 2 };
    const at = boxFromS3({ ...base, ...until(9999), ...score, online })!;
    expect(at.goals).toHaveLength(6);
    const got = at.goals.at(-1)!;
    expect([got.team, got.scorer.id, got.period]).toEqual([real.team, real.scorer.id, real.period]);
    expect(Math.abs(secs(got.time) - secs(real.time))).toBeLessThanOrEqual(15);

    const blind = boxFromS3({ ...base, ...until(9999), ...score, online, shots: null })!;
    expect(blind.goals).toHaveLength(6);
    expect(blind.goals.at(-1)!.scorer).toEqual({ name: "Střelec se upřesňuje", id: null });
    // Once the commentary is complete nothing is added.
    expect(boxFromS3({ ...base, ...until(9999), ...score })!.goals).toEqual(all.goals);
  });

  it("no situation from a half-filled list of players on ice", () => {
    const online = structuredClone(input.online);
    const goal = online.comments.comment.find((c: { "@attributes": { label: string } }) => c["@attributes"].label === "goal");
    const team = goal.details.on_field.opponent1;
    for (const k of Object.keys(team)) if (/^player[3-9]$/.test(k)) delete team[k];
    const at = boxFromS3({ ...base, ...until(9999), online })!;
    expect(at.goals.find((g) => g.time === goal.time)!.situation).toBe("");
    expect(at.goals.filter((g) => g.situation === "")).toHaveLength(1);
  });

  it("is null while the files name nobody", () => {
    expect(boxFromS3({ ...base, playerStats: null, summary: null, roster: null, online: null, shots: null })).toBeNull();
  });
});
