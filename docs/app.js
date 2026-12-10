// Front page: when each hero is at its strongest. Reads power_curves.csv, written by curves.py.
"use strict";

const CHART_END_SECONDS = 3600; // past 60 minutes some heroes have fewer than 500 matches
const PHASES = [
  { name: "Early", startSeconds: 0, endSeconds: 900 },
  { name: "Mid", startSeconds: 900, endSeconds: 2100 },
  { name: "Late", startSeconds: 2100, endSeconds: 3600 },
];
// Differences under 0.02 percentage points of win chance per minute are too small to matter in a match.
const MEANINGFUL_STRENGTH = 0.0002;
// Curves are smoothed to about this many effective parameters: enough for a rise and a fall, no zigzag.
const SMOOTHED_EFFECTIVE_PARAMETER_COUNT = 4;
const SMOOTHING_PENALTY_CANDIDATES = Array.from({ length: 57 }, (_, index) => 10 ** (index / 4)); // 1 to 1e14
const SMALLEST_STANDARD_ERROR = 1e-6; // guards against a zero variance difference
const COLOR_SCALE_QUANTILE = 0.95; // the strongest 5% of cells all get the fullest colour
const MAX_SUGGESTIONS = 8;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

const BASELINES = {
  self: {
    verdicts: { stronger: "Stronger than usual", same: "As usual", weaker: "Weaker than usual" },
    zeroLabel: "Its usual level",
    explanation: "Shows when each hero peaks, whether it is strong or weak overall.",
  },
  field: {
    verdicts: { stronger: "Stronger than most", same: "Average", weaker: "Weaker than most" },
    zeroLabel: "Average hero",
    explanation: "Shows whether a hero is a good pick at each point of the match.",
  },
};

const state = {
  heroes: [],
  selectedHero: null,
  baseline: "self",
  sortOrder: "peak",
  colorScaleMaximum: { self: 1, field: 1 },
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
      heroesById.set(row.hero_id, { id: row.hero_id, name: row.hero_name, slug: slugOf(row.hero_name), points: [] });
    }
    heroesById.get(row.hero_id).points.push({
      seconds,
      averageChange: Number(row.average_win_probability_change),
      powerStandardError: Number(row.power_standard_error),
    });
  }

  const heroes = [...heroesById.values()];
  for (const hero of heroes) {
    hero.points.sort((first, second) => first.seconds - second.seconds);
    addIntervalStrength(hero.points);
  }
  addSmoothedStrength(heroes);
  for (const hero of heroes) addUsualStrength(hero);
  return heroes;
}

function slugOf(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// Strength: the hero's average win chance change in an interval, per minute (intervals are 3 or 5 minutes long).
function addIntervalStrength(points) {
  let previousSeconds = 0;
  let previousPowerVariance = 0;
  for (const point of points) {
    const intervalMinutes = (point.seconds - previousSeconds) / 60;
    const powerVariance = point.powerStandardError ** 2;
    point.intervalStartSeconds = previousSeconds;
    point.middleSeconds = (previousSeconds + point.seconds) / 2;
    point.intervalMinutes = intervalMinutes;
    point.strength = point.averageChange / intervalMinutes;
    // The running total's variance is the sum of interval variances, so one interval's variance is the difference.
    point.strengthStandardError = Math.sqrt(Math.max(0, powerVariance - previousPowerVariance)) / intervalMinutes;
    previousSeconds = point.seconds;
    previousPowerVariance = powerVariance;
  }
}

// A hero's usual level: its smoothed strength averaged over the first 60 minutes.
function addUsualStrength(hero) {
  const weightedTotal = hero.points.reduce((sum, point) => sum + point.smoothedStrength * point.intervalMinutes, 0);
  hero.usualStrength = weightedTotal / (CHART_END_SECONDS / 60);
}

// ---------- Smoothing ----------
// Weighted Whittaker smoother: minimizes sum((raw - smooth)^2 / standardError^2) + penalty * sum(curvature^2).
// Precise points stay close to their raw value; noisy late points lean on their neighbours. One penalty for all
// heroes, set so each curve keeps about four effective parameters. Short spikes are flattened on purpose.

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

// Curvature penalty for unevenly spaced points: D^T D, where each row of D is a second divided difference.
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
  const weights = standardErrors.map((standardError) => 1 / Math.max(standardError, SMALLEST_STANDARD_ERROR) ** 2);
  const system = curvaturePenalty.map((row, rowIndex) => row.map((value, column) => penaltyWeight * value + (rowIndex === column ? weights[rowIndex] : 0)));
  const systemInverse = invertMatrix(system);
  const smoothedValues = systemInverse.map((row) => row.reduce((sum, value, column) => sum + value * weights[column] * rawValues[column], 0));
  // Var(smooth) = M^-1 W M^-1 for M = W + penalty, because the raw values have variance W^-1.
  const smoothedStandardErrors = systemInverse.map((row) => Math.sqrt(row.reduce((sum, value, column) => sum + value * value * weights[column], 0)));
  const effectiveParameterCount = systemInverse.reduce((sum, row, index) => sum + row[index] * weights[index], 0);
  return { smoothedValues, smoothedStandardErrors, effectiveParameterCount };
}

