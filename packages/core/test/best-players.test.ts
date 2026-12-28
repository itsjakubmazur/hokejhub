import { describe, expect, it } from "vitest";
import { bestPlayersFromCommentary } from "../src/ingest/best-players.ts";

const refs = (...names: string[]) => names.map((name, i) => ({ name, id: i + 1 }));
const home = refs("Nick Alexander Olesen", "Milan Klouček", "Tomáš Galvas", "Igor Merezhko", "Matěj Toman");
const away = refs("Matúš Sukeľ", "Jakub Galvas", "Michal Kovařčík", "Matěj Kubiesa");
const read = (message: string, period = "ERT") => {
  const b = bestPlayersFromCommentary({ comments: { comment: [{ time: { "@attributes": { period } }, message }] } }, home, away);
  return b && [b.home?.name, b.away?.name];
};

describe("best players from the commentary", () => {
  it("reads the ways commentators write them", () => {
    const both = ["Nick Alexander Olesen", "Matúš Sukeľ"];
    expect(read("Je dobojováno!<br />\n<b>Hráči utkání:</b><br />\nMotor – Nick Olesen<br />\nLitvínov – Matúš Sukeľ")).toEqual(both);
    expect(read("Nejlepšími hráči jsou vyhlášeni Matúš Sukeľ za Vervu a Nick Olesen za Motor.")).toEqual(both);
    expect(read("Matúš Sukeľ na straně Litvínova a Nick Olesen na straně Motoru, to jsou nejlepší hráči zápasu.")).toEqual(both);
    expect(read("<b>Nejlepší hráči:</b> Igor Merežko – MATÚŠ SUKEĽ.<br /><b>Střely na branku:</b> 19:30", "EOT")).toEqual(["Igor Merezhko", "Matúš Sukeľ"]);
    expect(read("Nejlepším hráčem Plzně byl vyhlášen Igor Merežko.")).toEqual(["Igor Merezhko", undefined]);
  });

  it("tells namesakes apart by the first name", () => {
    expect(read("Nejlepší hráči utkání: Tomáš Galvas – Jakub Galvas")).toEqual(["Tomáš Galvas", "Jakub Galvas"]);
    expect(read("Nejlepší hráči utkání: Galvas a Sukeľ")).toEqual([undefined, "Matúš Sukeľ"]);
  });

  it("ignores passing remarks and anything before the end", () => {
    expect(read("Zlikvidoval ji nejlepší hráč Motoru v zápase Klouček. Dal Matěj Toman, přihrál Kovařčík.")).toBeNull();
    expect(read("Hráči zápasu: Nick Olesen – Matúš Sukeľ", "0")).toBeNull();
  });
});
