// Hero scaling page: loads power_curves.csv and draws the comparison chart and the ranking.
"use strict";

const CHART_END_SECONDS = 3600; // past 60 minutes some heroes have fewer than 500 matches
const EARLY_GAME_SECONDS = 900;
const MAX_PICKED_HEROES = 3;
const PICK_COLORS = ["var(--sapphire)", "var(--amber)", "var(--soul)"];
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

const state = {
  heroes: [],
  pickedHeroes: [],
  rankingSeconds: CHART_END_SECONDS,
};

// ---------- Data ----------

function parseCurves(csvText) {
  // shortcut: plain comma split, safe while hero names contain no commas; use a CSV parser if one ever does
  const [headerLine, ...lines] = csvText.trim().split("\n");
  const columnNames = headerLine.split(",");
  const heroesById = new Map();

  for (const line of lines) {
    const values = line.split(",");
    const row = Object.fromEntries(columnNames.map((name, index) => [name, values[index]]));
    const seconds = Number(row.game_time_s);
    if (seconds > CHART_END_SECONDS) continue;

    if (!heroesById.has(row.hero_id)) {
      heroesById.set(row.hero_id, {
        id: row.hero_id,
        name: row.hero_name,
        // every match starts at even odds, so every curve starts at zero
        points: [{ seconds: 0, power: 0, standardError: 0, games: null }],
      });
    }
    heroesById.get(row.hero_id).points.push({
      seconds,
      power: Number(row.power),
      standardError: Number(row.power_standard_error),
      games: Number(row.games),
    });
  }
  return [...heroesById.values()];
}

function powerAt(hero, seconds) {
  return hero.points.find((point) => point.seconds === seconds)?.power ?? NaN;
}

function strongestHeroAt(seconds) {
  return state.heroes.reduce((best, hero) => (powerAt(hero, seconds) > powerAt(best, seconds) ? hero : best));
}

function snapshotTimes() {
  return state.heroes[0].points.map((point) => point.seconds).filter((seconds) => seconds > 0);
}

// ---------- Formatting ----------

function formatPoints(fraction) {
  const sign = fraction >= 0 ? "+" : "−";
  return `${sign}${Math.abs(fraction * 100).toFixed(1)}`;
}

function formatMinutes(seconds) {
  return `${Math.round(seconds / 60)} min`;
}

// ---------- SVG helpers ----------

function svgElement(tagName, attributes = {}, textContent = null) {
  const element = document.createElementNS(SVG_NAMESPACE, tagName);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (textContent !== null) element.textContent = textContent;
  return element;
}

function linePath(points, scaleX, scaleY, valueOf = (point) => point.power) {
  return points
    .map((point, index) => `${index === 0 ? "M" : "L"}${scaleX(point.seconds).toFixed(1)},${scaleY(valueOf(point)).toFixed(1)}`)
    .join("");
}

function confidenceBandPath(points, scaleX, scaleY) {
  const upper = linePath(points, scaleX, scaleY, (point) => point.power + 1.96 * point.standardError);
  const lower = linePath([...points].reverse(), scaleX, scaleY, (point) => point.power - 1.96 * point.standardError);
  return `${upper}${lower.replace("M", "L")}Z`;
}

// ---------- Main chart ----------

const chartSvg = document.getElementById("chart-svg");
const tooltip = document.getElementById("tooltip");
let chartGeometry = null;

function drawChart() {
  const width = chartSvg.clientWidth;
  const height = chartSvg.clientHeight;
  const isNarrow = width < 520;
  const margin = { top: 12, right: isNarrow ? 12 : 120, bottom: 32, left: 48 };

  const allPowers = state.heroes.flatMap((hero) => hero.points.map((point) => point.power));
  const lowest = Math.min(...allPowers) - 0.01;
  const highest = Math.max(...allPowers) + 0.01;
  const scaleX = (seconds) => margin.left + (seconds / CHART_END_SECONDS) * (width - margin.left - margin.right);
  const scaleY = (power) => margin.top + ((highest - power) / (highest - lowest)) * (height - margin.top - margin.bottom);
  chartGeometry = { scaleX, scaleY };

  chartSvg.replaceChildren();

  const gridStep = highest - lowest > 0.15 ? 0.05 : 0.02;
  for (let power = Math.ceil(lowest / gridStep) * gridStep; power <= highest; power += gridStep) {
    const isZero = Math.abs(power) < 1e-9;
    chartSvg.append(
      svgElement("line", {
        x1: margin.left, x2: width - margin.right, y1: scaleY(power), y2: scaleY(power),
        stroke: isZero ? "var(--other-heroes)" : "var(--rule)",
        "stroke-width": isZero ? 1.5 : 1,
      }),
      svgElement("text", { x: margin.left - 8, y: scaleY(power) + 5, "text-anchor": "end" }, isZero ? "0" : formatPoints(power)),
    );
  }

  const minuteStep = isNarrow ? 1200 : 600;
  for (let seconds = 0; seconds <= CHART_END_SECONDS; seconds += minuteStep) {
    chartSvg.append(svgElement("text", { x: scaleX(seconds), y: height - 8, "text-anchor": "middle" }, formatMinutes(seconds)));
  }

  for (const hero of state.heroes) {
    if (state.pickedHeroes.includes(hero)) continue;
    chartSvg.append(svgElement("path", { d: linePath(hero.points, scaleX, scaleY), fill: "none", stroke: "var(--other-heroes)" }));
  }

  state.pickedHeroes.forEach((hero, index) => {
    const color = PICK_COLORS[index];
    chartSvg.append(
      svgElement("path", { d: confidenceBandPath(hero.points, scaleX, scaleY), fill: color, opacity: 0.15 }),
      svgElement("path", {
        d: linePath(hero.points, scaleX, scaleY), fill: "none", stroke: color, "stroke-width": 2.5, "stroke-linejoin": "round",
      }),
    );
    if (!isNarrow) {
      const lastPoint = hero.points.at(-1);
      chartSvg.append(svgElement("text", { x: scaleX(lastPoint.seconds) + 8, y: scaleY(lastPoint.power) + 5, class: "line-label" }, hero.name));
    }
  });

  chartSvg.append(
    svgElement("line", { id: "crosshair", y1: margin.top, y2: height - margin.bottom, stroke: "var(--ink-soft)", "stroke-dasharray": "3 3", visibility: "hidden" }),
    svgElement("path", { id: "hovered-line", fill: "none", stroke: "var(--ink)", "stroke-width": 1.5, visibility: "hidden" }),
  );
}