function addSmoothedStrength(heroes) {
  const positions = heroes[0].points.map((point) => point.middleSeconds / 60);
  const curvaturePenalty = curvaturePenaltyMatrix(positions);
  const fitAll = (penaltyWeight) => heroes.map((hero) => smoothCurve(
    hero.points.map((point) => point.strength), hero.points.map((point) => point.strengthStandardError), curvaturePenalty, penaltyWeight));
  const distanceFromTarget = (fits) =>
    Math.abs(fits.reduce((sum, fit) => sum + fit.effectiveParameterCount, 0) / fits.length - SMOOTHED_EFFECTIVE_PARAMETER_COUNT);

  const bestFits = SMOOTHING_PENALTY_CANDIDATES.map(fitAll)
    .reduce((best, fits) => (distanceFromTarget(fits) < distanceFromTarget(best) ? fits : best));
  heroes.forEach((hero, heroIndex) => {
    hero.points.forEach((point, index) => {
      point.smoothedStrength = bestFits[heroIndex].smoothedValues[index];
      point.smoothedStandardError = bestFits[heroIndex].smoothedStandardErrors[index];
    });
  });
}

// ---------- Measures ----------

function valueOf(hero, point, baseline = state.baseline) {
  return baseline === "self" ? point.smoothedStrength - hero.usualStrength : point.smoothedStrength;
}

function verdictKey(value, standardError) {
  if (Math.abs(value) < MEANINGFUL_STRENGTH || Math.abs(value) < 1.96 * standardError) return "same";
  return value > 0 ? "stronger" : "weaker";
}

function phaseSummary(hero, phase, baseline = state.baseline) {
  const points = hero.points.filter((point) => point.seconds > phase.startSeconds && point.seconds <= phase.endSeconds);
  const totalMinutes = points.reduce((sum, point) => sum + point.intervalMinutes, 0);
  const value = points.reduce((sum, point) => sum + valueOf(hero, point, baseline) * point.intervalMinutes, 0) / totalMinutes;
  // Averaging the standard errors overstates the uncertainty slightly, which keeps the verdicts cautious.
  const standardError = points.reduce((sum, point) => sum + point.smoothedStandardError * point.intervalMinutes, 0) / totalMinutes;
  return { value, verdict: verdictKey(value, standardError) };
}

// The peak is the same minute whichever baseline is chosen: the self baseline only shifts the whole curve.
function peakPoint(hero) {
  return hero.points.reduce((best, point) => (point.smoothedStrength > best.smoothedStrength ? point : best));
}

function hasClearPeak(hero) {
  return PHASES.some((phase) => phaseSummary(hero, phase, "self").verdict !== "same");
}

function peakSentence(hero) {
  const peak = peakPoint(hero);
  if (!hasClearPeak(hero)) return `${hero.name} is about as strong all game.`;
  if (peak === hero.points.at(-1)) return `${hero.name} keeps getting stronger up to the 60-minute mark.`;
  if (peak === hero.points[0]) return `${hero.name} is at its strongest right from the start, then fades.`;
  return `${hero.name} is at its strongest around minute ${Math.round(peak.middleSeconds / 60)}.`;
}

