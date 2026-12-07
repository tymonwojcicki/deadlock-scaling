# Deadlock Hero Scaling

Goal: a power curve for every Deadlock hero over game time.

## Method

1. Train a hero-blind neural network: team game state at time _t_ (resources and objectives) → P(win).
2. For each hero and time step, measure how much its team's predicted P(win) changes from _t_ to _t+1_, averaged across all its games. Plotted over time, that is the hero's power curve.

## Data

Deadlock match data comes from the connected Deadlock API MCP.

## Conventions

- Python
- Strict, descriptive naming for variables and functions
