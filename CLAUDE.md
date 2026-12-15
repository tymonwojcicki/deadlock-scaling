# Deadlock Hero Scaling

Goal: a power curve for every Deadlock hero over game time. Terms are defined in `GLOSSARY.md`.

## Method

1. Train a hero-blind win probability model: game state at a snapshot → P(team wins).
   - Per player (sorted by net worth within the team): net worth, level, kills, deaths, assists, dead at snapshot. No hero-revealing stats (max health, weapon/spirit power, damage types, items).
   - Per team: structures destroyed by tier, mid-boss kills. Plus game time.
   - LightGBM, logistic regression as the baseline to beat. Train/test split by match. Report log-loss and calibration. Average each prediction with the team-swapped prediction so P(Team0) = 1 − P(Team1).
2. For each hero and snapshot, average its team's win probability change to the next snapshot (the last step goes to the real result, 1 or 0). Enemy appearances count with the sign flipped. The power curve is the running total; shade snapshots with few games.
3. Output a hero × snapshot table (`docs/power_curves.csv`) and one interactive page (`docs/index.html`, served by GitHub Pages).

## Data

- Explore with the `deadlock` MCP. Bulk data comes from the parquet lake (`https://data.deadlock-api.com/v1/manifest.json`), read with DuckDB, needed columns only, in match_id chunks, reduced to the compact team-snapshot table right away. Never store raw files.
- Matches: `game_mode = 'Normal'` (Ranked + Unranked), `match_outcome = 'TeamWin'`, no leavers (`abandon_match_time_s = 0`), start_time ≥ 2026-11-26 17:30 UTC. Start with 500k matches; grow only if curves are noisy.
- Snapshot times come from `"stats.time_stamp_s"` (every 180 s to 900 s, then every 300 s, plus the match end). Dead at t: a death with `game_time_s ≤ t < game_time_s + death_duration_s`.

## Setup

Weak machine: 16 CPU cores, 15 GB RAM, about 22 GB free disk, GTX 1070. Optimize for speed and memory; refuse to start a download with less than 5 GB of disk free.

## Conventions

- Copy: before any change that adds or rewords text a visitor sees (page text, labels, tooltips, captions, titles), propose the exact wording in chat and wait for approval. Do not ship unapproved copy.
- Corners: use `--radius` and `--radius-large` from `docs/style.css`: softly rounded to match the type, never pill-shaped. One radius system across the whole site.
- Python, `.venv` in the repo, pinned `requirements.txt` (fall back to Python 3.12 via mise if a wheel is missing for 3.14)
- Strict, descriptive naming for variables and functions
- No code comments, unless there is an exceptionally strong reason (e.g. a non-obvious constraint the code cannot express). Let names carry the meaning.
- Git: commit on a `claude/` branch, then fast-forward merge it into `main` and push without asking; `main` publishes the live site.