function peakLabel(hero) {
  if (!hasClearPeak(hero)) return "Even";
  const peak = peakPoint(hero);
  if (peak === hero.points[0]) return "Start";
  return peak === hero.points.at(-1) ? "60+" : `${Math.round(peak.middleSeconds / 60)} min`;
}

function computeColorScales() {
  for (const baseline of Object.keys(BASELINES)) {
    const magnitudes = state.heroes
      .flatMap((hero) => hero.points.map((point) => Math.abs(valueOf(hero, point, baseline))))
      .sort((first, second) => first - second);
    state.colorScaleMaximum[baseline] = magnitudes[Math.floor(magnitudes.length * COLOR_SCALE_QUANTILE)];
  }
}

// Mixes towards gold for stronger and slate blue for weaker, in proportion to the size of the value.
function colorFor(value, baseline = state.baseline) {
  const share = Math.min(1, Math.abs(value) / state.colorScaleMaximum[baseline]);
  const tone = value >= 0 ? "var(--stronger)" : "var(--weaker)";
  return `color-mix(in oklch, ${tone} ${Math.round(share * 100)}%, var(--usual))`;
}

// ---------- SVG helpers ----------

function svgElement(tagName, attributes = {}, textContent = null) {
  const element = document.createElementNS(SVG_NAMESPACE, tagName);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (textContent !== null) element.textContent = textContent;
  return element;
}

function pathThrough(coordinates) {
  return coordinates.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
}

// ---------- Selected hero ----------

const detailChartSvg = document.getElementById("detail-chart");

function renderHeroPanel() {
  const hero = state.selectedHero;
  document.getElementById("hero-verdict").textContent = peakSentence(hero);
  document.getElementById("baseline-explanation").textContent = BASELINES[state.baseline].explanation;
  renderPhaseVerdicts(hero);
  drawDetailChart();
}

function renderPhaseVerdicts(hero) {
  const rows = Object.entries({ self: "Compared with itself", field: "Compared with the average hero" }).map(([baseline, rowTitle]) => {
    const row = document.createElement("div");
    row.className = "phase-row";
    if (baseline === state.baseline) row.classList.add("is-current");
    const title = document.createElement("span");
    title.className = "phase-row-title";
    title.textContent = rowTitle;
    row.append(title);
    for (const phase of PHASES) {
      const { value, verdict } = phaseSummary(hero, phase, baseline);
      const cell = document.createElement("span");
      cell.className = `phase-cell is-${verdict}`;
      // Deep fills get their own text colour (see .phase-cell.is-deep); pale fills keep the page's text colour.
      const share = Math.abs(value) / state.colorScaleMaximum[baseline];
      if (verdict !== "same" && share > 0.5) cell.classList.add("is-deep");
      cell.style.background = verdict === "same" ? "var(--usual)" : colorFor(value, baseline);
      const phaseName = document.createElement("span");
      phaseName.className = "phase-name";
      phaseName.textContent = phase.name;
      const verdictText = document.createElement("span");
      verdictText.className = "phase-verdict";
      verdictText.textContent = BASELINES[baseline].verdicts[verdict];
      cell.append(phaseName, verdictText);
      row.append(cell);
    }
    return row;
  });
  document.getElementById("phase-verdicts").replaceChildren(...rows);
}

