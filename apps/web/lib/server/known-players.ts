import { sql } from "./db";

/** Players two clubs (`hcz-{id}`) fielded in the last year, to give everyone his hokej.cz id. */
export const knownPlayers = (home: string, away: string) =>
  sql<{ id: string; team_id: string; number: number | null; name: string }>(
    `select distinct on (b.player_id, b.team_id) b.player_id as id, b.team_id, b.number, p.name
     from (select game_id, player_id, team_id, number from box_skater
           union all select game_id, player_id, team_id, number from box_goalie) b
     join game g on g.id = b.game_id
     join player p on p.id = b.player_id
     where b.team_id in ($1, $2) and g.start_at > now() - interval '400 days' and b.player_id ~ '^hcz-[0-9]+$'
     order by b.player_id, b.team_id, g.start_at desc`,
    [home, away],
  );
