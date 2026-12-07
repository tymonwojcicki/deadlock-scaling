"""Build the compact match-snapshot table from the Deadlock parquet lake.

One output row per (match, snapshot): both teams' hero-blind game state, the winner,
and each team's hero ids (kept for the power curves, never used as model features).
"""

import datetime
import json
import shutil
import sys
import urllib.request
from pathlib import Path

import duckdb

LAKE_URL = "https://data.deadlock-api.com"
CURRENT_UPDATE_START = datetime.datetime(2026, 11, 26, 17, 30, tzinfo=datetime.UTC)
TARGET_MATCH_COUNT = 500_000
EXPECTED_MATCHES_PER_FILE = 15_700  # after the leaver and outcome filters
MINIMUM_FREE_DISK_BYTES = 5 * 1024**3
OUTPUT_DIRECTORY = Path(__file__).parent / "data" / "match_snapshots"

PLAYERS_PER_TEAM = 6
PLAYER_STATS = ["net_worth", "level", "kills", "deaths", "assists", "is_dead"]
# Structures a team can lose, as LIKE patterns on their objective name. Core is excluded: losing it ends the match.
# The data uses Valve's internal names: Tier1 = Guardian, Tier2 = Walker, BarrackBoss = Base Guardian,
# TitanShieldGenerator = Shrine, Titan = Patron.
STRUCTURE_TIERS = {
    "guardians": "Tier1%",
    "walkers": "Tier2%",
    "base_guardians": "BarrackBoss%",
    "shrines": "TitanShieldGenerator%",
    "patron": "Titan",
}


