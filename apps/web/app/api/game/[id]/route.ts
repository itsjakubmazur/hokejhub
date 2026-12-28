import { getGameDetail, justEnded, type Timings } from "@/lib/server/game";

export async function GET(request: Request, ctx: RouteContext<"/api/game/[id]">) {
  const { id } = await ctx.params;
  const date = new URL(request.url).searchParams.get("d") ?? undefined;
  const t: Timings = {};
  const start = performance.now();
  const data = await getGameDetail(id, date, t);
  t.total = Math.round(performance.now() - start);
  const timing = Object.entries(t).map(([k, v]) => `${k};dur=${v}`).join(", ");
  if (!data) return Response.json({ error: "not found" }, { status: 404 });
  const live = data.game.status === "live" || data.game.status === "intermission";
  // A response missing the DB extras (photos, insights) is degraded: never cache it for long.
  const degraded = data.game.leagueKey === "cz-elh" && data.box !== null && data.photos === null;
  // Around the face-off the answer turns from "not started" to live: as short as a live one.
  const toStart = Date.parse(data.game.startAt) - Date.now();
  const starting = data.game.status === "scheduled" && toStart < 5 * 60_000 && toStart > -6 * 3_600_000;
  const maxAge = live || degraded || starting ? 15 : justEnded(data.game) ? 60 : data.game.status === "final" ? 600 : 60;
  return Response.json(data, {
    headers: { "server-timing": timing, "cache-control": `public, s-maxage=${maxAge}, stale-while-revalidate=${maxAge * 3}` },
  });
}
