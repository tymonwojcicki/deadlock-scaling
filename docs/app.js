// Hero scaling page: loads power_curves.csv and draws the comparison chart and the ranking.
"use strict";

const CHART_END_SECONDS = 3600; // past 60 minutes some heroes have fewer than 500 matches
const EARLY_INTERVAL_END_SECONDS = 720; // minutes 9–12
const MID_INTERVAL_END_SECONDS = 2400; // minutes 35–40
const LATE_INTERVAL_END_SECONDS = 3600; // minutes 55–60
const MAX_PICKED_HEROES = 3;
const PICK_COLORS = ["var(--sapphire)", "var(--amber)", "var(--soul)"];
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

// Strength answers "who do I want on my team during these minutes"; power is the running total of strength.
const CHART_MODES = {
  strength: {
    valueOf: (point) => strengthOf(point),
    standardErrorOf: (point) => strengthStandardErrorOf(point),
    // plotted at the middle of the interval it describes
    secondsOf: (point) => (point.intervalStartSeconds + point.seconds) / 2,
    format: (fraction) => formatPoints(fraction, 2),
    caption:
      "Strength: how much more the team's chance to win rises per minute during that interval than an average hero's team's, " +
      "in percentage points per minute, at equal game state. Shaded bands: 95% intervals.",
  },
  adjusted: {
    valueOf: (point) => adjustedStrengthOf(point),
    // ignores the small uncertainty of the hero's own average
    standardErrorOf: (point) => strengthStandardErrorOf(point),
    secondsOf: (point) => (point.intervalStartSeconds + point.seconds) / 2,
    format: (fraction) => formatPoints(fraction, 2),
    caption:
      "Win rate adjusted: strength minus the hero's own average strength over the first 60 minutes, in percentage points per minute. " +
      "Above zero, the hero is stronger than it usually is; it shows when a hero peaks, not how good it is overall. " +
      "Shaded bands: 95% intervals.",
  },
  power: {
    valueOf: (point) => point.power,
    standardErrorOf: (point) => point.standardError,
    secondsOf: (point) => point.seconds,
    format: (fraction) => formatPoints(fraction, 1),
    caption:
      "Running total: change in the team's chance to win since the start of the match, in percentage points. " +
      "Shaded bands: 95% intervals.",
  },
  adjustedPower: {
    valueOf: (point) => point.adjustedPower,
    standardErrorOf: (point) => point.adjustedPowerStandardError,
    secondsOf: (point) => point.seconds,
    format: (fraction) => formatPoints(fraction, 1),
    caption:
      "Running total, win rate adjusted: the running total with the hero's overall level removed, so every line starts and " +
      "ends at zero. Rising sections are where the hero is stronger than its own average over the first 60 minutes, " +
      "falling sections where it is weaker. Percentage points. Shaded bands: 95% intervals.",
  },
};

const STRENGTH_MODES = new Set(["strength", "adjusted"]);
const ADJUSTED_MODES = new Set(["adjusted", "adjustedPower"]);
const SMOOTHING_NOTES = {
  off: "",
  noise: " Smoothed for noise only: each point is pulled toward its neighbours in proportion to its uncertainty, so precise points barely move.",
  readable: " Heavily smoothed for readability: each curve is reduced to about four degrees of freedom, so short power spikes are flattened.",
};
// "Heavy" smoothing keeps about this many effective parameters per curve: enough for a rise and a fall, no zigzag.
const READABLE_EFFECTIVE_PARAMETER_COUNT = 4;
const MAX_SUGGESTIONS = 8;

const state = {
  heroes: [],
  pickedHeroes: [],
  chartMode: "adjustedPower",
  smoothing: "noise", // off, noise or readable
  showOtherHeroes: true,
  rankingSeconds: MID_INTERVAL_END_SECONDS,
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
      heroesById.set(row.hero_id, { id: row.hero_id, name: row.hero_name, points: [] });
    }
    heroesById.get(row.hero_id).points.push({
      seconds,
      averageChange: Number(row.average_win_probability_change),
      power: Number(row.power),
      standardError: Number(row.power_standard_error),
      games: Number(row.games),
    });
  }

  const heroes = [...heroesById.values()];
  for (const hero of heroes) {
    hero.points.sort((first, second) => first.seconds - second.seconds);
    addIntervalStrength(hero.points);
    addWinRateAdjustment(hero.points);
  }
  addSmoothedStrength(heroes);
  return heroes;
}

