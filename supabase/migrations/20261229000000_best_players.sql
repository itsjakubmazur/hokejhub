-- The best player of each team as announced in the arena: [home player id, away player id].
-- From the hokej.cz match page, else from the commentary written after the final siren.
alter table game add column if not exists best_player_ids text[];