function drawDetailChart() {
  const hero = state.selectedHero;
  if (!hero) return;
  const width = detailChartSvg.clientWidth;
  const height = detailChartSvg.clientHeight;
  const isNarrow = width < 560;
  const margin = { top: 34, right: 12, bottom: 30, left: 12 };
  const values = hero.points.map((point) => valueOf(hero, point));
  const bandEdges = hero.points.flatMap((point, index) => [values[index] + 1.96 * point.smoothedStandardError, values[index] - 1.96 * point.smoothedStandardError]);
  // Symmetric around zero, and never tighter than the colour scale, so a flat hero looks flat.
  const verticalExtent = Math.max(state.colorScaleMaximum[state.baseline] * 1.25, ...bandEdges.map(Math.abs)) * 1.05;
  const scaleX = (seconds) => margin.left + (seconds / CHART_END_SECONDS) * (width - margin.left - margin.right);
  const scaleY = (value) => margin.top + ((verticalExtent - value) / (2 * verticalExtent)) * (height - margin.top - margin.bottom);
  const zeroY = scaleY(0);

  detailChartSvg.replaceChildren();
  drawPhaseBands(scaleX, margin, height);

  const clipAbove = svgElement("clipPath", { id: "above-usual" });
  clipAbove.append(svgElement("rect", { x: 0, y: 0, width, height: zeroY }));
  const clipBelow = svgElement("clipPath", { id: "below-usual" });
  clipBelow.append(svgElement("rect", { x: 0, y: zeroY, width, height: height - zeroY }));
  const definitions = svgElement("defs");
  definitions.append(clipAbove, clipBelow);
  detailChartSvg.append(definitions);

  const lineCoordinates = hero.points.map((point, index) => [scaleX(point.middleSeconds), scaleY(values[index])]);
  const areaPath = `${pathThrough(lineCoordinates)}L${lineCoordinates.at(-1)[0]},${zeroY}L${lineCoordinates[0][0]},${zeroY}Z`;
  const upperBand = hero.points.map((point, index) => [scaleX(point.middleSeconds), scaleY(values[index] + 1.96 * point.smoothedStandardError)]);
  const lowerBand = hero.points.map((point, index) => [scaleX(point.middleSeconds), scaleY(values[index] - 1.96 * point.smoothedStandardError)]).reverse();

  detailChartSvg.append(
    svgElement("path", { d: areaPath, class: "area-stronger", "clip-path": "url(#above-usual)" }),
    svgElement("path", { d: areaPath, class: "area-weaker", "clip-path": "url(#below-usual)" }),
    svgElement("path", { d: `${pathThrough(upperBand)}${pathThrough(lowerBand).replace("M", "L")}Z`, class: "likely-range" }),
    svgElement("line", { x1: margin.left, x2: width - margin.right, y1: zeroY, y2: zeroY, class: "usual-line" }),
    svgElement("path", { d: pathThrough(lineCoordinates), class: "hero-line" }),
  );

  const baseline = BASELINES[state.baseline];
  const labelX = margin.left + 6;
  detailChartSvg.append(
    svgElement("text", { x: labelX, y: margin.top + 16, class: "axis-label" }, baseline.verdicts.stronger),
    svgElement("text", { x: labelX, y: zeroY - 6, class: "axis-label" }, baseline.zeroLabel),
    svgElement("text", { x: labelX, y: height - margin.bottom - 8, class: "axis-label" }, baseline.verdicts.weaker),
  );

  const minuteStep = isNarrow ? 15 : 10;
  for (let minute = 0; minute <= 60; minute += minuteStep) {
    const anchor = minute === 0 ? "start" : minute === 60 ? "end" : "middle";
    detailChartSvg.append(svgElement("text", { x: scaleX(minute * 60), y: height - 8, "text-anchor": anchor, class: "tick-label" }, `${minute} min`));
  }

  if (hasClearPeak(hero)) {
    const peak = peakPoint(hero);
    const peakIndex = hero.points.indexOf(peak);
    detailChartSvg.append(svgElement("circle", { cx: scaleX(peak.middleSeconds), cy: scaleY(values[peakIndex]), r: 6, class: "peak-marker" }));
  }
}

function drawPhaseBands(scaleX, margin, height) {
  PHASES.forEach((phase, index) => {
    const left = scaleX(phase.startSeconds);
    const right = scaleX(phase.endSeconds);
    if (index % 2 === 1) {
      detailChartSvg.append(svgElement("rect", { x: left, y: margin.top - 26, width: right - left, height: height - margin.bottom - margin.top + 26, class: "phase-band" }));
    }
    detailChartSvg.append(svgElement("text", { x: (left + right) / 2, y: margin.top - 10, "text-anchor": "middle", class: "phase-label" }, `${phase.name} game`));
  });
}

function selectHero(hero, { scrollToPanel = false } = {}) {
  state.selectedHero = hero;
  history.replaceState(null, "", `#${hero.slug}`);
  document.title = `When is ${hero.name} at its strongest? Deadlock hero scaling`;
  renderHeroPanel();
  markSelectedRow();
  if (scrollToPanel) {
    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document.getElementById("hero-panel").scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth", block: "start" });
  }
}

// ---------- Map of all heroes ----------