// Intervals are 3 minutes long up to minute 15 and 5 minutes after, so changes are divided by the interval's length.
function addIntervalStrength(points) {
  let previousSeconds = 0;
  let previousPowerVariance = 0;
  for (const point of points) {
    const intervalMinutes = (point.seconds - previousSeconds) / 60;
    const powerVariance = point.standardError ** 2;
    point.intervalStartSeconds = previousSeconds;
    point.strength = point.averageChange / intervalMinutes;
    // The power's variance is the running sum of interval variances, so one interval's variance is the difference.
    point.strengthStandardError = Math.sqrt(Math.max(0, powerVariance - previousPowerVariance)) / intervalMinutes;
    previousSeconds = point.seconds;
    previousPowerVariance = powerVariance;
  }
}

// Removes the hero's overall level: its average strength over the charted minutes, 0 to 60.
// The adjusted running total then starts and ends at zero, and only its shape in between carries information.
// (Averaging over minutes actually played instead pins every curve near the average match length, mid-chart.)
function addWinRateAdjustment(points) {
  const lastPoint = points.at(-1);
  const chartedMinutes = lastPoint.seconds / 60;
  const averageStrength = lastPoint.power / chartedMinutes;
  const lastPowerVariance = lastPoint.standardError ** 2;
  for (const point of points) {
    const shareOfChart = point.seconds / lastPoint.seconds;
    point.averageStrength = averageStrength;
    point.adjustedPower = point.power - averageStrength * (point.seconds / 60);
    // Running-total increments are independent, so Cov(power(t), power(end)) = Var(power(t)): a bridge pinned at both ends.
    const adjustedPowerVariance = point.standardError ** 2 * (1 - 2 * shareOfChart) + shareOfChart ** 2 * lastPowerVariance;
    point.adjustedPowerStandardError = Math.sqrt(Math.max(0, adjustedPowerVariance));
  }
}

function strengthOf(point) {
  if (state.smoothing === "noise") return point.noiseSmoothedStrength;
  if (state.smoothing === "readable") return point.readableStrength;
  return point.strength;
}

function strengthStandardErrorOf(point) {
  if (state.smoothing === "noise") return point.noiseSmoothedStrengthStandardError;
  if (state.smoothing === "readable") return point.readableStrengthStandardError;
  return point.strengthStandardError;
}

function adjustedStrengthOf(point) {
  return strengthOf(point) - point.averageStrength;
}

// The ranking shows win rate adjusted strength while the chart shows an adjusted view, and plain strength otherwise.
function rankingValueOf(point) {
  return ADJUSTED_MODES.has(state.chartMode) ? adjustedStrengthOf(point) : strengthOf(point);
}

// ---------- Smoothing ----------
// Weighted Whittaker smoother: minimizes sum((raw - smooth)^2 / standardError^2) + penalty * sum(curvature^2).
// Precise points stay close to their raw value; noisy late points are pulled toward their neighbours.
// One penalty for all heroes, chosen by the unbiased risk estimate (UBRE / Mallows' Cp), which uses the known standard
// errors; generalized cross-validation is degenerate here because a curve with 14 points can be fit exactly.
// So no smoothing width is hand-picked: the curves are smoothed only as far as their sampling noise justifies.

const SMOOTHING_PENALTY_CANDIDATES = Array.from({ length: 57 }, (_, index) => 10 ** (index / 4)); // 1 to 1e14
const SMALLEST_STANDARD_ERROR = 1e-6; // guards against a zero variance difference

