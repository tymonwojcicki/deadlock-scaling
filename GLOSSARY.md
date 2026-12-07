# Deadlock Hero Scaling

How strong each Deadlock hero is at each point in a match, measured by how its team's chance of winning moves over game time.

## Language

**Game state**:
Every player's resources and their team's objectives at one moment of a match, with no hero identity attached.
_Avoid_: Team state, board state

**Snapshot**:
One of the fixed moments in a match where game state is recorded: every 3 minutes up to minute 15, every 5 minutes after, and the match's end.
_Avoid_: Tick, minute, frame

**Current update**:
The balance state of the game since the 2026-11-26 patch, which is the only period whose matches are used.
_Avoid_: Current patch, current version

**Win probability**:
A team's predicted chance of winning the match, given only the game state.
_Avoid_: P(win), win chance, win rate

**Win probability change**:
The difference in a team's win probability between one snapshot and the next. After a match's final snapshot the next value is the actual result (1 or 0).
_Avoid_: Delta, swing

**Power curve**:
For one hero, the running total over snapshots of the average win probability change for the team it plays on, counting its appearances on the enemy team with the sign flipped.
_Avoid_: Scaling curve, strength curve

**Standard matchmaking**:
Normal 6v6 matches, ranked or unranked, with no special modes.
_Avoid_: Pubs, normal games