def select_lake_files() -> list[str]:
    # The server answers 403 to Python's default user agent.
    manifest_request = urllib.request.Request(
        f"{LAKE_URL}/v1/manifest.json", headers={"User-Agent": "deadlock-scaling"}
    )
    with urllib.request.urlopen(manifest_request) as response:
        manifest = json.load(response)
    update_start_unix = int(CURRENT_UPDATE_START.timestamp())
    candidate_files = sorted(
        (
            lake_file
            for lake_file in manifest["tables"]["match_player"]["files"]
            if lake_file["kind"] == "base"
            and lake_file.get("max_start_time", 0) >= update_start_unix
        ),
        key=lambda lake_file: lake_file["min_match_id"],
    )
    needed_file_count = min(
        len(candidate_files), -(-TARGET_MATCH_COUNT // EXPECTED_MATCHES_PER_FILE)
    )
    # Evenly spaced picks so the sample covers the whole update window, not just its first days.
    step = len(candidate_files) / needed_file_count
    return [
        f"{LAKE_URL}/{candidate_files[int(index * step)]['key']}"
        for index in range(needed_file_count)
    ]


def build_snapshot_query(file_url: str) -> str:
    update_start = CURRENT_UPDATE_START.strftime("%Y-%m-%d %H:%M:%S")

    def team_pivot_columns(team_name: str, column_prefix: str) -> list[str]:
        columns = [
            f"max({stat}) FILTER (team = '{team_name}' AND net_worth_rank = {rank}) AS {column_prefix}_player{rank}_{stat}"
            for rank in range(1, PLAYERS_PER_TEAM + 1)
            for stat in PLAYER_STATS
        ]
        for tier_name, objective_pattern in STRUCTURE_TIERS.items():
            columns.append(
                f"""len(list_filter(any_value(objective_structures), lambda structure:
                        structure.owner = '{team_name}' AND structure.destroyed_time_s > 0
                        AND structure.destroyed_time_s <= snapshot_time_s
                        AND structure.name LIKE '{objective_pattern}')) AS {column_prefix}_{tier_name}_lost"""
            )
        columns.append(
            f"""len(list_filter(any_value(mid_boss_kills), lambda kill:
                    kill.claimed_by = '{team_name}' AND kill.time_s <= snapshot_time_s)) AS {column_prefix}_mid_boss_claims"""
        )
        columns.append(
            f"list(hero_id ORDER BY hero_id) FILTER (team = '{team_name}') AS {column_prefix}_hero_ids"
        )
        return columns

    pivot_columns = ",\n".join(
        team_pivot_columns("Team0", "team0") + team_pivot_columns("Team1", "team1")
    )

    return f"""
    WITH players AS (
        SELECT match_id, team, hero_id, winning_team, duration_s,
               "stats.time_stamp_s" AS snapshot_times, "stats.net_worth" AS net_worths, "stats.level" AS levels,
               "stats.kills" AS kill_counts, "stats.deaths" AS death_counts, "stats.assists" AS assist_counts,
               list_transform(list_zip("death_details.game_time_s", "death_details.death_duration_s"),
                              lambda death: {{'start_s': death[1], 'end_s': death[1] + death[2]}}) AS deaths,
               list_transform(list_zip("objectives.team_objective", "objectives.team", "objectives.destroyed_time_s"),
                              lambda structure: {{'name': structure[1], 'owner': structure[2], 'destroyed_time_s': structure[3]}}) AS objective_structures,
               list_transform(list_zip("mid_boss.team_claimed", "mid_boss.destroyed_time_s"),
                              lambda kill: {{'claimed_by': kill[1], 'time_s': kill[2]}}) AS mid_boss_kills
        FROM read_parquet('{file_url}')
        WHERE game_mode = 'Normal' AND match_outcome = 'TeamWin'
          AND coalesce(abandon_match_time_s, 0) = 0
          AND start_time >= TIMESTAMP '{update_start}'
        -- The lake can hold a player row twice; keep the newest.
        QUALIFY row_number() OVER (PARTITION BY match_id, account_id ORDER BY created_at DESC) = 1
    ),
    complete_matches AS (
        SELECT match_id FROM players GROUP BY match_id
        HAVING count(*) FILTER (team = 'Team0') = {PLAYERS_PER_TEAM} AND count(*) FILTER (team = 'Team1') = {PLAYERS_PER_TEAM}
    ),
    player_snapshots AS (
        SELECT match_id, team, hero_id, winning_team, duration_s, deaths, objective_structures, mid_boss_kills,
               unnest(snapshot_times) AS snapshot_time_s, unnest(net_worths) AS net_worth, unnest(levels) AS level,
               unnest(kill_counts) AS kills, unnest(death_counts) AS deaths_count, unnest(assist_counts) AS assists
        FROM players SEMI JOIN complete_matches USING (match_id)
    ),
    ranked_player_snapshots AS (
        SELECT * EXCLUDE (deaths, deaths_count),
               deaths_count AS deaths,
               len(list_filter(deaths, lambda death: death.start_s <= snapshot_time_s AND snapshot_time_s < death.end_s)) > 0 AS is_dead,
               row_number() OVER (PARTITION BY match_id, snapshot_time_s, team ORDER BY net_worth DESC, hero_id) AS net_worth_rank
        FROM player_snapshots
    )
    SELECT match_id, snapshot_time_s, any_value(duration_s) AS duration_s,
           any_value(winning_team) = 'Team0' AS team0_won,
           {pivot_columns}
    FROM ranked_player_snapshots
    GROUP BY match_id, snapshot_time_s
    -- Every player must have this snapshot, or the state is incomplete.
    HAVING count(*) = {2 * PLAYERS_PER_TEAM}
    ORDER BY match_id, snapshot_time_s
    """


def ingest_file(connection: duckdb.DuckDBPyConnection, file_url: str) -> None:
    output_path = OUTPUT_DIRECTORY / (
        file_url.rsplit("/", 2)[-2] + "-" + file_url.rsplit("/", 1)[-1]
    )
    if output_path.exists():
        return
    free_disk_bytes = shutil.disk_usage(OUTPUT_DIRECTORY).free
    if free_disk_bytes < MINIMUM_FREE_DISK_BYTES:
        sys.exit(f"Stopping: only {free_disk_bytes / 1024**3:.1f} GB of disk free.")
    temporary_path = output_path.with_suffix(".tmp")
    connection.sql(build_snapshot_query(file_url)).write_parquet(
        str(temporary_path), compression="zstd"
    )
    temporary_path.rename(
        output_path
    )  # Rename only after a complete write, so a crash never leaves a half file.
    snapshot_count, match_count = connection.sql(
        f"SELECT count(*), count(DISTINCT match_id) FROM '{output_path}'"
    ).fetchall()[0]
    print(
        f"{output_path.name}: {match_count} matches, {snapshot_count} snapshots",
        flush=True,
    )


def main() -> None:
    OUTPUT_DIRECTORY.mkdir(parents=True, exist_ok=True)
    file_limit = int(sys.argv[1]) if len(sys.argv) > 1 else None
    lake_file_urls = select_lake_files()[:file_limit]
    connection = duckdb.connect()
    connection.sql("SET memory_limit = '8GB'")
    for file_url in lake_file_urls:
        ingest_file(connection, file_url)


if __name__ == "__main__":
    main()