function tooltipRow(hero, color, seconds) {
  const point = hero.points.find((candidate) => candidate.seconds === seconds);
  const row = document.createElement("div");
  row.className = "tooltip-row";
  const swatch = document.createElement("span");
  swatch.className = "swatch";
  swatch.style.background = color;
  const name = document.createElement("span");
  name.textContent = hero.name;
  const value = document.createElement("b");
  value.textContent = `${formatPoints(point.power)} ± ${(1.96 * point.standardError * 100).toFixed(1)}`;
  row.append(swatch, name, value);
  return row;
}

function showTooltip(event) {
  if (!chartGeometry) return;
  const bounds = chartSvg.getBoundingClientRect();
  const pointerX = event.clientX - bounds.left;
  const pointerY = event.clientY - bounds.top;
  const { scaleX, scaleY } = chartGeometry;

  const times = [0, ...snapshotTimes()];
  const seconds = times.reduce((closest, time) => (Math.abs(scaleX(time) - pointerX) < Math.abs(scaleX(closest) - pointerX) ? time : closest));
  const nearestHero = state.heroes.reduce((closest, hero) =>
    Math.abs(scaleY(powerAt(hero, seconds)) - pointerY) < Math.abs(scaleY(powerAt(closest, seconds)) - pointerY) ? hero : closest);

  const crosshair = document.getElementById("crosshair");
  crosshair.setAttribute("x1", scaleX(seconds));
  crosshair.setAttribute("x2", scaleX(seconds));
  crosshair.setAttribute("visibility", "visible");

  const nearestIsPicked = state.pickedHeroes.includes(nearestHero);
  const hoveredLine = document.getElementById("hovered-line");
  hoveredLine.setAttribute("d", linePath(nearestHero.points, scaleX, scaleY));
  hoveredLine.setAttribute("visibility", nearestIsPicked ? "hidden" : "visible");

  const heading = document.createElement("div");
  heading.textContent = formatMinutes(seconds);
  heading.style.fontWeight = "600";
  const rows = state.pickedHeroes.map((hero, index) => tooltipRow(hero, PICK_COLORS[index], seconds));
  if (!nearestIsPicked) rows.push(tooltipRow(nearestHero, "var(--ink)", seconds));
  tooltip.replaceChildren(heading, ...rows);
  tooltip.hidden = false;

  const left = Math.min(pointerX + 16, bounds.width - tooltip.offsetWidth - 4);
  tooltip.style.left = `${Math.max(4, left)}px`;
  tooltip.style.top = `${Math.max(0, pointerY - tooltip.offsetHeight - 12)}px`;
}

function hideTooltip() {
  tooltip.hidden = true;
  document.getElementById("crosshair")?.setAttribute("visibility", "hidden");
  document.getElementById("hovered-line")?.setAttribute("visibility", "hidden");
}

// ---------- Picker ----------

function togglePickedHero(hero) {
  if (state.pickedHeroes.includes(hero)) {
    state.pickedHeroes = state.pickedHeroes.filter((picked) => picked !== hero);
  } else {
    state.pickedHeroes = [...state.pickedHeroes, hero].slice(-MAX_PICKED_HEROES);
  }
  renderPickedHeroes();
  drawChart();
  renderRanking();
}

