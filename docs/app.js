// Front page: compare when heroes are at their strongest. Reads power_curves.csv, written by curves.py.
"use strict";

const CHART_END_SECONDS = 3600; // past 60 minutes some heroes have fewer than 500 matches
const PHASES = [
  { name: "Early", phrase: "early", startSeconds: 0, endSeconds: 900 },
  { name: "Mid", phrase: "mid game", startSeconds: 900, endSeconds: 2100 },
  { name: "Late", phrase: "late", startSeconds: 2100, endSeconds: 3600 },
];
// Differences under 0.02 percentage points of win chance per minute are too small to matter in a match.
const MEANINGFUL_STRENGTH = 0.0002;
// "Smooth" lines keep about this many effective parameters per hero: enough for a rise and a fall, no zigzag.
const SMOOTH_EFFECTIVE_PARAMETER_COUNT = 4;
const SMOOTHING_PENALTY_CANDIDATES = Array.from({ length: 57 }, (_, index) => 10 ** (index / 4)); // 1 to 1e14
const SMALLEST_STANDARD_ERROR = 1e-6; // guards against a zero variance difference
// Ten colours that stay apart for colour-blind readers too (checked with the dataviz palette validator);
// past ten, lines become hard to tell apart.
const MAX_PICKED_HEROES = 10;
const PICK_COLORS = Array.from({ length: MAX_PICKED_HEROES }, (_, index) => `var(--pick-${index + 1})`);
// Likely-range shading is drawn only for a few heroes; more would cover the chart.
const MAX_HEROES_WITH_RANGE = 3;
const MAX_SUGGESTIONS = 8;
const MINIMUM_LABEL_GAP_PIXELS = 18;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const CHART_SUBTITLES = {
  self: "Win rate removed: above zero, stronger than its win rate suggests; below zero, weaker.",
  field: "Win rate included: above zero, its team pulls ahead; below zero, it falls behind.",
};
const STRENGTH_UNIT = "pts/min";
// Every match counts for six heroes on each team, so summing hero games over-counts matches twelve times.
const HEROES_PER_MATCH = 12;
// The tallest game length bar reaches this share of the plot height, so the bars stay a backdrop.
const GAME_LENGTH_BAR_HEIGHT_SHARE = 0.3;
const GAME_LENGTH_CAPTION_BOTTOM_GAP = 8;

// heavy: the overall shape; off: the measured values.
const SMOOTHING_LEVELS = { heavy: "Smooth", off: "Raw data" };


const state = {
  heroes: [],
  pickedHeroes: [],
  baseline: "self",
  smoothing: "heavy",
  showOtherHeroes: true,
  showGameLengths: true,
  gameLengths: null,
};

// ---------- Data ----------

