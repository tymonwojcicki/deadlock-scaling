"""Turn out-of-fold win probabilities into one power curve per hero.

Each match is a chain of steps: game start (P = 0.5, the teams are symmetric) -> each snapshot -> the real
result. Every step is placed in the snapshot interval it ends in. For each hero and interval, the change is
averaged over the hero's matches still running at the interval's start; the power curve is the running total.
"""

import json
from pathlib import Path

import duckdb

PROJECT_DIRECTORY = Path(__file__).parent
DATA_DIRECTORY = PROJECT_DIRECTORY / "data"
POWER_CURVE_PATH = PROJECT_DIRECTORY / "docs" / "power_curves.csv"  # served next to the GitHub Pages site
MINIMUM_GAMES_FOR_RELIABLE_POINT = 500

POWER_CURVE_QUERY = f"""
WITH snapshot_probabilities AS (
    SELECT snapshot.match_id, snapshot.snapshot_time_s, snapshot.duration_s, snapshot.team0_won,
           snapshot.team0_hero_ids, snapshot.team1_hero_ids, prediction.team0_win_probability
    FROM '{DATA_DIRECTORY}/match_snapshots/*.parquet' AS snapshot
    JOIN '{DATA_DIRECTORY}/win_probabilities.parquet' AS prediction USING (match_id, snapshot_time_s)
),
steps AS (
    SELECT match_id, snapshot_time_s AS step_end_time_s,
           team0_win_probability - lag(team0_win_probability, 1, 0.5) OVER (PARTITION BY match_id ORDER BY snapshot_time_s)
               AS team0_win_probability_change
    FROM snapshot_probabilities
    UNION ALL
    -- After the final snapshot, win probability resolves to the real result.
    SELECT match_id, duration_s, team0_won::DOUBLE - team0_win_probability
    FROM snapshot_probabilities WHERE snapshot_time_s = duration_s
),
interval_changes AS (
    -- Snapshot grid: every 180 s up to 900 s, then every 300 s. A step belongs to the interval it ends in.
    SELECT match_id,
           CASE WHEN step_end_time_s <= 900 THEN ceil(step_end_time_s / 180) * 180
                ELSE 900 + ceil((step_end_time_s - 900) / 300) * 300 END::INTEGER AS interval_end_time_s,
           sum(team0_win_probability_change) AS team0_win_probability_change
    FROM steps GROUP BY ALL
),
hero_interval_changes AS (
    SELECT unnest(match.team0_hero_ids) AS hero_id, interval_end_time_s, team0_win_probability_change AS win_probability_change
    FROM interval_changes JOIN (SELECT DISTINCT ON (match_id) match_id, team0_hero_ids FROM snapshot_probabilities) AS match USING (match_id)
    UNION ALL
    -- Enemy appearances count with the sign flipped.
    SELECT unnest(match.team1_hero_ids), interval_end_time_s, -team0_win_probability_change
    FROM interval_changes JOIN (SELECT DISTINCT ON (match_id) match_id, team1_hero_ids FROM snapshot_probabilities) AS match USING (match_id)
),
hero_interval_averages AS (
    SELECT hero_id, interval_end_time_s, count(*) AS games,
           avg(win_probability_change) AS average_win_probability_change,
           var_samp(win_probability_change) / count(*) AS variance_of_average
    FROM hero_interval_changes GROUP BY ALL
)
SELECT hero_id, interval_end_time_s AS game_time_s, games, average_win_probability_change,
       sum(average_win_probability_change) OVER running_total AS power,
       -- Win probability is a martingale, so its changes in different intervals are uncorrelated and variances add.
       sqrt(sum(variance_of_average) OVER running_total) AS power_standard_error,
       games >= {MINIMUM_GAMES_FOR_RELIABLE_POINT} AS is_reliable
FROM hero_interval_averages
WINDOW running_total AS (PARTITION BY hero_id ORDER BY interval_end_time_s)
ORDER BY hero_id, game_time_s
"""


def main() -> None:
    hero_names = {
        int(hero_id): name
        for hero_id, name in json.loads(
            (PROJECT_DIRECTORY / "hero_names.json").read_text()
        ).items()
    }
    connection = duckdb.connect()
    connection.create_function(
        "hero_name",
        lambda hero_id: hero_names.get(hero_id, f"hero {hero_id}"),
        [int],
        str,
    )
    power_curves = connection.sql(
        f"SELECT hero_name(hero_id) AS hero_name, * FROM ({POWER_CURVE_QUERY})"
    )
    power_curves.write_csv(str(POWER_CURVE_PATH))

    hero_count, unnamed_hero_count = connection.sql(
        f"SELECT count(DISTINCT hero_id), count(DISTINCT hero_id) FILTER (hero_name LIKE 'hero %') FROM '{POWER_CURVE_PATH}'"
    ).fetchall()[0]
    print(
        f"wrote {POWER_CURVE_PATH}: {hero_count} heroes, {unnamed_hero_count} without a name"
    )
    # Each match adds +change for six heroes and -change for six, so the game-weighted total per interval must be zero.
    largest_imbalance = connection.sql(
        f"""SELECT max(abs(total)) FROM (SELECT sum(average_win_probability_change * games) / sum(games) AS total
            FROM '{POWER_CURVE_PATH}' GROUP BY game_time_s)"""
    ).fetchall()[0][0]
    assert (
        largest_imbalance < 1e-6
    ), f"team-symmetric changes should cancel across heroes, off by {largest_imbalance}"


if __name__ == "__main__":
    main()