function invertMatrix(matrix) {
  const size = matrix.length;
  const augmented = matrix.map((row, rowIndex) => [...row, ...Array.from({ length: size }, (_, column) => (column === rowIndex ? 1 : 0))]);
  for (let pivotIndex = 0; pivotIndex < size; pivotIndex += 1) {
    let bestRow = pivotIndex;
    for (let row = pivotIndex + 1; row < size; row += 1) {
      if (Math.abs(augmented[row][pivotIndex]) > Math.abs(augmented[bestRow][pivotIndex])) bestRow = row;
    }
    [augmented[pivotIndex], augmented[bestRow]] = [augmented[bestRow], augmented[pivotIndex]];
    const pivot = augmented[pivotIndex][pivotIndex];
    for (let column = 0; column < 2 * size; column += 1) augmented[pivotIndex][column] /= pivot;
    for (let row = 0; row < size; row += 1) {
      if (row === pivotIndex) continue;
      const factor = augmented[row][pivotIndex];
      if (factor === 0) continue;
      for (let column = 0; column < 2 * size; column += 1) augmented[row][column] -= factor * augmented[pivotIndex][column];
    }
  }
  return augmented.map((row) => row.slice(size));
}

// Curvature penalty for unevenly spaced points: (D^T D) where each row of D is a second divided difference.
function curvaturePenaltyMatrix(positions) {
  const size = positions.length;
  const penalty = Array.from({ length: size }, () => new Array(size).fill(0));
  for (let middle = 1; middle < size - 1; middle += 1) {
    const leftGap = positions[middle] - positions[middle - 1];
    const rightGap = positions[middle + 1] - positions[middle];
    const scale = 2 / (leftGap + rightGap);
    const coefficients = new Map([
      [middle - 1, scale / leftGap],
      [middle, -scale * (1 / leftGap + 1 / rightGap)],
      [middle + 1, scale / rightGap],
    ]);
    for (const [firstIndex, firstCoefficient] of coefficients) {
      for (const [secondIndex, secondCoefficient] of coefficients) penalty[firstIndex][secondIndex] += firstCoefficient * secondCoefficient;
    }
  }
  return penalty;
}

function smoothCurve(rawValues, standardErrors, curvaturePenalty, penaltyWeight) {
  const size = rawValues.length;
  const weights = standardErrors.map((standardError) => 1 / Math.max(standardError, SMALLEST_STANDARD_ERROR) ** 2);
  const system = curvaturePenalty.map((row, rowIndex) => row.map((value, column) => penaltyWeight * value + (rowIndex === column ? weights[rowIndex] : 0)));
  const systemInverse = invertMatrix(system);
  const smoothedValues = systemInverse.map((row) => row.reduce((sum, value, column) => sum + value * weights[column] * rawValues[column], 0));
  // Var(smooth) = M^-1 W M^-1 for M = W + penalty, because the raw values have variance W^-1.
  const smoothedStandardErrors = systemInverse.map((row) => Math.sqrt(row.reduce((sum, value, column) => sum + value * value * weights[column], 0)));
  const effectiveParameterCount = systemInverse.reduce((sum, row, index) => sum + row[index] * weights[index], 0);
  const weightedResidualSum = rawValues.reduce((sum, value, index) => sum + weights[index] * (value - smoothedValues[index]) ** 2, 0);
  const unbiasedRiskEstimate = weightedResidualSum - size + 2 * effectiveParameterCount;
  return { smoothedValues, smoothedStandardErrors, unbiasedRiskEstimate, effectiveParameterCount };
}

function addSmoothedStrength(heroes) {
  const positions = heroes[0].points.map((point) => (point.intervalStartSeconds + point.seconds) / 120);
  const curvaturePenalty = curvaturePenaltyMatrix(positions);
  const smoothHero = (hero, penaltyWeight) => smoothCurve(
    hero.points.map((point) => point.strength), hero.points.map((point) => point.strengthStandardError), curvaturePenalty, penaltyWeight);

  const fits = SMOOTHING_PENALTY_CANDIDATES.map((penaltyWeight) => ({
    penaltyWeight,
    heroFits: heroes.map((hero) => smoothHero(hero, penaltyWeight)),
  }));
  const totalRisk = (fit) => fit.heroFits.reduce((sum, heroFit) => sum + heroFit.unbiasedRiskEstimate, 0);
  const readabilityGap = (fit) =>
    Math.abs(fit.heroFits.reduce((sum, heroFit) => sum + heroFit.effectiveParameterCount, 0) / heroes.length - READABLE_EFFECTIVE_PARAMETER_COUNT);
  const noiseFit = fits.reduce((best, fit) => (totalRisk(fit) < totalRisk(best) ? fit : best));
  const readableFit = fits.reduce((best, fit) => (readabilityGap(fit) < readabilityGap(best) ? fit : best));

  heroes.forEach((hero, heroIndex) => {
    hero.points.forEach((point, index) => {
      point.noiseSmoothedStrength = noiseFit.heroFits[heroIndex].smoothedValues[index];
      point.noiseSmoothedStrengthStandardError = noiseFit.heroFits[heroIndex].smoothedStandardErrors[index];
      point.readableStrength = readableFit.heroFits[heroIndex].smoothedValues[index];
      point.readableStrengthStandardError = readableFit.heroFits[heroIndex].smoothedStandardErrors[index];
    });
  });
  console.info(
    `smoothing penalties: noise ${noiseFit.penaltyWeight.toExponential(1)}, readable ${readableFit.penaltyWeight.toExponential(1)}`);
}

