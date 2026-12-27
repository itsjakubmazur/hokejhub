import { describe, expect, it } from "vitest";
import type { Game } from "../src/domain/types.ts";
import { feedScheduleRow, scheduleChanges } from "../src/ingest/feed-schedule.ts";

const team = (abbrev: string, name: string) => ({ id: `cz-${abbrev}`, name, shortName: name, abbrev, logoUrl: null });
const game = (over: Partial<Game> = {}): Game => ({
  id: "cz-529958",
  source: "esports",
  leagueKey: "cz-elh",
  leagueName: "Tipsport extraliga",
  startAt: "2027-04-11T14:30:00.000Z",
  status: "scheduled",
  statusLabel: "před zápasem",
  period: null,
  clock: null,
  home: team("TRI", "HC Oceláři Třinec"),
  away: team("KVA", "HC Energie Karlovy Vary"),
  homeScore: null,
  awayScore: null,
  periods: [],
  decidedIn: null,
  series: "3:1",
  preOdds: null,
  external: { hokejczId: 2927830, onlajnyId: 529958 },
  ...over,
});
const teams = [
  { id: "hcz-11", abbrev: "TRI", name: "HC Oceláři Třinec" },
  { id: "hcz-19", abbrev: "KVA", name: "HC Energie Karlovy Vary" },
  { id: "hcz-1711", abbrev: "MHK", name: "Mountfield HK" },
];
const regularTeams = new Set(["hcz-11", "hcz-19"]);

describe("schedule from the live feed", () => {
  it("a play-off game: clubs from the ELH feed variant, phase from the series", () => {
    const r = feedScheduleRow({ game: game(), clubs: { home: 11, away: 19 }, teams, regularTeams })!;
    expect(r.game).toMatchObject({
      id: "hcz-2927830",
      league_id: "cz-elh",
      season_id: "cz-elh-2026",
      home_team_id: "hcz-11",
      away_team_id: "hcz-19",
      phase: "playoff",
      status: "scheduled",
      series: "3:1",
    });
    expect(r.job).toMatchObject({ key: "hcz:match:2927830", kind: "match", params: { id: 2927830, season: 2026, phase: "playoff" } });
  });

  it("clubs by abbreviation when the variant has no ids; no series is the regular part", () => {
    const r = feedScheduleRow({ game: game({ series: null }), clubs: { home: null, away: null }, teams, regularTeams })!;
    expect(r.game).toMatchObject({ home_team_id: "hcz-11", away_team_id: "hcz-19", phase: "regular" });
  });

  it("a club whose abbreviation differs is found by its name", () => {
    const r = feedScheduleRow({ game: game({ series: null, away: team("HKM", "Mountfield HK") }), clubs: { home: null, away: null }, teams, regularTeams })!;
    expect(r.game).toMatchObject({ away_team_id: "hcz-1711" });
  });

  it("a series against a club from outside the extraliga is the relegation round", () => {
    const r = feedScheduleRow({ game: game({ away: team("JIH", "HC Dukla Jihlava") }), clubs: { home: 11, away: 16 }, teams, regularTeams })!;
    expect(r.game).toMatchObject({ away_team_id: "hcz-16", phase: "relegation" });
  });

  it("a side we cannot match is skipped", () => {
    expect(feedScheduleRow({ game: game({ away: team("XYZ", "Neznámý") }), clubs: { home: 11, away: null }, teams, regularTeams })).toBeNull();
  });
});

describe("stored games against the live feed", () => {
  const stored = (over = {}) => [{ id: "hcz-2927830", startAt: "2027-04-11T14:30:00.000Z", status: "scheduled", ...over }];

  it("a rescheduled game follows the feed, also when its result is already stored", () => {
    const feed = [game({ startAt: "2027-04-30T16:00:00.000Z", status: "final" })];
    expect(scheduleChanges(stored({ status: "final" }), feed)).toEqual([
      { id: "hcz-2927830", startAt: "2027-04-30T16:00:00.000Z", status: "final", onlajnyId: 529958 },
    ]);
  });

  it("the same time, or a face-off a few minutes late, changes nothing", () => {
    expect(scheduleChanges(stored(), [game()])).toEqual([]);
    expect(scheduleChanges(stored(), [game({ startAt: "2027-04-11T14:35:00.000Z" })])).toEqual([]);
  });

  it("postponed keeps the old date, a new date puts the game back on", () => {
    const [off] = scheduleChanges(stored(), [game({ status: "postponed", startAt: "2027-04-12T00:00:00.000Z" })]);
    expect(off).toMatchObject({ status: "postponed", startAt: "2027-04-11T14:30:00.000Z" });
    const [on] = scheduleChanges(stored({ status: "postponed" }), [game({ startAt: "2027-04-30T16:00:00.000Z" })]);
    expect(on).toMatchObject({ status: "scheduled", startAt: "2027-04-30T16:00:00.000Z" });
  });
});