function sortedHeroes() {
  const byName = (first, second) => first.name.localeCompare(second.name);
  if (state.sortOrder === "name") return [...state.heroes].sort(byName);
  if (state.sortOrder === "peak") {
    const peakSeconds = (hero) => (hasClearPeak(hero) ? peakPoint(hero).middleSeconds : Infinity);
    return [...state.heroes].sort((first, second) => peakSeconds(first) - peakSeconds(second) || byName(first, second));
  }
  const phase = PHASES.find((candidate) => candidate.name === state.sortOrder);
  return [...state.heroes].sort((first, second) => phaseSummary(second, phase).value - phaseSummary(first, phase).value);
}

function gridColumnsForIntervals() {
  return state.heroes[0].points.map((point) => `${point.intervalMinutes}fr`).join(" ");
}

function renderMapAxis() {
  const axis = document.getElementById("map-axis");
  const strip = document.createElement("span");
  strip.className = "map-axis-strip";
  for (const minute of [0, 15, 35, 60]) {
    const tick = document.createElement("span");
    tick.className = "map-axis-tick";
    tick.style.left = `${(minute / 60) * 100}%`;
    tick.textContent = minute === 60 ? "60 min" : `${minute}`;
    strip.append(tick);
  }
  for (const phase of PHASES) {
    const label = document.createElement("span");
    label.className = "map-axis-phase";
    label.style.left = `${(phase.startSeconds / CHART_END_SECONDS) * 100}%`;
    label.style.width = `${((phase.endSeconds - phase.startSeconds) / CHART_END_SECONDS) * 100}%`;
    label.textContent = phase.name;
    strip.append(label);
  }
  const nameSpacer = document.createElement("span");
  const peakHeading = document.createElement("span");
  peakHeading.className = "map-axis-peak";
  peakHeading.textContent = "Peak";
  axis.replaceChildren(nameSpacer, strip, peakHeading);
}

function mapRow(hero) {
  const peak = hasClearPeak(hero) ? peakPoint(hero) : null;
  const strip = document.createElement("span");
  strip.className = "map-strip";
  strip.style.gridTemplateColumns = gridColumnsForIntervals();
  for (const point of hero.points) {
    const cell = document.createElement("span");
    cell.className = point === peak ? "map-cell is-peak" : "map-cell";
    cell.style.background = colorFor(valueOf(hero, point));
    strip.append(cell);
  }

  const name = document.createElement("span");
  name.className = "map-name";
  name.textContent = hero.name;
  const peakText = document.createElement("span");
  peakText.className = "map-peak";
  peakText.textContent = peakLabel(hero);

  const verdicts = PHASES.map((phase) => `${phase.name.toLowerCase()} ${BASELINES[state.baseline].verdicts[phaseSummary(hero, phase).verdict].toLowerCase()}`);
  const button = document.createElement("button");
  button.className = "map-row";
  button.dataset.heroId = hero.id;
  button.setAttribute("aria-label", `${peakSentence(hero)} ${verdicts.join(", ")}.`);
  button.append(name, strip, peakText);
  const item = document.createElement("li");
  item.append(button);
  return item;
}

function renderMap() {
  document.getElementById("scaling-map").replaceChildren(...sortedHeroes().map(mapRow));
  const verdicts = BASELINES[state.baseline].verdicts;
  document.getElementById("legend-weaker").textContent = verdicts.weaker;
  document.getElementById("legend-usual").textContent = verdicts.same;
  document.getElementById("legend-stronger").textContent = verdicts.stronger;
  markSelectedRow();
}

function markSelectedRow() {
  for (const row of document.querySelectorAll(".map-row")) {
    row.setAttribute("aria-pressed", String(row.dataset.heroId === state.selectedHero?.id));
  }
}

// ---------- Hero search ----------
// A combobox: type to filter heroes, pick with a tap, a click, or the arrow keys and Enter.

const heroSearchInput = document.getElementById("hero-search-input");
const heroSuggestionList = document.getElementById("hero-suggestions");
const heroSearch = { suggestions: [], activeIndex: -1 };