function pointAt(hero, seconds) {
  return hero.points.find((point) => point.seconds === seconds);
}

function strengthAt(hero, seconds) {
  const point = pointAt(hero, seconds);
  return point ? strengthOf(point) : NaN;
}

function heroesByStrengthAt(seconds) {
  return [...state.heroes].sort((first, second) => strengthAt(second, seconds) - strengthAt(first, seconds));
}

function snapshotTimes() {
  return state.heroes[0].points.map((point) => point.seconds);
}

// Every match starts at even odds, so the running total starts at zero.
function chartPoints(hero) {
  if (STRENGTH_MODES.has(state.chartMode)) return hero.points;
  return [{ seconds: 0, power: 0, adjustedPower: 0, standardError: 0, adjustedPowerStandardError: 0 }, ...hero.points];
}

// ---------- Formatting ----------

function formatPoints(fraction, decimals) {
  const sign = fraction >= 0 ? "+" : "−";
  return `${sign}${Math.abs(fraction * 100).toFixed(decimals)}`;
}

function formatMinutes(seconds) {
  return `${Math.round(seconds / 60)} min`;
}

function formatInterval(endSeconds) {
  const point = pointAt(state.heroes[0], endSeconds);
  return `${Math.round(point.intervalStartSeconds / 60)}–${Math.round(endSeconds / 60)} min`;
}

// A step of 1, 2 or 5 times a power of ten that gives about six grid lines.
function niceGridStep(range) {
  const roughStep = range / 6;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  return [1, 2, 5, 10].map((factor) => factor * magnitude).find((step) => step >= roughStep);
}

// ---------- SVG helpers ----------

function svgElement(tagName, attributes = {}, textContent = null) {
  const element = document.createElementNS(SVG_NAMESPACE, tagName);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (textContent !== null) element.textContent = textContent;
  return element;
}

function linePath(points, scaleX, scaleY, valueOf) {
  const { secondsOf } = CHART_MODES[state.chartMode];
  return points
    .map((point, index) => `${index === 0 ? "M" : "L"}${scaleX(secondsOf(point)).toFixed(1)},${scaleY(valueOf(point)).toFixed(1)}`)
    .join("");
}

function confidenceBandPath(points, scaleX, scaleY) {
  const { valueOf, standardErrorOf } = CHART_MODES[state.chartMode];
  const upper = linePath(points, scaleX, scaleY, (point) => valueOf(point) + 1.96 * standardErrorOf(point));
  const lower = linePath([...points].reverse(), scaleX, scaleY, (point) => valueOf(point) - 1.96 * standardErrorOf(point));
  return `${upper}${lower.replace("M", "L")}Z`;
}

// ---------- Main chart ----------

const chartSvg = document.getElementById("chart-svg");
const tooltip = document.getElementById("tooltip");
let chartGeometry = null;

