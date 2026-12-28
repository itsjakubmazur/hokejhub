/**
 * The best player of each team as announced in the arena. hokej.cz's match page lists them
 * ("Nejlepší hráči utkání"); where that page is out of reach, the commentator usually writes them
 * after the final siren, in free form: "Nejlepší hráči utkání: Motor – Nick Olesen, Litvínov –
 * Matúš Sukeľ", "Nejlepšími hráči byli zvoleni …", "Nejlepším hráčem Plzně byl vyhlášen …".
 */
import type { BestPlayers, HokejczPlayerRef } from "../sources/hokejcz.ts";
import { editDistance, normName } from "./s3-match.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

/** "nejlepší hráč Motoru v zápase" in passing is no announcement: hence plural, "utkání", or a colon. */
const HEADING =
  /nejlepš\S*\s+(?:hráči\S*|hráčem|hráč(?=\s*(?:utkání|zápasu|večera|:)))|hráč(?:i|em)?\s+(?:dnešního\s+)?(?:utkání|zápasu|večera)|hvězd\S*\s+(?:utkání|zápasu|večera)/i;
/** What commentators put after the names; it can name players too. */
const NEXT_TOPIC = /střely na branku|rozhodčí|branky a nahrávky|průběh zápasu|vyloučení:|diváci:/i;

/** Sentences and lines that announce the players, each with what follows until another topic. */
function announcements(message: string): string[] {
  const text = message
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ");
  const at = HEADING.exec(text);
  if (!at) return [];
  const before = text.slice(0, at.index);
  const start = Math.max(before.lastIndexOf("\n"), before.search(/[.!?]\s+[^.!?]*$/)) + 1;
  const rest = text.slice(at.index);
  const stop = rest.search(NEXT_TOPIC);
  const after = rest.slice(0, Math.min(stop < 0 ? rest.length : stop, 260));
  return [after, text.slice(start, at.index)];
}

/** Where the text names the player: his surname, with a first name of his right before it if any is given. */
function mention(words: string[], ref: HokejczPlayerRef, clash: boolean): number | null {
  const name = normName(ref.name).split(" ").filter(Boolean);
  const surname = name.at(-1);
  if (!surname || surname.length < 3) return null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w !== surname && !(surname.length >= 6 && w.length >= 6 && w[0] === surname[0] && editDistance(w, surname) <= 1)) continue;
    const first = words[i - 1] ?? "";
    if (name.slice(0, -1).some((n) => n === first || (first.length === 1 && n.startsWith(first)) || (n.length >= 5 && editDistance(n, first) <= 1))) return i;
    // The surname alone will do only when nobody else in the game has it.
    if (!clash && first.length < 3) return i;
  }
  return null;
}

export function bestPlayersFromCommentary(online: unknown, home: HokejczPlayerRef[], away: HokejczPlayerRef[]): BestPlayers | null {
  const raw = obj(obj(online).comments).comment;
  const comments = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(obj);
  const surnameOf = (p: HokejczPlayerRef) => normName(p.name).split(" ").at(-1) ?? "";
  const count = new Map<string, number>();
  for (const p of [...home, ...away]) count.set(surnameOf(p), (count.get(surnameOf(p)) ?? 0) + 1);
  const best: BestPlayers = { home: null, away: null };
  for (const c of comments) {
    // Written after the final siren (ERT, EOT, ESO); before the game the word is about earlier games.
    if (!/^E/.test(String(obj(obj(c.time)["@attributes"]).period ?? ""))) continue;
    for (const part of announcements(String(c.message ?? ""))) {
      const words = normName(part).split(" ").filter(Boolean);
      for (const side of ["home", "away"] as const) {
        if (best[side]) continue;
        let first: { at: number; ref: HokejczPlayerRef } | null = null;
        for (const ref of side === "home" ? home : away) {
          const at = mention(words, ref, (count.get(surnameOf(ref)) ?? 0) > 1);
          if (at !== null && (!first || at < first.at)) first = { at, ref };
        }
        if (first) best[side] = first.ref;
      }
    }
  }
  return best.home || best.away ? best : null;
}