function renderPickedHeroes() {
  const container = document.getElementById("picked-heroes");
  const buttons = state.pickedHeroes.map((hero, index) => {
    const button = document.createElement("button");
    button.className = "picked-hero";
    button.dataset.heroId = hero.id;
    button.setAttribute("aria-label", `Remove ${hero.name}`);
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.background = PICK_COLORS[index];
    button.append(swatch, `${hero.name} ×`);
    return button;
  });
  container.replaceChildren(...buttons);
}

// ---------- Ranking ----------

function renderRanking() {
  const seconds = state.rankingSeconds;
  const ranked = [...state.heroes].sort((first, second) => powerAt(second, seconds) - powerAt(first, seconds));
  const largestMagnitude = Math.max(...ranked.map((hero) => Math.abs(powerAt(hero, seconds))));

  const items = ranked.map((hero) => {
    const power = powerAt(hero, seconds);
    const pickIndex = state.pickedHeroes.indexOf(hero);
    const halfWidthPercent = (Math.abs(power) / largestMagnitude) * 50;

    const bar = document.createElement("span");
    bar.className = "bar";
    bar.style.width = `${halfWidthPercent}%`;
    bar.style.left = power >= 0 ? "50%" : `${50 - halfWidthPercent}%`;
    if (pickIndex >= 0) bar.style.background = PICK_COLORS[pickIndex];

    const track = document.createElement("span");
    track.className = "bar-track";
    track.append(bar);

    const name = document.createElement("span");
    name.textContent = hero.name;
    const value = document.createElement("span");
    value.className = "ranking-value";
    value.textContent = formatPoints(power);

    const button = document.createElement("button");
    button.dataset.heroId = hero.id;
    button.setAttribute("aria-pressed", String(pickIndex >= 0));
    button.append(name, track, value);

    const item = document.createElement("li");
    item.append(button);
    return item;
  });
  document.getElementById("ranking").replaceChildren(...items);
}

// ---------- Summary ----------

function renderFinding() {
  const lateHero = strongestHeroAt(CHART_END_SECONDS);
  const earlyHero = strongestHeroAt(EARLY_GAME_SECONDS);
  const finding = document.getElementById("finding");
  const late = document.createElement("strong");
  late.textContent = lateHero.name;
  const early = document.createElement("strong");
  early.textContent = earlyHero.name;
  finding.replaceChildren(
    late, ` scales hardest: ${formatPoints(powerAt(lateHero, CHART_END_SECONDS))} points by 60 minutes. `,
    early, ` is strongest early: ${formatPoints(powerAt(earlyHero, EARLY_GAME_SECONDS))} points at 15 minutes.`,
  );
}

// ---------- Start ----------

function heroById(heroId) {
  return state.heroes.find((hero) => hero.id === heroId);
}

function bindEvents() {
  chartSvg.addEventListener("pointermove", showTooltip);
  chartSvg.addEventListener("pointerleave", hideTooltip);

  document.getElementById("picked-heroes").addEventListener("click", (event) => {
    const button = event.target.closest("[data-hero-id]");
    if (button) togglePickedHero(heroById(button.dataset.heroId));
  });

  document.getElementById("ranking").addEventListener("click", (event) => {
    const button = event.target.closest("[data-hero-id]");
    if (button) togglePickedHero(heroById(button.dataset.heroId));
  });

  document.getElementById("hero-select").addEventListener("change", (event) => {
    const hero = heroById(event.target.value);
    if (hero && !state.pickedHeroes.includes(hero)) togglePickedHero(hero);
    event.target.value = "";
  });

  document.getElementById("minute-select").addEventListener("change", (event) => {
    state.rankingSeconds = Number(event.target.value);
    renderRanking();
  });

  const chartResizeObserver = new ResizeObserver(drawChart);
  chartResizeObserver.observe(chartSvg);
}

function fillSelects() {
  const heroSelect = document.getElementById("hero-select");
  for (const hero of [...state.heroes].sort((first, second) => first.name.localeCompare(second.name))) {
    heroSelect.append(new Option(hero.name, hero.id));
  }
  const minuteSelect = document.getElementById("minute-select");
  for (const seconds of snapshotTimes()) {
    minuteSelect.append(new Option(formatMinutes(seconds), seconds, false, seconds === state.rankingSeconds));
  }
}

async function start() {
  try {
    const response = await fetch("power_curves.csv");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.heroes = parseCurves(await response.text());
  } catch (error) {
    document.getElementById("finding").textContent = `Could not load power_curves.csv (${error.message}). Serve this folder over HTTP rather than opening the file directly.`;
    return;
  }

  // Start with the top late-game hero, the top early-game hero and the weakest late-game hero.
  const byLatePower = [...state.heroes].sort((first, second) => powerAt(second, CHART_END_SECONDS) - powerAt(first, CHART_END_SECONDS));
  state.pickedHeroes = [...new Set([byLatePower[0], strongestHeroAt(EARLY_GAME_SECONDS), byLatePower.at(-1)])];

  fillSelects();
  renderFinding();
  renderPickedHeroes();
  renderRanking();
  bindEvents();
}

start();