function drawChart() {
  const mode = CHART_MODES[state.chartMode];
  const width = chartSvg.clientWidth;
  const height = chartSvg.clientHeight;
  const isNarrow = width < 520;
  const margin = { top: 12, right: isNarrow ? 12 : 120, bottom: 32, left: 52 };

  // Scale to the drawn lines, so hiding the other heroes zooms in on the picked ones.
  const scaledHeroes = visibleHeroes().length > 0 ? visibleHeroes() : state.heroes;
  const allValues = scaledHeroes.flatMap((hero) => chartPoints(hero).map(mode.valueOf));
  const padding = (Math.max(...allValues) - Math.min(...allValues)) * 0.05;
  const lowest = Math.min(...allValues) - padding;
  const highest = Math.max(...allValues) + padding;
  const scaleX = (seconds) => margin.left + (seconds / CHART_END_SECONDS) * (width - margin.left - margin.right);
  const scaleY = (value) => margin.top + ((highest - value) / (highest - lowest)) * (height - margin.top - margin.bottom);
  chartGeometry = { scaleX, scaleY };

  chartSvg.replaceChildren();

  const gridStep = niceGridStep(highest - lowest);
  // integer steps avoid floating-point drift in the grid values
  for (let stepIndex = Math.ceil(lowest / gridStep); stepIndex * gridStep <= highest; stepIndex += 1) {
    const value = stepIndex * gridStep;
    const isZero = stepIndex === 0;
    chartSvg.append(
      svgElement("line", {
        x1: margin.left, x2: width - margin.right, y1: scaleY(value), y2: scaleY(value),
        stroke: isZero ? "var(--other-heroes)" : "var(--rule)",
        "stroke-width": isZero ? 1.5 : 1,
      }),
      svgElement("text", { x: margin.left - 8, y: scaleY(value) + 5, "text-anchor": "end" }, isZero ? "0" : mode.format(value)),
    );
  }

  const minuteStep = isNarrow ? 1200 : 600;
  for (let seconds = 0; seconds <= CHART_END_SECONDS; seconds += minuteStep) {
    chartSvg.append(svgElement("text", { x: scaleX(seconds), y: height - 8, "text-anchor": "middle" }, formatMinutes(seconds)));
  }

  for (const hero of visibleHeroes()) {
    if (state.pickedHeroes.includes(hero)) continue;
    chartSvg.append(svgElement("path", { d: linePath(chartPoints(hero), scaleX, scaleY, mode.valueOf), class: "other-hero-line" }));
  }

  state.pickedHeroes.forEach((hero, index) => {
    const color = PICK_COLORS[index];
    const points = chartPoints(hero);
    chartSvg.append(
      svgElement("path", { d: confidenceBandPath(points, scaleX, scaleY), fill: color, opacity: 0.15 }),
      svgElement("path", {
        d: linePath(points, scaleX, scaleY, mode.valueOf), fill: "none", stroke: color, "stroke-width": 2.5, "stroke-linejoin": "round",
      }),
    );
  });
  if (!isNarrow) drawLineLabels(mode, scaleX, scaleY);

  chartSvg.append(
    svgElement("line", { id: "crosshair", y1: margin.top, y2: height - margin.bottom, stroke: "var(--ink-soft)", "stroke-dasharray": "3 3", visibility: "hidden" }),
    svgElement("path", { id: "hovered-line", fill: "none", stroke: "var(--ink)", "stroke-width": 1.5, visibility: "hidden" }),
  );
  document.getElementById("chart-caption").textContent =
    mode.caption + (STRENGTH_MODES.has(state.chartMode) ? SMOOTHING_NOTES[state.smoothing] : "");
  document.getElementById("smoothing-select").disabled = !STRENGTH_MODES.has(state.chartMode);
}

// The heroes drawn on the chart, and so the ones hovering can reach.
function visibleHeroes() {
  return state.showOtherHeroes ? state.heroes : state.pickedHeroes;
}

const MINIMUM_LABEL_GAP_PIXELS = 18;

// Names at the end of the picked lines, pushed apart vertically when lines end close together.
function drawLineLabels(mode, scaleX, scaleY) {
  const labels = state.pickedHeroes
    .map((hero) => {
      const lastPoint = chartPoints(hero).at(-1);
      return { name: hero.name, x: scaleX(mode.secondsOf(lastPoint)) + 8, y: scaleY(mode.valueOf(lastPoint)) + 5 };
    })
    .sort((first, second) => first.y - second.y);
  labels.forEach((label, index) => {
    if (index > 0) label.y = Math.max(label.y, labels[index - 1].y + MINIMUM_LABEL_GAP_PIXELS);
  });
  for (const label of labels) chartSvg.append(svgElement("text", { x: label.x, y: label.y, class: "line-label" }, label.name));
}