function parseCurves(csvText) {
  // shortcut: plain comma split, safe while hero names contain no commas; use a CSV parser if one ever does
  const [headerLine, ...lines] = csvText.trim().split("\n");
  const columnNames = headerLine.split(",");
  const heroesById = new Map();
  const heroGamesByIntervalEnd = new Map();

  for (const line of lines) {
    const values = line.split(",");
    const row = Object.fromEntries(columnNames.map((name, index) => [name, values[index]]));
    const seconds = Number(row.game_time_s);
    // Rows past 60 minutes are not drawn but still count towards how long games last.
    heroGamesByIntervalEnd.set(seconds, (heroGamesByIntervalEnd.get(seconds) ?? 0) + Number(row.games));
    if (seconds > CHART_END_SECONDS) continue;
    if (!heroesById.has(row.hero_id)) {
      heroesById.set(row.hero_id, { id: row.hero_id, name: row.hero_name, slug: slugOf(row.hero_name), points: [] });
    }
    heroesById.get(row.hero_id).points.push({
      seconds,
      averageChange: Number(row.average_win_probability_change),
      games: Number(row.games),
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
  return { heroes, gameLengths: gameLengthsFrom(heroGamesByIntervalEnd) };
}

// A hero's games in an interval are its matches still running when the interval starts, so the match count per
// interval is how many matches lasted past the interval's start. Differences between neighbours give when games end.
function gameLengthsFrom(heroGamesByIntervalEnd) {
  const intervalEnds = [...heroGamesByIntervalEnd.keys()].sort((first, second) => first - second);
  const matchesRunningPast = new Map([[intervalEnds.at(-1), 0]]);
  intervalEnds.forEach((intervalEnd, index) => {
    const intervalStart = index === 0 ? 0 : intervalEnds[index - 1];
    matchesRunningPast.set(intervalStart, heroGamesByIntervalEnd.get(intervalEnd) / HEROES_PER_MATCH);
  });
  const totalMatches = matchesRunningPast.get(0);
  const boundaries = [...matchesRunningPast.keys()].sort((first, second) => first - second);
  const shareRunningPast = (seconds) =>
    interpolate(boundaries.map((boundary) => [boundary, matchesRunningPast.get(boundary) / totalMatches]), seconds);

  const intervals = intervalEnds.map((intervalEnd, index) => {
    const startSeconds = index === 0 ? 0 : intervalEnds[index - 1];
    return { startSeconds, endSeconds: intervalEnd, endedShare: shareRunningPast(startSeconds) - shareRunningPast(intervalEnd) };
  });
  // Games are counted as ending in the middle of their interval: off by at most a minute or so.
  const averageSeconds = intervals.reduce((sum, interval) => sum + interval.endedShare * (interval.startSeconds + interval.endSeconds) / 2, 0);
  return { intervals, averageSeconds, shareRunningPast };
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

// A hero's usual level: its strength averaged over every minute actually played in its first 60 minutes, so a
// minute that few games reach counts for little. This tracks the hero's win rate.
function addUsualStrength(hero) {
  hero.usualStrength = {};
  const minutesPlayed = (point) => point.games * point.intervalMinutes;
  const totalMinutesPlayed = hero.points.reduce((sum, point) => sum + minutesPlayed(point), 0);
  for (const smoothing of Object.keys(SMOOTHING_LEVELS)) {
    const weightedTotal = hero.points.reduce((sum, point) => sum + strengthOf(point, smoothing) * minutesPlayed(point), 0);
    hero.usualStrength[smoothing] = weightedTotal / totalMinutesPlayed;
  }
}

// ---------- Smoothing ----------
// Weighted Whittaker smoother: minimizes sum((raw - smooth)^2 / standardError^2) + penalty * sum(curvature^2).
// Precise points stay close to their raw value; noisy late points lean on their neighbours. One penalty for all
// heroes, chosen to give a fixed simplicity.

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
  const fitsByPenalty = SMOOTHING_PENALTY_CANDIDATES.map((penaltyWeight) => heroes.map((hero) => smoothCurve(
    hero.points.map((point) => point.strength), hero.points.map((point) => point.strengthStandardError), curvaturePenalty, penaltyWeight)));

  const distanceFromSimpleShape = (fits) =>
    Math.abs(fits.reduce((sum, fit) => sum + fit.effectiveParameterCount, 0) / fits.length - SMOOTH_EFFECTIVE_PARAMETER_COUNT);
  const heavyFits = fitsByPenalty.reduce((best, fits) => (distanceFromSimpleShape(fits) < distanceFromSimpleShape(best) ? fits : best));

  heroes.forEach((hero, heroIndex) => {
    hero.points.forEach((point, index) => {
      point.heavyStrength = heavyFits[heroIndex].smoothedValues[index];
      point.heavyStandardError = heavyFits[heroIndex].smoothedStandardErrors[index];
    });
  });
}

// ---------- Measures ----------

function strengthOf(point, smoothing = state.smoothing) {
  if (smoothing === "heavy") return point.heavyStrength;
  return point.strength;
}

function standardErrorOf(point, smoothing = state.smoothing) {
  if (smoothing === "heavy") return point.heavyStandardError;
  return point.strengthStandardError;
}

function valueOf(hero, point, baseline = state.baseline, smoothing = state.smoothing) {
  const strength = strengthOf(point, smoothing);
  return baseline === "self" ? strength - hero.usualStrength[smoothing] : strength;
}

function verdictKey(value, standardError) {
  if (Math.abs(value) < MEANINGFUL_STRENGTH || Math.abs(value) < 1.96 * standardError) return "same";
  return value > 0 ? "stronger" : "weaker";
}

// Verdicts and peaks always use the smooth lines, so the words do not change with the line style.
function phaseVerdict(hero, phase, baseline = state.baseline) {
  const points = hero.points.filter((point) => point.seconds > phase.startSeconds && point.seconds <= phase.endSeconds);
  const totalMinutes = points.reduce((sum, point) => sum + point.intervalMinutes, 0);
  const value = points.reduce((sum, point) => sum + valueOf(hero, point, baseline, "heavy") * point.intervalMinutes, 0) / totalMinutes;
  // Averaging the standard errors overstates the uncertainty slightly, which keeps the verdicts cautious.
  const standardError = points.reduce((sum, point) => sum + point.heavyStandardError * point.intervalMinutes, 0) / totalMinutes;
  return verdictKey(value, standardError);
}

// The peak is the same minute whichever baseline is chosen: the self baseline only shifts the whole curve.
function peakPoint(hero) {
  return hero.points.reduce((best, point) => (point.heavyStrength > best.heavyStrength ? point : best));
}

function hasClearPeak(hero) {
  return PHASES.some((phase) => phaseVerdict(hero, phase, "self") !== "same");
}

// ---------- SVG helpers ----------

function svgElement(tagName, attributes = {}, textContent = null) {
  const element = document.createElementNS(SVG_NAMESPACE, tagName);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (textContent !== null) element.textContent = textContent;
  return element;
}

// Points sit at interval midpoints; the first and last segments continue at their slope to the chart's edges.
function extendedLine(hero, valueAt) {
  const middlePoints = hero.points.map((point) => [point.middleSeconds, valueAt(point)]);
  const extendTo = (targetSeconds, [anchorSeconds, anchorValue], [neighbourSeconds, neighbourValue]) =>
    [targetSeconds, anchorValue + ((anchorValue - neighbourValue) / (anchorSeconds - neighbourSeconds)) * (targetSeconds - anchorSeconds)];
  return [
    extendTo(hero.points[0].intervalStartSeconds, middlePoints[0], middlePoints[1]),
    ...middlePoints,
    extendTo(hero.points.at(-1).seconds, middlePoints.at(-1), middlePoints.at(-2)),
  ];
}

function interpolate(sortedPairs, x) {
  const upperIndex = sortedPairs.findIndex(([pairX]) => pairX >= x);
  if (upperIndex === -1) return sortedPairs.at(-1)[1];
  if (upperIndex === 0) return sortedPairs[0][1];
  const [lowerX, lowerY] = sortedPairs[upperIndex - 1];
  const [upperX, upperY] = sortedPairs[upperIndex];
  return lowerY + ((upperY - lowerY) * (x - lowerX)) / (upperX - lowerX);
}

function valueAtSeconds(hero, seconds) {
  return interpolate(extendedLine(hero, (point) => valueOf(hero, point)), seconds);
}

function lineCoordinates(hero, valueAt, scaleX, scaleY) {
  return extendedLine(hero, valueAt).map(([seconds, value]) => [scaleX(seconds), scaleY(value)]);
}

function pathThrough(coordinates) {
  return coordinates.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
}

// ---------- Chart ----------

const chartSvg = document.getElementById("chart-svg");
const tooltip = document.getElementById("tooltip");
let chartGeometry = null;

function visibleHeroes() {
  return state.showOtherHeroes ? state.heroes : state.pickedHeroes;
}

function drawChart() {
  if (state.heroes.length === 0) return;
  const width = chartSvg.clientWidth;
  const height = chartSvg.clientHeight;
  const isNarrow = width < 560;
  const margin = { top: 30, right: isNarrow ? 12 : 140, bottom: 30, left: 52 };

  // Symmetric around zero and scaled to the drawn lines, so hiding other heroes zooms in on the picked ones.
  const scaledHeroes = visibleHeroes().length > 0 ? visibleHeroes() : state.heroes;
  const showRanges = state.pickedHeroes.length <= MAX_HEROES_WITH_RANGE;
  const drawnValueFunctions = (hero) => {
    const lineValue = (point) => valueOf(hero, point);
    if (!showRanges || !state.pickedHeroes.includes(hero)) return [lineValue];
    return [lineValue, (point) => lineValue(point) + 1.96 * standardErrorOf(point), (point) => lineValue(point) - 1.96 * standardErrorOf(point)];
  };
  const largestValue = Math.max(
    ...scaledHeroes.flatMap((hero) => drawnValueFunctions(hero).flatMap((valueAt) => extendedLine(hero, valueAt).map(([, value]) => Math.abs(value)))),
  );
  const verticalExtent = largestValue * 1.1;
  const scaleX = (seconds) => margin.left + (seconds / CHART_END_SECONDS) * (width - margin.left - margin.right);
  const scaleY = (value) => margin.top + ((verticalExtent - value) / (2 * verticalExtent)) * (height - margin.top - margin.bottom);
  chartGeometry = { scaleX, scaleY, margin, width, height };

  chartSvg.replaceChildren();
  drawPhaseBands(scaleX, margin, height);
  if (state.showGameLengths) drawGameLengthBars(scaleX, margin, height);
  drawGrid(scaleX, scaleY, verticalExtent, margin, width, height, isNarrow);

  const heroCoordinates = (hero, valueAt = (point) => valueOf(hero, point)) => lineCoordinates(hero, valueAt, scaleX, scaleY);
  const plotClip = svgElement("clipPath", { id: "plot-clip" });
  plotClip.append(svgElement("rect", { x: margin.left - 2, y: margin.top, width: width - margin.left - margin.right + 4, height: height - margin.top - margin.bottom }));
  const plotArea = svgElement("g", { "clip-path": "url(#plot-clip)" });
  chartSvg.append(svgElement("defs"), plotArea);
  chartSvg.querySelector("defs").append(plotClip);

  if (state.showOtherHeroes) {
    for (const hero of state.heroes) {
      if (!state.pickedHeroes.includes(hero)) plotArea.append(svgElement("path", { d: pathThrough(heroCoordinates(hero)), class: "other-hero-line" }));
    }
  }

  state.pickedHeroes.forEach((hero, index) => {
    const color = PICK_COLORS[index];
    if (showRanges) {
      const upper = heroCoordinates(hero, (point) => valueOf(hero, point) + 1.96 * standardErrorOf(point));
      const lower = heroCoordinates(hero, (point) => valueOf(hero, point) - 1.96 * standardErrorOf(point)).reverse();
      plotArea.append(svgElement("path", { d: `${pathThrough(upper)}${pathThrough(lower).replace("M", "L")}Z`, fill: color, class: "likely-range" }));
    }
    plotArea.append(svgElement("path", { d: pathThrough(heroCoordinates(hero)), stroke: color, class: "picked-hero-line" }));
    if (hasClearPeak(hero)) {
      const peak = peakPoint(hero);
      chartSvg.append(svgElement("circle", { cx: scaleX(peak.middleSeconds), cy: scaleY(valueOf(hero, peak)), r: 5.5, stroke: color, class: "peak-marker" }));
    }
  });

  if (!isNarrow) drawLineLabels(scaleX, scaleY, margin, width, height);
  if (state.showGameLengths) {
    drawGameLengthCaption(scaleX, margin, height);
  }
  chartSvg.append(
    svgElement("line", { id: "crosshair", y1: margin.top, y2: height - margin.bottom, class: "crosshair", visibility: "hidden" }),
    svgElement("path", { id: "hovered-line", class: "hovered-line", visibility: "hidden", "clip-path": "url(#plot-clip)" }),
  );
}

function drawPhaseBands(scaleX, margin, height) {
  PHASES.forEach((phase, index) => {
    const left = scaleX(phase.startSeconds);
    const right = scaleX(phase.endSeconds);
    if (index % 2 === 1) {
      chartSvg.append(svgElement("rect", { x: left, y: margin.top - 26, width: right - left, height: height - margin.bottom - margin.top + 26, class: "phase-band" }));
    }
    chartSvg.append(svgElement("text", { x: (left + right) / 2, y: margin.top - 10, "text-anchor": "middle", class: "phase-label" }, `${phase.name} game`));
  });
}

// Bars along the bottom of the plot: how many games end in each interval, as a share per minute so that
// 3- and 5-minute intervals compare fairly.
function gameLengthBarRectangles(scaleX, margin, height) {
  const plotBottom = height - margin.bottom;
  const drawnIntervals = state.gameLengths.intervals.filter((interval) => interval.endSeconds <= CHART_END_SECONDS);
  const sharePerMinute = (interval) => interval.endedShare / ((interval.endSeconds - interval.startSeconds) / 60);
  const largestSharePerMinute = Math.max(...drawnIntervals.map(sharePerMinute));
  const tallestBarHeight = GAME_LENGTH_BAR_HEIGHT_SHARE * (plotBottom - margin.top);
  return drawnIntervals.map((interval) => {
    const barHeight = (sharePerMinute(interval) / largestSharePerMinute) * tallestBarHeight;
    return {
      startSeconds: interval.startSeconds,
      x: scaleX(interval.startSeconds) + 1,
      width: scaleX(interval.endSeconds) - scaleX(interval.startSeconds) - 2,
      y: plotBottom - barHeight,
      height: barHeight,
    };
  });
}

function drawGameLengthBars(scaleX, margin, height) {
  for (const { x, y, width, height: barHeight } of gameLengthBarRectangles(scaleX, margin, height)) {
    chartSvg.append(svgElement("rect", { x, y, width, height: barHeight, class: "game-length-bar" }));
  }
}

function gameLengthCaptionBaseline(margin, height) {
  return height - margin.bottom - GAME_LENGTH_CAPTION_BOTTOM_GAP;
}

function drawGameLengthCaption(scaleX, margin, height) {
  chartSvg.append(svgElement("text", {
    x: scaleX(state.gameLengths.averageSeconds), y: gameLengthCaptionBaseline(margin, height), "text-anchor": "middle", class: "game-length-caption",
  }, "Game duration distribution"));
}



// "62%" of games, or "<1%" for the long tail.
function formatShareOfGames(share) {
  const percent = share * 100;
  return percent < 1 && percent > 0 ? "<1%" : `${Math.round(percent)}%`;
}

// A step of 1, 2 or 5 times a power of ten that gives about five grid lines.
function niceGridStep(range) {
  const roughStep = range / 5;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  return [1, 2, 5, 10].map((factor) => factor * magnitude).find((step) => step >= roughStep);
}

// Win chance in percentage points, signed: "+0.2".
function formatStrength(fraction) {
  const percentagePoints = fraction * 100;
  if (Math.abs(percentagePoints) < 1e-9) return "0";
  const decimals = Math.abs(percentagePoints) >= 1 || percentagePoints === 0 ? 1 : 2;
  return `${percentagePoints > 0 ? "+" : percentagePoints < 0 ? "−" : ""}${Math.abs(percentagePoints).toFixed(decimals)}`;
}

function drawGrid(scaleX, scaleY, verticalExtent, margin, width, height, isNarrow) {
  const step = niceGridStep(2 * verticalExtent);
  // integer steps avoid floating-point drift in the grid values
  const topStepIndex = Math.floor(verticalExtent / step);
  for (let stepIndex = Math.ceil(-verticalExtent / step); stepIndex <= topStepIndex; stepIndex += 1) {
    const value = stepIndex * step;
    const tickLabel = svgElement("text", { x: margin.left - 8, y: scaleY(value) + 4, "text-anchor": "end", class: "tick-label" }, formatStrength(value));
    if (stepIndex === topStepIndex) {
      tickLabel.append(svgElement("tspan", { x: margin.left - 8, dy: "1.25em", class: "tick-unit" }, STRENGTH_UNIT));
    }
    chartSvg.append(
      svgElement("line", { x1: margin.left, x2: width - margin.right, y1: scaleY(value), y2: scaleY(value), class: stepIndex === 0 ? "zero-line" : "grid-line" }),
      tickLabel,
    );
  }
  const minuteStep = isNarrow ? 15 : 10;
  for (let minute = 0; minute <= 60; minute += minuteStep) {
    const anchor = minute === 60 && isNarrow ? "end" : "middle";
    chartSvg.append(svgElement("text", { x: scaleX(minute * 60), y: height - 8, "text-anchor": anchor, class: "tick-label" }, `${minute} min`));
  }
}

// Names at the end of the picked lines, pushed apart vertically when lines end close together.
// Labels sit in a column past the plot's right edge; a leader line ties each to its line's end when they are pushed apart.
function drawLineLabels(scaleX, scaleY, margin, width, height) {
  const plotRight = width - margin.right;
  const labels = state.pickedHeroes
    .map((hero, index) => {
      const lineEndY = lineCoordinates(hero, (point) => valueOf(hero, point), scaleX, scaleY).at(-1)[1];
      return { name: hero.name, color: PICK_COLORS[index], lineEndY, labelY: lineEndY };
    })
    .sort((first, second) => first.lineEndY - second.lineEndY);
  labels.forEach((label, index) => {
    if (index > 0) label.labelY = Math.max(label.labelY, labels[index - 1].labelY + MINIMUM_LABEL_GAP_PIXELS);
  });
  const lowestLabelY = height - margin.bottom;
  for (let index = labels.length - 1; index >= 0; index--) {
    const nextLabelY = index === labels.length - 1 ? lowestLabelY : labels[index + 1].labelY - MINIMUM_LABEL_GAP_PIXELS;
    labels[index].labelY = Math.min(labels[index].labelY, nextLabelY);
  }
  for (const label of labels) {
    chartSvg.append(
      svgElement("path", { d: `M${plotRight + 4},${label.lineEndY.toFixed(1)}L${plotRight + 12},${label.lineEndY.toFixed(1)}L${plotRight + 20},${label.labelY.toFixed(1)}L${plotRight + 24},${label.labelY.toFixed(1)}`, class: "label-leader" }),
      svgElement("text", { x: plotRight + 28, y: label.labelY + 5, fill: label.color, class: "line-label" }, label.name),
    );
  }
}

// ---------- Tooltip: what each picked hero is like at the hovered minute ----------

function tooltipRow(hero, color, value) {
  const row = document.createElement("div");
  row.className = "tooltip-row";
  const swatch = document.createElement("span");
  swatch.className = "swatch";
  swatch.style.background = color;
  const name = document.createElement("span");
  name.textContent = hero.name;
  const valueLabel = document.createElement("b");
  valueLabel.textContent = formatStrength(value);
  row.append(swatch, name, valueLabel);
  return row;
}

function showTooltip(event) {
  if (!chartGeometry) return;
  const { scaleX, scaleY, margin, width } = chartGeometry;
  const bounds = chartSvg.getBoundingClientRect();
  const pointerX = event.clientX - bounds.left;
  const pointerY = event.clientY - bounds.top;

  const plotWidth = width - margin.left - margin.right;
  const pointerMinute = ((pointerX - margin.left) / plotWidth) * (CHART_END_SECONDS / 60);
  const hoveredMinute = Math.min(CHART_END_SECONDS / 60, Math.max(0, Math.round(pointerMinute)));
  const hoveredSeconds = hoveredMinute * 60;
  const candidates = visibleHeroes();
  if (candidates.length === 0) return;
  const distanceToLine = (hero) => Math.abs(scaleY(valueAtSeconds(hero, hoveredSeconds)) - pointerY);
  const nearestHero = candidates.reduce((closest, hero) => (distanceToLine(hero) < distanceToLine(closest) ? hero : closest));

  const crosshair = document.getElementById("crosshair");
  crosshair.setAttribute("x1", scaleX(hoveredSeconds));
  crosshair.setAttribute("x2", scaleX(hoveredSeconds));
  crosshair.setAttribute("visibility", "visible");
  const nearestIsPicked = state.pickedHeroes.includes(nearestHero);
  const hoveredLine = document.getElementById("hovered-line");
  hoveredLine.setAttribute("d", pathThrough(lineCoordinates(nearestHero, (point) => valueOf(nearestHero, point), scaleX, scaleY)));
  hoveredLine.setAttribute("visibility", nearestIsPicked ? "hidden" : "visible");

  const heading = document.createElement("div");
  heading.className = "tooltip-heading";
  heading.textContent = `Minute ${hoveredMinute}`;
  const rows = state.pickedHeroes.map((hero, index) => tooltipRow(hero, PICK_COLORS[index], valueAtSeconds(hero, hoveredSeconds)));
  if (!nearestIsPicked) rows.push(tooltipRow(nearestHero, "var(--ink)", valueAtSeconds(nearestHero, hoveredSeconds)));
  if (state.showGameLengths) {
    const gameLengthNote = document.createElement("div");
    gameLengthNote.className = "tooltip-note";
    gameLengthNote.textContent = `${formatShareOfGames(state.gameLengths.shareRunningPast(hoveredSeconds))} of games last past ${hoveredMinute} min`;
    rows.push(gameLengthNote);
  }
  tooltip.replaceChildren(heading, ...rows);
  tooltip.hidden = false;
  const left = Math.min(pointerX + 16, bounds.width - tooltip.offsetWidth - 4);
  tooltip.style.left = `${Math.max(4, left)}px`;
  tooltip.style.top = `${Math.max(0, pointerY - tooltip.offsetHeight - 16)}px`;
}

function hideTooltip() {
  tooltip.hidden = true;
  document.getElementById("crosshair")?.setAttribute("visibility", "hidden");
  document.getElementById("hovered-line")?.setAttribute("visibility", "hidden");
}

// ---------- Picked heroes ----------

function renderPickedHeroes() {
  const chips = state.pickedHeroes.map((hero, index) => {
    const chip = document.createElement("button");
    chip.className = "picked-hero";
    chip.dataset.heroId = hero.id;
    chip.setAttribute("aria-label", `Remove ${hero.name}`);
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.background = PICK_COLORS[index];
    const remove = document.createElement("span");
    remove.className = "remove-mark";
    remove.setAttribute("aria-hidden", "true");
    remove.textContent = "×";
    chip.append(swatch, hero.name, remove);
    return chip;
  });
  document.getElementById("picked-heroes").replaceChildren(...chips);
  heroSearchInput.placeholder = state.pickedHeroes.length >= MAX_PICKED_HEROES ? "Swap in a hero" : "Add hero";
  fitSearchWidthToText();
}

// The search box is as wide as its placeholder, so no empty space trails the words; it grows if typed text is
// longer, and never shrinks below the placeholder, so it does not jump on the first keystroke.
const textMeasuringContext = document.createElement("canvas").getContext("2d");

function fitSearchWidthToText() {
  const inputStyle = getComputedStyle(heroSearchInput);
  textMeasuringContext.font = `${inputStyle.fontWeight} ${inputStyle.fontSize} ${inputStyle.fontFamily}`;
  const textWidth = Math.max(...[heroSearchInput.placeholder, heroSearchInput.value].map((text) => textMeasuringContext.measureText(text).width));
  const horizontalPadding = parseFloat(inputStyle.paddingLeft) + parseFloat(inputStyle.paddingRight);
  heroSearchInput.style.width = `${Math.ceil(textWidth + horizontalPadding)}px`;
}

function render() {
  document.getElementById("chart-subtitle").textContent = CHART_SUBTITLES[state.baseline];
  renderPickedHeroes();
  hideTooltip();
  drawChart();
  const slugs = state.pickedHeroes.map((hero) => hero.slug).join(",");
  history.replaceState(null, "", slugs ? `#${slugs}` : location.pathname);
}

// Adding a fourth hero swaps out the oldest pick.
function addPickedHero(hero) {
  if (state.pickedHeroes.includes(hero)) return;
  state.pickedHeroes = [...state.pickedHeroes, hero].slice(-MAX_PICKED_HEROES);
  render();
}

function removePickedHero(hero) {
  state.pickedHeroes = state.pickedHeroes.filter((picked) => picked !== hero);
  render();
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
  const matches = matchingHeroes(query);
  heroSearch.suggestions = query.trim() ? matches.slice(0, MAX_SUGGESTIONS) : matches;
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
  addPickedHero(hero);
}

function bindHeroSearch() {
  heroSearchInput.addEventListener("input", () => {
    fitSearchWidthToText();
    renderHeroSuggestions();
  });
  // The web font can arrive after the first measurement; measure again once it has.
  document.fonts.ready.then(fitSearchWidthToText);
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
      if (heroSuggestionList.hidden) {
        heroSearchInput.value = "";
        fitSearchWidthToText();
      }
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

// "#wraith,seven" picks those heroes, so a link can open a comparison.
function heroesFromAddress() {
  const slugs = decodeURIComponent(location.hash.slice(1)).toLowerCase().split(",");
  return slugs.map((slug) => state.heroes.find((hero) => hero.slug === slug)).filter(Boolean).slice(0, MAX_PICKED_HEROES);
}

// With no heroes in the address, show one clear example each of an early, a mid-game and a late-game hero.
function defaultHeroes() {
  const strongestIn = (phase, exclude) => state.heroes
    .filter((hero) => !exclude.includes(hero))
    .reduce((best, hero) => (phaseValue(hero, phase) > phaseValue(best, phase) ? hero : best));
  const picks = [];
  for (const phase of [PHASES[0], PHASES[2], PHASES[1]]) picks.push(strongestIn(phase, picks));
  return picks;
}

function phaseValue(hero, phase) {
  const points = hero.points.filter((point) => point.seconds > phase.startSeconds && point.seconds <= phase.endSeconds);
  return points.reduce((sum, point) => sum + valueOf(hero, point, "self", "heavy") * point.intervalMinutes, 0);
}

function bindEvents() {
  bindHeroSearch();
  chartSvg.addEventListener("pointermove", showTooltip);
  chartSvg.addEventListener("pointerdown", showTooltip);
  chartSvg.addEventListener("pointerleave", hideTooltip);

  document.getElementById("picked-heroes").addEventListener("click", (event) => {
    const chip = event.target.closest("[data-hero-id]");
    if (chip) removePickedHero(heroById(chip.dataset.heroId));
  });
  for (const radio of document.querySelectorAll("input[name=baseline]")) {
    radio.addEventListener("change", (event) => {
      state.baseline = event.target.value;
      render();
    });
  }
  document.getElementById("smoothing-checkbox").addEventListener("change", (event) => {
    state.smoothing = event.target.checked ? "heavy" : "off";
    render();
  });
  document.getElementById("other-heroes-checkbox").addEventListener("change", (event) => {
    state.showOtherHeroes = event.target.checked;
    render();
  });
  document.getElementById("game-lengths-checkbox").addEventListener("change", (event) => {
    state.showGameLengths = event.target.checked;
    render();
  });
  window.addEventListener("hashchange", () => {
    const heroes = heroesFromAddress();
    if (heroes.length > 0) {
      state.pickedHeroes = heroes;
      render();
    }
  });
  new ResizeObserver(drawChart).observe(chartSvg);
}

async function start() {
  try {
    const response = await fetch("power_curves.csv");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    ({ heroes: state.heroes, gameLengths: state.gameLengths } = parseCurves(await response.text()));
  } catch (error) {
    document.getElementById("load-error").hidden = false;
    document.getElementById("load-error").textContent =
      `The hero data did not load (${error.message}). Reload the page; if you opened the file directly, serve the folder over HTTP instead.`;
    return;
  }
  const linkedHeroes = heroesFromAddress();
  state.pickedHeroes = linkedHeroes.length > 0 ? linkedHeroes : defaultHeroes();
  bindEvents();
  render();
}

start();