// Names that start with the query first, then names with a word that starts with it, then any other match.
function matchingHeroes(query) {
  const normalizedQuery = query.trim().toLowerCase();
  const alphabetical = [...state.heroes].sort((first, second) => first.name.localeCompare(second.name));
  if (!normalizedQuery) return alphabetical;
  const matchQuality = (hero) => {
    const name = hero.name.toLowerCase();
    if (name.startsWith(normalizedQuery)) return 0;
    if (name.split(/[^a-z]+/).some((word) => word.startsWith(normalizedQuery))) return 1;
    return name.includes(normalizedQuery) ? 2 : null;
  };
  return alphabetical
    .map((hero) => ({ hero, quality: matchQuality(hero) }))
    .filter(({ quality }) => quality !== null)
    .sort((first, second) => first.quality - second.quality)
    .map(({ hero }) => hero);
}

// The hero's name with the typed part in bold.
function highlightedName(name, query) {
  const trimmedQuery = query.trim();
  const matchStart = name.toLowerCase().indexOf(trimmedQuery.toLowerCase());
  if (!trimmedQuery || matchStart < 0) return [name];
  const matchEnd = matchStart + trimmedQuery.length;
  const matchedPart = document.createElement("strong");
  matchedPart.textContent = name.slice(matchStart, matchEnd);
  return [name.slice(0, matchStart), matchedPart, name.slice(matchEnd)];
}

function renderHeroSuggestions() {
  const query = heroSearchInput.value;
  heroSearch.suggestions = matchingHeroes(query).slice(0, query.trim() ? MAX_SUGGESTIONS : state.heroes.length);
  heroSearch.activeIndex = query.trim() && heroSearch.suggestions.length > 0 ? 0 : -1;

  const options = heroSearch.suggestions.map((hero) => {
    const option = document.createElement("li");
    option.id = `hero-suggestion-${hero.id}`;
    option.setAttribute("role", "option");
    option.dataset.heroId = hero.id;
    option.append(...highlightedName(hero.name, query));
    return option;
  });
  if (options.length === 0) {
    const emptyMessage = document.createElement("li");
    emptyMessage.className = "no-suggestions";
    emptyMessage.textContent = `No hero matches "${query.trim()}". Check the spelling.`;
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

function chooseSuggestedHero(hero) {
  heroSearchInput.value = "";
  setSuggestionsOpen(false);
  heroSearchInput.blur();
  selectHero(hero);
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
        chooseSuggestedHero(activeHero);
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
    chooseSuggestedHero(heroById(option.dataset.heroId));
  });
}

// ---------- Start ----------

function heroById(heroId) {
  return state.heroes.find((hero) => hero.id === heroId);
}

function heroFromAddress() {
  const slug = decodeURIComponent(location.hash.slice(1)).toLowerCase();
  return state.heroes.find((hero) => hero.slug === slug) ?? null;
}

// With no hero in the address, open on the hero that gains the most late, the clearest example of scaling.
function defaultHero() {
  const latePhase = PHASES.at(-1);
  return state.heroes.reduce((best, hero) => (phaseSummary(hero, latePhase, "self").value > phaseSummary(best, latePhase, "self").value ? hero : best));
}

function bindEvents() {
  bindHeroSearch();

  for (const radio of document.querySelectorAll("input[name=baseline]")) {
    radio.addEventListener("change", (event) => {
      state.baseline = event.target.value;
      renderHeroPanel();
      renderMap();
    });
  }

  document.getElementById("sort-select").addEventListener("change", (event) => {
    state.sortOrder = event.target.value;
    renderMap();
  });

  document.getElementById("scaling-map").addEventListener("click", (event) => {
    const row = event.target.closest(".map-row");
    if (row) selectHero(heroById(row.dataset.heroId), { scrollToPanel: true });
  });

  window.addEventListener("hashchange", () => {
    const hero = heroFromAddress();
    if (hero && hero !== state.selectedHero) selectHero(hero);
  });

  new ResizeObserver(drawDetailChart).observe(detailChartSvg);
}

async function start() {
  try {
    const response = await fetch("power_curves.csv");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.heroes = parseCurves(await response.text());
  } catch (error) {
    document.getElementById("hero-verdict").textContent =
      `The hero data did not load (${error.message}). Reload the page; if you opened the file directly, serve the folder over HTTP instead.`;
    return;
  }
  computeColorScales();
  renderMapAxis();
  renderMap();
  selectHero(heroFromAddress() ?? defaultHero());
  bindEvents();
}

start();