function tooltipRow(hero, color, point) {
  const mode = CHART_MODES[state.chartMode];
  const row = document.createElement("div");
  row.className = "tooltip-row";
  const swatch = document.createElement("span");
  swatch.className = "swatch";
  swatch.style.background = color;
  const name = document.createElement("span");
  name.textContent = hero.name;
  const value = document.createElement("b");
  value.textContent = `${mode.format(mode.valueOf(point))} ± ${mode.format(1.96 * mode.standardErrorOf(point)).slice(1)}`;
  row.append(swatch, name, value);
  return row;
}

function showTooltip(event) {
  if (!chartGeometry) return;
  const mode = CHART_MODES[state.chartMode];
  const bounds = chartSvg.getBoundingClientRect();
  const pointerX = event.clientX - bounds.left;
  const pointerY = event.clientY - bounds.top;
  const { scaleX, scaleY } = chartGeometry;

  // Every hero has the same snapshot grid, so the nearest point's index is the same for all of them.
  const distanceToPointer = (point) => Math.abs(scaleX(mode.secondsOf(point)) - pointerX);
  const referencePoints = chartPoints(state.heroes[0]);
  const pointIndex = referencePoints.reduce(
    (closestIndex, point, index) => (distanceToPointer(point) < distanceToPointer(referencePoints[closestIndex]) ? index : closestIndex), 0);
  const pointOf = (hero) => chartPoints(hero)[pointIndex];
  if (visibleHeroes().length === 0) return;
  const nearestHero = visibleHeroes().reduce((closest, hero) =>
    Math.abs(scaleY(mode.valueOf(pointOf(hero))) - pointerY) < Math.abs(scaleY(mode.valueOf(pointOf(closest))) - pointerY) ? hero : closest);

  const crosshairX = scaleX(mode.secondsOf(referencePoints[pointIndex]));
  const crosshair = document.getElementById("crosshair");
  crosshair.setAttribute("x1", crosshairX);
  crosshair.setAttribute("x2", crosshairX);
  crosshair.setAttribute("visibility", "visible");

  const nearestIsPicked = state.pickedHeroes.includes(nearestHero);
  const hoveredLine = document.getElementById("hovered-line");
  hoveredLine.setAttribute("d", linePath(chartPoints(nearestHero), scaleX, scaleY, mode.valueOf));
  hoveredLine.setAttribute("visibility", nearestIsPicked ? "hidden" : "visible");

  const referencePoint = referencePoints[pointIndex];
  const heading = document.createElement("div");
  heading.textContent = STRENGTH_MODES.has(state.chartMode) ? formatInterval(referencePoint.seconds) : formatMinutes(referencePoint.seconds);
  heading.style.fontWeight = "600";
  const rows = state.pickedHeroes.map((hero, index) => tooltipRow(hero, PICK_COLORS[index], pointOf(hero)));
  if (!nearestIsPicked) rows.push(tooltipRow(nearestHero, "var(--ink)", pointOf(nearestHero)));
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

// ---------- Hero search ----------
// A combobox: type to filter heroes, pick with a tap, a click, or the arrow keys and Enter.

const heroSearchInput = document.getElementById("hero-search-input");
const heroSuggestionList = document.getElementById("hero-suggestions");
const heroSearch = { suggestions: [], activeIndex: -1 };

// Names that start with the query first, then names with a word that starts with it, then any other match.
function matchingHeroes(query) {
  const normalizedQuery = query.trim().toLowerCase();
  const unpicked = state.heroes
    .filter((hero) => !state.pickedHeroes.includes(hero))
    .sort((first, second) => first.name.localeCompare(second.name));
  if (!normalizedQuery) return unpicked;
  const matchQuality = (hero) => {
    const name = hero.name.toLowerCase();
    if (name.startsWith(normalizedQuery)) return 0;
    if (name.split(/[^a-z]+/).some((word) => word.startsWith(normalizedQuery))) return 1;
    return name.includes(normalizedQuery) ? 2 : null;
  };
  return unpicked
    .map((hero) => ({ hero, quality: matchQuality(hero) }))
    .filter(({ quality }) => quality !== null)
    .sort((first, second) => first.quality - second.quality)
    .map(({ hero }) => hero);
}

// The hero's name with the typed part in bold.
function highlightedName(name, query) {
  const matchStart = name.toLowerCase().indexOf(query.trim().toLowerCase());
  if (!query.trim() || matchStart < 0) return [name];
  const matchEnd = matchStart + query.trim().length;
  const matchedPart = document.createElement("strong");
  matchedPart.textContent = name.slice(matchStart, matchEnd);
  return [name.slice(0, matchStart), matchedPart, name.slice(matchEnd)];
}

function renderHeroSuggestions() {
  const query = heroSearchInput.value;
  heroSearch.suggestions = matchingHeroes(query).slice(0, MAX_SUGGESTIONS);
  heroSearch.activeIndex = query.trim() && heroSearch.suggestions.length > 0 ? 0 : -1;

  const options = heroSearch.suggestions.map((hero, index) => {
    const option = document.createElement("li");
    option.id = `hero-suggestion-${hero.id}`;
    option.setAttribute("role", "option");
    option.dataset.heroId = hero.id;
    option.setAttribute("aria-selected", String(index === heroSearch.activeIndex));
    option.append(...highlightedName(hero.name, query));
    return option;
  });
  if (options.length === 0) {
    const emptyMessage = document.createElement("li");
    emptyMessage.className = "no-suggestions";
    emptyMessage.textContent = `No hero matches "${query.trim()}"`;
    options.push(emptyMessage);
  }
  heroSuggestionList.replaceChildren(...options);
  setSuggestionsOpen(true);
  markActiveSuggestion();
}

function setSuggestionsOpen(isOpen) {
  heroSuggestionList.hidden = !isOpen;
  heroSearchInput.setAttribute("aria-expanded", String(isOpen));
  if (!isOpen) heroSearchInput.removeAttribute("aria-activedescendant");
}

function markActiveSuggestion() {
  const options = [...heroSuggestionList.querySelectorAll("[role=option]")];
  options.forEach((option, index) => option.setAttribute("aria-selected", String(index === heroSearch.activeIndex)));
  const activeOption = options[heroSearch.activeIndex];
  if (activeOption) {
    heroSearchInput.setAttribute("aria-activedescendant", activeOption.id);
    activeOption.scrollIntoView({ block: "nearest" });
  } else {
    heroSearchInput.removeAttribute("aria-activedescendant");
  }
}

function chooseHero(hero) {
  togglePickedHero(hero);
  heroSearchInput.value = "";
  setSuggestionsOpen(false);
}

function bindHeroSearch() {
  heroSearchInput.addEventListener("input", renderHeroSuggestions);
  heroSearchInput.addEventListener("focus", renderHeroSuggestions);
  heroSearchInput.addEventListener("blur", () => setSuggestionsOpen(false));

  heroSearchInput.addEventListener("keydown", (event) => {
    const suggestionCount = heroSearch.suggestions.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (heroSuggestionList.hidden) renderHeroSuggestions();
      if (suggestionCount === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      heroSearch.activeIndex = (heroSearch.activeIndex + step + suggestionCount) % suggestionCount;
      markActiveSuggestion();
    } else if (event.key === "Enter") {
      const activeHero = heroSearch.suggestions[heroSearch.activeIndex];
      if (activeHero) {
        event.preventDefault();
        chooseHero(activeHero);
      }
    } else if (event.key === "Escape") {
      if (heroSuggestionList.hidden) heroSearchInput.value = "";
      setSuggestionsOpen(false);
    }
  });

  // pointerdown, not click, so the choice lands before the input's blur closes the list
  heroSuggestionList.addEventListener("pointerdown", (event) => {
    const option = event.target.closest("[role=option]");
    if (!option) return;
    event.preventDefault();
    chooseHero(heroById(option.dataset.heroId));
  });
}

// ---------- Ranking ----------

function renderRanking() {
  const seconds = state.rankingSeconds;
  const ranked = [...state.heroes].sort((first, second) => rankingValueOf(pointAt(second, seconds)) - rankingValueOf(pointAt(first, seconds)));
  const largestMagnitude = Math.max(...ranked.map((hero) => Math.abs(rankingValueOf(pointAt(hero, seconds)))));

  const items = ranked.map((hero) => {
    const point = pointAt(hero, seconds);
    const pickIndex = state.pickedHeroes.indexOf(hero);
    const rankingValue = rankingValueOf(point);
    const halfWidthPercent = (Math.abs(rankingValue) / largestMagnitude) * 50;

    const bar = document.createElement("span");
    bar.className = "bar";
    bar.style.width = `${halfWidthPercent}%`;
    bar.style.left = rankingValue >= 0 ? "50%" : `${50 - halfWidthPercent}%`;
    if (pickIndex >= 0) bar.style.background = PICK_COLORS[pickIndex];

    const track = document.createElement("span");
    track.className = "bar-track";
    track.append(bar);

    const name = document.createElement("span");
    name.textContent = hero.name;
    const value = document.createElement("span");
    value.className = "ranking-value";
    value.textContent = formatPoints(rankingValue, 2);
    value.title = `95% interval ± ${(1.96 * strengthStandardErrorOf(point) * 100).toFixed(2)}, ${point.games.toLocaleString()} matches`;

    const button = document.createElement("button");
    button.dataset.heroId = hero.id;
    button.setAttribute("aria-pressed", String(pickIndex >= 0));
    button.append(name, track, value);

    const item = document.createElement("li");
    item.append(button);
    return item;
  });
  document.getElementById("ranking").replaceChildren(...items);

  const typicalUncertainty = ranked.map((hero) => 1.96 * strengthStandardErrorOf(pointAt(hero, seconds))).sort((first, second) => first - second)[Math.floor(ranked.length / 2)];
  document.getElementById("ranking-description").textContent = ADJUSTED_MODES.has(state.chartMode)
    ? "Win rate adjusted strength in the chosen interval: how much stronger than its own average each hero is, percentage points per minute. Select a hero to add it to the chart."
    : "Strength in the chosen interval, percentage points per minute. Select a hero to add it to the chart.";
  document.getElementById("ranking-uncertainty").textContent =
    `Typical 95% interval at ${formatInterval(seconds)}: ± ${(typicalUncertainty * 100).toFixed(2)}. ` +
    "Heroes closer together than that are not reliably different. Hover over a value for its interval and match count.";
}

// ---------- Summary ----------

function renderFinding() {
  const finding = document.getElementById("finding");
  const parts = ["Strongest hero to have on your team, at equal game state: "];
  [EARLY_INTERVAL_END_SECONDS, MID_INTERVAL_END_SECONDS, LATE_INTERVAL_END_SECONDS].forEach((seconds, index) => {
    const strongest = heroesByStrengthAt(seconds)[0];
    const heroName = document.createElement("strong");
    heroName.textContent = strongest.name;
    parts.push(index === 0 ? "" : ", ", `${formatInterval(seconds)} `, heroName, ` (${formatPoints(strengthAt(strongest, seconds), 2)} per minute)`);
  });
  parts.push(".");
  finding.replaceChildren(...parts);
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

  bindHeroSearch();

  document.getElementById("chart-mode-select").addEventListener("change", (event) => {
    state.chartMode = event.target.value;
    hideTooltip();
    drawChart();
    renderRanking();
  });

  document.getElementById("other-heroes-checkbox").addEventListener("change", (event) => {
    state.showOtherHeroes = event.target.checked;
    hideTooltip();
    drawChart();
  });

  document.getElementById("smoothing-select").addEventListener("change", (event) => {
    state.smoothing = event.target.value;
    hideTooltip();
    drawChart();
    renderRanking();
    renderFinding();
  });

  document.getElementById("minute-select").addEventListener("change", (event) => {
    state.rankingSeconds = Number(event.target.value);
    renderRanking();
  });

  const chartResizeObserver = new ResizeObserver(drawChart);
  chartResizeObserver.observe(chartSvg);
}

function fillSelects() {
  const minuteSelect = document.getElementById("minute-select");
  for (const seconds of snapshotTimes()) {
    minuteSelect.append(new Option(formatInterval(seconds), seconds, false, seconds === state.rankingSeconds));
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

  // Start with the strongest mid-game hero, the strongest early-game hero and the weakest mid-game hero.
  const midGameRanking = heroesByStrengthAt(MID_INTERVAL_END_SECONDS);
  state.pickedHeroes = [...new Set([midGameRanking[0], heroesByStrengthAt(EARLY_INTERVAL_END_SECONDS)[0], midGameRanking.at(-1)])];

  fillSelects();
  renderFinding();
  renderPickedHeroes();
  renderRanking();
  bindEvents();
}

start();
