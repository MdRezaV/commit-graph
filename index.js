#!/usr/bin/env node
/**
 * commit-graph — build a gradual, believable GitHub contribution history.
 *
 * Reads `config.json` and walks every calendar day in [startDate, endDate],
 * deciding how many commits that day should carry.
 *
 * The model is *episodic*, not smooth. A person does not commit at a steady
 * trickle; they work in bursts and then disappear:
 *
 *   hiatus  ->  episode  ->  hiatus  ->  episode  ->  ...
 *
 *   hiatus   a break of a few days up to several months (heavy-tailed)
 *   episode a run of consecutive working days, each with its own level
 *   burst    inside an episode, some days are marathons and some are quiet
 *
 * The overall level comes from `yearIntensity` (commits per calendar day,
 * per year), so the trend is explicit and controllable. The episode
 * structure, the bursts and the seasonal rhythm decide *where* those
 * commits land — which is what makes the graph look like a person rather
 * than a spreadsheet.
 *
 *   node index.js            generate the history
 *   node index.js --plan     print the schedule without touching git
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(ROOT, "config.json");
const DATA_PATH = path.join(ROOT, "data.json");

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
const PLAN_ONLY = process.argv.includes("--plan");
const DAY_MS = 86_400_000;

const defaults = {
  noise: {
    episodeMedianDays: 4.5,
    episodeSpread: 0.85,
    episodeLevelSpread: 0.55,
    burstSpread: 0.7,
    marathonChance: 0.06,
    marathonMultiplier: 5,
    dispersion: 1.7,
    weekendFactor: 0.4,
    summerMonths: [6, 7, 8],
    summerFactor: 1.5,
    maxCommitsPerDayCap: 30
  }
};
const noise = { ...defaults.noise, ...(config.noise ?? {}) };

/* ------------------------------------------------------------------ *
 * Randomness — seeded PRNG plus the distributions we need.
 * ------------------------------------------------------------------ */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(config.seed ?? 1337);
const randInt = (min, max) => min + Math.floor(rand() * (max - min + 1));

/** Box–Muller standard normal. */
function normal() {
  let u = 0;
  let v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Log-normal draw with median `median` and log-space spread `sigma`. */
function lognormal(median, sigma) {
  return median * Math.exp(sigma * normal());
}

/** Log-normal draw normalised to mean 1. */
function unitLognormal(sigma) {
  return Math.exp(sigma * normal() - (sigma * sigma) / 2);
}

/** Marsaglia–Tsang gamma sampler (with the Johnk boost for shape < 1). */
function gammaSample(shape) {
  if (shape < 1) return gammaSample(shape + 1) * Math.pow(rand(), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x;
    let v;
    do {
      x = normal();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rand();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/** Knuth's Poisson sampler, normal approximation for large lambda. */
function poissonSample(lambda) {
  if (lambda <= 0) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * normal()));
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k += 1;
    p *= rand();
  } while (p > L);
  return k - 1;
}

/**
 * Gamma–Poisson (negative binomial) draw. Mean = `mean`, and the extra
 * variance `mean^2 / dispersion` is what lets single days swing hard while
 * the long-run trend stays on the ramp.
 */
function negativeBinomial(mean, dispersion) {
  if (mean <= 0) return 0;
  const r = dispersion;
  const lambdaGamma = gammaSample(r) * (mean / r);
  return poissonSample(lambdaGamma);
}

/* ------------------------------------------------------------------ *
 * Calendar helpers — pure Y/M/D arithmetic, no timezone drift.
 * ------------------------------------------------------------------ */
const pad = (n, w = 2) => String(n).padStart(w, "0");

function parseYmd(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value).trim());
  if (!m) throw new Error(`Invalid date "${value}" — expected YYYY-MM-DD`);
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function parseOffset(value) {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(String(value).trim());
  if (!m) throw new Error(`Invalid timezoneOffset "${value}" — expected ±HH:MM`);
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
}

function offsetLabel(minutes) {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const start = parseYmd(config.startDate);
const end = parseYmd(config.endDate);
const offsetMinutes = parseOffset(config.timezoneOffset ?? "+00:00");
const offset = offsetLabel(offsetMinutes);

const startMs = Date.UTC(start.y, start.m - 1, start.d);
const endMs = Date.UTC(end.y, end.m - 1, end.d);
if (endMs < startMs) throw new Error("endDate must not be before startDate");
const totalDays = Math.round((endMs - startMs) / DAY_MS) + 1;

/* ------------------------------------------------------------------ *
 * Year tables — the explicit trend.
 *
 * `yearIntensity` is commits per calendar day for that year.
 * `yearActivity`  is the fraction of that year's days that are active.
 *
 * Years in between are interpolated; years past the last entry continue
 * with the same absolute slope, so extending `endDate` keeps growing
 * instead of flat-lining.
 * ------------------------------------------------------------------ */
function readTable(name) {
  return Object.entries(config[name] ?? {})
    .map(([year, value]) => [Number(year), Number(value)])
    .sort((a, b) => a[0] - b[0]);
}

const YEAR_INTENSITY = readTable("yearIntensity");
const YEAR_ACTIVITY = readTable("yearActivity");

if (YEAR_INTENSITY.length === 0) {
  throw new Error("config.json must define `yearIntensity`");
}
if (YEAR_ACTIVITY.length === 0) {
  throw new Error("config.json must define `yearActivity`");
}

function tableAt(table, year) {
  const first = table[0];
  const last = table[table.length - 1];
  if (year <= first[0]) return first[1];
  if (year >= last[0]) {
    if (table.length === 1) return last[1];
    const prev = table[table.length - 2];
    const slope = last[1] - prev[1];
    return Math.max(0, last[1] + slope * (year - last[0]));
  }
  for (let i = 1; i < table.length; i += 1) {
    const [y0, v0] = table[i - 1];
    const [y1, v1] = table[i];
    if (year >= y0 && year <= y1) {
      return v0 + ((v1 - v0) * (year - y0)) / (y1 - y0);
    }
  }
  return last[1];
}

const yearIntensityAt = (year) => tableAt(YEAR_INTENSITY, year);
const yearActivityAt = (year) => tableAt(YEAR_ACTIVITY, year);

/* ------------------------------------------------------------------ *
 * Season and weekday rhythm.
 *
 * These are raw weights. They are re-centred on each year's *working*
 * days once the layout is known, so they redistribute activity without
 * changing the yearly total: summer carries more working days and
 * heavier ones, weekends stay lighter.
 * ------------------------------------------------------------------ */
const summerMonths = new Set(noise.summerMonths ?? [6, 7, 8]);

/** Summer days weigh more than the rest of the year. */
function buildSeasonFactors() {
  const boost = Number(noise.summerFactor ?? 1.5);
  const factors = new Array(totalDays).fill(1);
  for (let i = 0; i < totalDays; i += 1) {
    const month = new Date(startMs + i * DAY_MS).getUTCMonth() + 1;
    if (summerMonths.has(month)) factors[i] = boost;
  }
  return factors;
}

/** Weekends weigh less than weekdays. */
function buildDowFactors() {
  const weekendFactor = Number(noise.weekendFactor ?? 0.4);
  const factors = new Array(totalDays).fill(1);
  for (let i = 0; i < totalDays; i += 1) {
    const dow = new Date(startMs + i * DAY_MS).getUTCDay();
    if (dow === 0 || dow === 6) factors[i] = weekendFactor;
  }
  return factors;
}

/* ------------------------------------------------------------------ *
 * Commit messages — workstreams, so message types cluster over a few
 * days the way a real project does instead of cycling round a list.
 * ------------------------------------------------------------------ */
const TOKENS = [
  "index", "cache", "parser", "scheduler", "renderer", "config loader", "queue",
  "worker", "graph", "commit writer", "rate limiter", "session store", "http client",
  "date walker", "validator", "retry policy", "token refresh", "batch writer",
  "diff engine", "checksum"
];

const WORKSTREAMS = {
  feat: {
    weight: 0.26,
    scope: ["", "graph", "scheduler", "api", "cli"],
    templates: [
      "add support for {x}",
      "introduce the {x} pipeline",
      "wire up the {x} endpoint",
      "expose {x} in the public api",
      "add a {x} configuration flag",
      "support {x} in the scheduler",
      "add {x} to the nightly run"
    ]
  },
  fix: {
    weight: 0.26,
    scope: ["", "", "graph", "cli", "api"],
    templates: [
      "fix an off-by-one in {x}",
      "correct {x} when the input is empty",
      "guard against a null {x}",
      "handle a {x} timeout gracefully",
      "stop {x} from leaking state",
      "correct the {x} boundary case",
      "avoid a crash when {x} is missing"
    ]
  },
  refactor: {
    weight: 0.13,
    scope: ["", "graph", "scheduler"],
    templates: [
      "extract {x} into its own module",
      "simplify the {x} branch",
      "rename the {x} helpers for clarity",
      "drop the duplicated {x} logic",
      "split {x} into smaller units",
      "tidy up the {x} call sites"
    ]
  },
  perf: {
    weight: 0.06,
    scope: ["", "graph"],
    templates: [
      "cache the {x} lookups",
      "avoid re-reading {x}",
      "reduce allocations in {x}",
      "short-circuit the {x} path"
    ]
  },
  test: {
    weight: 0.08,
    scope: ["", "", "graph"],
    templates: [
      "cover the {x} edge cases",
      "add a regression test for {x}",
      "speed up the {x} suite",
      "assert on the {x} output"
    ]
  },
  docs: {
    weight: 0.05,
    scope: ["", ""],
    templates: [
      "document the {x} behaviour",
      "add examples for {x}",
      "update the readme for {x}",
      "describe {x} in the contributing guide"
    ]
  },
  chore: {
    weight: 0.1,
    scope: ["", "", "ci"],
    templates: [
      "bump the {x} dependency",
      "tidy up the {x} config",
      "regenerate the {x} lockfile",
      "reformat {x}"
    ]
  },
  ci: {
    weight: 0.03,
    scope: ["", "ci"],
    templates: [
      "run {x} on the pull request pipeline",
      "cache {x} between jobs",
      "fail the build when {x} drifts"
    ]
  },
  build: {
    weight: 0.03,
    scope: ["", ""],
    templates: [
      "enable {x} in the release build",
      "tune the {x} bundler config"
    ]
  }
};

const WORKSTREAM_ENTRIES = Object.entries(WORKSTREAMS);
const WORKSTREAM_TOTAL_WEIGHT = WORKSTREAM_ENTRIES.reduce((s, [, w]) => s + w.weight, 0);

function pickWorkstream() {
  let r = rand() * WORKSTREAM_TOTAL_WEIGHT;
  for (const [name, w] of WORKSTREAM_ENTRIES) {
    r -= w.weight;
    if (r <= 0) return name;
  }
  return "chore";
}

function makeMessage(workstream, detour = false) {
  const key = detour ? pickWorkstream() : workstream;
  const w = WORKSTREAMS[key];
  const scope = w.scope[Math.floor(rand() * w.scope.length)];
  const template = w.templates[Math.floor(rand() * w.templates.length)];
  const token = TOKENS[Math.floor(rand() * TOKENS.length)];
  const subject = template.replace("{x}", token);
  const head = scope ? `${key}(${scope}): ${subject}` : `${key}: ${subject}`;
  const bodies = [
    "",
    "",
    "",
    "\n\nCovered by a regression test.",
    "\n\nNo behaviour change.",
    "\n\nFollow-up to the previous commit.",
    "\n\nNoticed while profiling."
  ];
  return head + bodies[Math.floor(rand() * bodies.length)];
}

/* ------------------------------------------------------------------ *
 * Diurnal weights, so commits land in waking hours with a morning peak.
 * ------------------------------------------------------------------ */
const diurnal = config.diurnal ?? Array.from({ length: 24 }, () => 1);
const hourStart = Number(config.workdayStartHour ?? 0);
const hourEnd = Number(config.workdayEndHour ?? 23);
const hourWeights = [];
let hourWeightSum = 0;
for (let h = hourStart; h <= hourEnd; h += 1) {
  const w = diurnal[h % 24] ?? 1;
  hourWeights.push({ hour: h, weight: w });
  hourWeightSum += w;
}

function pickHour() {
  let r = rand() * hourWeightSum;
  for (const { hour, weight } of hourWeights) {
    r -= weight;
    if (r <= 0) return hour;
  }
  return hourWeights[hourWeights.length - 1].hour;
}

/* ------------------------------------------------------------------ *
 * The layout: a two-state Markov chain over each year.
 *
 *   EMPTY --enter--> WORKING --stay--> WORKING --leave--> EMPTY
 *
 * `stay` sets how long a streak of working days runs — a geometric tail,
 * so streaks are usually a few days and occasionally a long grind.
 * `enter` is tuned per month, which is how summer ends up carrying more
 * working days as well as heavier ones.
 *
 * On top of that sits one deliberate deep break per year: the
 * "I did not touch this for months" stretch.
 * ------------------------------------------------------------------ */
const STAY = Math.min(0.95, Math.max(0.3, Number(noise.runPersistence ?? 0.72)));

const seasonFactors = buildSeasonFactors();
const dowFactors = buildDowFactors();

const episodeLevel = new Array(totalDays).fill(0);
const hiatusLengths = [];
const episodes = [];
const yearActive = new Map();
const yearBounds = new Map();

const years = [];
for (let i = 0; i < totalDays; i += 1) {
  const year = new Date(startMs + i * DAY_MS).getUTCFullYear();
  if (years.length === 0 || years[years.length - 1] !== year) years.push(year);
}

for (const year of years) {
  const yearStart = Math.round((Date.UTC(year, 0, 1) - startMs) / DAY_MS);
  const yearEnd = Math.min(
    totalDays,
    Math.round((Date.UTC(year + 1, 0, 1) - startMs) / DAY_MS)
  );
  const yearDays = yearEnd - yearStart;
  if (yearDays <= 0) continue;
  yearBounds.set(year, { yearStart, yearEnd });

  const activity = Math.min(0.98, Math.max(0.01, yearActivityAt(year)));
  const activeTarget = Math.max(1, Math.round(yearDays * activity));

  // Weight each month by the season, so summer claims more of the year's
  // working days than it gives away to the rest of the year.
  const monthDays = new Map();
  const monthWeight = new Map();
  for (let i = yearStart; i < yearEnd; i += 1) {
    const m = new Date(startMs + i * DAY_MS).getUTCMonth() + 1;
    monthDays.set(m, (monthDays.get(m) ?? 0) + 1);
    monthWeight.set(m, (monthWeight.get(m) ?? 0) + seasonFactors[i]);
  }
  let weightTotal = 0;
  for (const w of monthWeight.values()) weightTotal += w;

  // `enter` probability per month, derived from the target working
  // fraction for that month.
  const enter = new Map();
  const monthTarget = new Map();
  const monthActual = new Map();
  const monthElapsed = new Map();
  for (const [m, days] of monthDays) {
    const share = (monthWeight.get(m) ?? 1) / (weightTotal || 1);
    const targetActive = activeTarget * share;
    monthTarget.set(m, targetActive);
    monthActual.set(m, 0);
    monthElapsed.set(m, 0);
    const f = Math.min(0.97, Math.max(0.01, targetActive / days));
    enter.set(m, (f * (1 - STAY)) / (1 - f));
  }

  // Where the deep break lands.
  const bigBreakMax = Math.min(
    Number(noise.bigBreakMaxDays ?? 140),
    Math.round(yearDays * Number(noise.bigBreakMaxFraction ?? 0.35))
  );
  let bigBreak = 0;
  let bigBreakStart = -1;
  if (rand() < Number(noise.bigBreakChance ?? 0.55)) {
    const draw = Math.round(
      lognormal(Number(noise.bigBreakMedianDays ?? 30), Number(noise.bigBreakSpread ?? 0.9))
    );
    bigBreak = Math.max(0, Math.min(draw, bigBreakMax, yearDays - activeTarget));
    if (bigBreak > 0) bigBreakStart = randInt(yearStart, Math.max(yearStart, yearEnd - bigBreak));
  }

  // Walk the chain.
  const yearStats = { active: 0, days: yearDays, fraction: activity };
  let working = rand() < 0.5;
  let runStart = -1;
  let lastRunEnd = yearStart;
  let runLevel = 0;

  for (let i = yearStart; i < yearEnd; i += 1) {
    const month = new Date(startMs + i * DAY_MS).getUTCMonth() + 1;
    const inBreak = bigBreak > 0 && i >= bigBreakStart && i < bigBreakStart + bigBreak;

    if (inBreak) {
      working = false;
    } else {
      // Feedback, at two levels.
      //
      // The year-level term keeps the chain near its annual budget — a
      // short year otherwise wanders far from the target.
      //
      // The month-level term is what makes the seasonal weighting stick.
      // Without it the chain can drift into a long empty stretch and skip
      // a whole month, and summer ends up with nothing in it.
      const expected = (activeTarget * (i - yearStart + 1)) / yearDays;
      const deficit = (expected - yearStats.active) / Math.max(1, expected);

      const elapsed = (monthElapsed.get(month) ?? 0) + 1;
      monthElapsed.set(month, elapsed);
      const mTarget = monthTarget.get(month) ?? 1;
      const mExpected = (mTarget * elapsed) / Math.max(1, monthDays.get(month) ?? 1);
      const mDeficit = (mExpected - (monthActual.get(month) ?? 0)) / Math.max(1, mExpected);

      let pEnter = enter.get(month) ?? 0;
      const push = Math.max(deficit, mDeficit * Number(noise.monthFeedbackGain ?? 0));
      if (push >= 0) pEnter = Math.min(0.97, pEnter * (1 + 4 * push));
      else pEnter = Math.max(0.005, pEnter * (1 + 2 * push));
      working = working ? rand() < STAY : rand() < pEnter;
    }

    if (working) {
      if (runStart < 0) {
        // a new streak begins — give it its own level
        runStart = i;
        runLevel = unitLognormal(Number(noise.episodeLevelSpread ?? 0.55));
      }
      episodeLevel[i] = runLevel;
      yearStats.active += 1;
      monthActual.set(month, (monthActual.get(month) ?? 0) + 1);
    } else {
      if (runStart >= 0) {
        episodes.push({ start: runStart, length: i - runStart, level: runLevel, year });
        hiatusLengths.push(i - lastRunEnd);
        lastRunEnd = i;
        runStart = -1;
      }
    }
  }
  if (runStart >= 0) {
    episodes.push({ start: runStart, length: yearEnd - runStart, level: runLevel, year });
    hiatusLengths.push(yearEnd - lastRunEnd);
  }
  if (bigBreak > 0) hiatusLengths.push(bigBreak);

  yearStats.fraction = yearStats.active / yearDays;
  yearActive.set(year, yearStats);
}

/* Re-centre each year's episode levels on a mean of 1. The *relative*
 * difference between a frantic episode and a grindy one is what the graph
 * shows, so that stays exactly as drawn — but without this, one unlucky
 * year could average 0.6x and drown out the trend. */
for (const [year, { yearStart, yearEnd }] of yearBounds) {
  let sum = 0;
  let n = 0;
  for (let i = yearStart; i < yearEnd; i += 1) {
    if (episodeLevel[i] > 0) {
      sum += episodeLevel[i];
      n += 1;
    }
  }
  if (n === 0 || sum === 0) continue;
  const mean = sum / n;
  for (let i = yearStart; i < yearEnd; i += 1) {
    if (episodeLevel[i] > 0) episodeLevel[i] /= mean;
  }
}

const activeDays = episodeLevel.filter((v) => v > 0).length;
const activeFraction = activeDays / totalDays;

/* ------------------------------------------------------------------ *
 * Per-day intensity
 * ------------------------------------------------------------------ */

/**
 * Re-centre the season and weekday factors on each year's *active* days.
 * The shape survives untouched — summer still carries the heavy days and
 * weekends still stay light — but the yearly total lands on its target
 * instead of drifting with wherever the streaks happened to fall.
 */
function normalizeOverActiveDays(factors) {
  for (const [, { yearStart, yearEnd }] of yearBounds) {
    let sum = 0;
    let n = 0;
    for (let i = yearStart; i < yearEnd; i += 1) {
      if (episodeLevel[i] > 0) {
        sum += factors[i];
        n += 1;
      }
    }
    if (n === 0 || sum === 0) continue;
    const mean = sum / n;
    for (let i = yearStart; i < yearEnd; i += 1) {
      if (episodeLevel[i] > 0) factors[i] /= mean;
    }
  }
}

normalizeOverActiveDays(seasonFactors);
normalizeOverActiveDays(dowFactors);

const burst = new Array(totalDays).fill(0);
for (let i = 0; i < totalDays; i += 1) {
  if (episodeLevel[i] === 0) continue;
  // A "marathon day" — the kind where someone lands a big feature.
  if (rand() < Number(noise.marathonChance ?? 0.06)) {
    burst[i] = lognormal(Number(noise.marathonMultiplier ?? 5), 0.6);
  } else {
    burst[i] = unitLognormal(Number(noise.burstSpread ?? 0.7));
  }
}

/* Same re-centring for the burst multiplier, per year. */
for (const [year, { yearStart, yearEnd }] of yearBounds) {
  let sum = 0;
  let n = 0;
  for (let i = yearStart; i < yearEnd; i += 1) {
    if (burst[i] > 0) {
      sum += burst[i];
      n += 1;
    }
  }
  if (n === 0 || sum === 0) continue;
  const mean = sum / n;
  for (let i = yearStart; i < yearEnd; i += 1) {
    if (burst[i] > 0) burst[i] /= mean;
  }
}

/* A little honest year-to-year wobble, so the ramp is a trend and not a
 * straight line — but far too small to invert it. */
const yearFactor = new Map();
for (const year of years) {
  yearFactor.set(year, Math.exp(normal() * Number(noise.yearVariation ?? 0.08)));
}

const schedule = [];
const perYear = new Map();
const perMonth = new Map();
let totalCommits = 0;
let workstream = pickWorkstream();
let workstreamLeft = randInt(2, 9);

/* ---- Intensities first, so each year can be rescaled to its target ---- */
const intensity = new Array(totalDays).fill(0);
for (let i = 0; i < totalDays; i += 1) {
  if (episodeLevel[i] <= 0) continue;
  const year = new Date(startMs + i * DAY_MS).getUTCFullYear();
  const base = yearIntensityAt(year) * (yearFactor.get(year) ?? 1);
  const yearFraction = yearActive.get(year)?.fraction ?? activeFraction;
  intensity[i] =
    (base / Math.max(yearFraction, 0.01)) *
    episodeLevel[i] *
    burst[i] *
    seasonFactors[i] *
    dowFactors[i];
}

/* Rescale each year so its intensities sum to the year's target. The
 * day-to-day spread is untouched — only the level is pinned, so the
 * yearly totals land where the trend says they should and the randomness
 * stays in the individual days. */
for (const [year, { yearStart, yearEnd }] of yearBounds) {
  const target = yearIntensityAt(year) * (yearFactor.get(year) ?? 1) * (yearEnd - yearStart);
  let sum = 0;
  for (let i = yearStart; i < yearEnd; i += 1) sum += intensity[i];
  if (sum <= 0 || target <= 0) continue;
  const scale = target / sum;
  for (let i = yearStart; i < yearEnd; i += 1) intensity[i] *= scale;
}

/* ---- Sample the daily counts ---- */
const dailyCounts = new Array(totalDays).fill(0);
const cap = Number(noise.maxCommitsPerDayCap ?? 45);

for (let i = 0; i < totalDays; i += 1) {
  if (intensity[i] <= 0) continue;
  let count = negativeBinomial(intensity[i], Number(noise.dispersion ?? 1.7));
  if (count > cap) count = cap;
  dailyCounts[i] = count;
}

/* Pin each year to its target total.
 *
 * Sampling the days independently leaves the *year* with a fair amount of
 * variance, which is enough to make one year come out quieter than the one
 * before it — which would undo the trend. Rescaling the drawn counts to
 * the year's target keeps every day's relative weight (the shape of the
 * distribution is untouched) while putting the level exactly where the
 * trend says it belongs. */
for (const [year, { yearStart, yearEnd }] of yearBounds) {
  const target = Math.round(
    yearIntensityAt(year) * (yearFactor.get(year) ?? 1) * (yearEnd - yearStart)
  );
  let actual = 0;
  for (let i = yearStart; i < yearEnd; i += 1) actual += dailyCounts[i];
  if (actual <= 0 || target <= 0) continue;

  const scale = target / actual;
  for (let i = yearStart; i < yearEnd; i += 1) {
    if (dailyCounts[i] <= 0) continue;
    let c = Math.round(dailyCounts[i] * scale);
    if (c < 1) c = 1;
    if (c > cap) c = cap;
    dailyCounts[i] = c;
  }

  // Nudge the remaining difference across the working days.
  let diff = target;
  for (let i = yearStart; i < yearEnd; i += 1) diff -= dailyCounts[i];
  const working = [];
  for (let i = yearStart; i < yearEnd; i += 1) if (dailyCounts[i] > 0) working.push(i);
  let guard = 0;
  while (diff !== 0 && working.length > 0 && guard < 100000) {
    guard += 1;
    const idx = working[randInt(0, working.length - 1)];
    if (diff > 0 && dailyCounts[idx] < cap) {
      dailyCounts[idx] += 1;
      diff -= 1;
    } else if (diff < 0 && dailyCounts[idx] > 1) {
      dailyCounts[idx] -= 1;
      diff += 1;
    }
  }
}

for (let i = 0; i < totalDays; i += 1) {
  const dayMs = startMs + i * DAY_MS;
  const date = new Date(dayMs);
  const year = date.getUTCFullYear();

  workstreamLeft -= 1;
  if (workstreamLeft <= 0) {
    workstream = pickWorkstream();
    workstreamLeft = randInt(2, 9);
  }

  const count = dailyCounts[i];

  const month = `${year}-${pad(date.getUTCMonth() + 1)}`;
  if (!perYear.has(year)) perYear.set(year, { commits: 0, days: 0, active: 0 });
  if (!perMonth.has(month)) perMonth.set(month, { commits: 0, days: 0, active: 0 });

  const y = perYear.get(year);
  y.commits += count;
  y.days += 1;
  if (count > 0) y.active += 1;

  const mo = perMonth.get(month);
  mo.commits += count;
  mo.days += 1;
  if (count > 0) mo.active += 1;

  totalCommits += count;
  schedule.push({ dayMs, count, workstream });
}

/* ------------------------------------------------------------------ *
 * Report
 * ------------------------------------------------------------------ */
const dayTotals = schedule.map((d) => d.count);
const activeDayCount = dayTotals.filter((c) => c > 0).length;
const maxDay = Math.max(...dayTotals);
const mean = totalCommits / totalDays;
const variance = dayTotals.reduce((s, c) => s + (c - mean) ** 2, 0) / totalDays;
const sd = Math.sqrt(variance);

const longHiatuses = hiatusLengths.filter((h) => h >= 14).sort((a, b) => b - a);
const hiatusMax = Math.max(...hiatusLengths);

console.log(`Range        ${config.startDate} → ${config.endDate}  (${totalDays} days, ${offset})`);
console.log(`Episodes     ${episodes.length} working stretches, ${activeDays} active days (${(activeFraction * 100).toFixed(1)}%)`);
console.log(
  `Hiatuses     ${hiatusLengths.length} breaks, longest ${hiatusMax}d, ${longHiatuses.length} of 14d+, ` +
    `max ${longHiatuses.slice(0, 5).join("/")}d`
);
console.log(`Summer       months ${[...summerMonths].join(",")} ×${noise.summerFactor}`);
console.log(`Planned      ${totalCommits} commits`);
console.log(
  `Spread       mean ${mean.toFixed(2)}/day, sd ${sd.toFixed(2)}, max ${maxDay}, ` +
    `active ${activeDayCount}/${totalDays} days (${((activeDayCount / totalDays) * 100).toFixed(1)}%)`
);

console.log("\nYear   Days   Active   Commits   /day   sd");
for (const [year, info] of [...perYear.entries()].sort((a, b) => a[0] - b[0])) {
  const counts = schedule
    .filter((d) => new Date(d.dayMs).getUTCFullYear() === year)
    .map((d) => d.count);
  const m = info.commits / info.days;
  const v = counts.reduce((s, c) => s + (c - m) ** 2, 0) / info.days;
  const active = counts.filter((c) => c > 0);
  console.log(
    `${year}   ${String(info.days).padStart(4)}   ${String(info.active).padStart(6)}   ` +
      `${String(info.commits).padStart(7)}   ${m.toFixed(2).padStart(5)}   ${Math.sqrt(v).toFixed(2).padStart(5)}   ` +
      `perActive ${(info.commits / Math.max(1, active.length)).toFixed(1)}`
  );
}

console.log("\nactive-day count distribution");
{
  const hist = new Map();
  for (const d of schedule) {
    if (d.count <= 0) continue;
    hist.set(d.count, (hist.get(d.count) ?? 0) + 1);
  }
  const keys = [...hist.keys()].sort((a, b) => a - b);
  const width = Math.max(...keys) > 30 ? 5 : 1;
  const buckets = new Map();
  for (const k of keys) {
    const b = width === 1 ? String(k) : `${Math.floor((k - 1) / width) * width + 1}-${Math.floor((k - 1) / width) * width + width}`;
    buckets.set(b, (buckets.get(b) ?? 0) + hist.get(k));
  }
  const max = Math.max(...buckets.values());
  for (const [b, c] of [...buckets.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    console.log(`  ${b.padStart(6)} | ${String(c).padStart(4)} ${"#".repeat(Math.round((c / max) * 50))}`);
  }
}

console.log("\nMonth   Commits   Active");
for (const [month, info] of [...perMonth.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.log(`${month}   ${String(info.commits).padStart(7)}   ${String(info.active).padStart(6)}`);
}

if (PLAN_ONLY) {
  console.log("\n--plan given, nothing was written.");
  process.exit(0);
}

/* ------------------------------------------------------------------ *
 * Apply
 * ------------------------------------------------------------------ */
if (!fs.existsSync(path.join(ROOT, ".git"))) {
  console.error("Not a git repository. Run `git init` first.");
  process.exit(1);
}

function git(args, env = {}) {
  return execFileSync("git", args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function commitAt(isoDate, message) {
  const env = {
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
    GIT_AUTHOR_NAME: config.author?.name ?? "MdRezaV",
    GIT_AUTHOR_EMAIL: config.author?.email ?? "37976092+MdRezaV@users.noreply.github.com",
    GIT_COMMITTER_NAME: config.author?.name ?? "MdRezaV",
    GIT_COMMITTER_EMAIL: config.author?.email ?? "37976092+MdRezaV@users.noreply.github.com"
  };
  git(
    ["commit", "-a", "--allow-empty", "--no-gpg-sign", "--no-verify", "--quiet", "-m", message],
    env
  );
}

function isoStamp(dayMs, hour, minute, second) {
  const d = new Date(dayMs);
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `T${pad(hour)}:${pad(minute)}:${pad(second)}${offset}`
  );
}

/**
 * Split a day's commits into short sessions. A session is one sitting at the
 * keyboard, so it reuses one message — the way a real burst of commits
 * looks, rather than one new message per commit.
 */
function sessionsFor(count) {
  const sessions = [];
  let left = count;
  let previous = null;
  while (left > 0) {
    const size = Math.min(left, randInt(1, 3));
    let message;
    if (previous && rand() < 0.55) {
      message = previous;
    } else {
      // Occasionally break out of the current workstream for one commit —
      // a drive-by fix in the middle of a feature sprint.
      message = makeMessage(currentWorkstream, rand() < 0.18);
    }
    previous = message;
    sessions.push({ size, message });
    left -= size;
  }
  return sessions;
}

let currentWorkstream = workstream;

// The bootstrap commit lands on the very first day of the range and carries
// the project files, so the history starts clean and in order.
const first = schedule[0];
const firstIso = isoStamp(first.dayMs, 9, 17, 3);
// Write data.json *before* staging, otherwise it stays untracked and
// `git commit -a` has nothing to record on the following commits.
fs.writeFileSync(DATA_PATH, `${JSON.stringify({ date: firstIso })}\n`);
git(["add", "-A"]);
commitAt(firstIso, "chore: bootstrap commit-graph generator");
console.log(`\n✓ bootstrap commit ${firstIso}`);
totalCommits += 1;

let made = 0;
const started = Date.now();

for (let i = 1; i < schedule.length; i += 1) {
  const { dayMs, count } = schedule[i];
  if (count === 0) continue;

  currentWorkstream = schedule[i].workstream;
  const used = new Set();

  for (const session of sessionsFor(count)) {
    const message = session.message;
    for (let k = 0; k < session.size; k += 1) {
      let second = 0;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const h = pickHour();
        const mi = randInt(0, 59);
        const s = randInt(0, 59);
        const stamp = h * 3600 + mi * 60 + s;
        if (!used.has(stamp)) {
          second = stamp;
          break;
        }
      }
      while (used.has(second)) second = (second + 1) % 86400;
      used.add(second);

      const h = Math.floor(second / 3600);
      const mi = Math.floor((second % 3600) / 60);
      const s = second % 60;
      const iso = isoStamp(dayMs, h, mi, s);
      fs.writeFileSync(DATA_PATH, `${JSON.stringify({ date: iso })}\n`);
      commitAt(iso, message);
      made += 1;
    }
  }

  if (made % 400 === 0) {
    const rate = Math.round(made / ((Date.now() - started) / 1000));
    console.log(`  … ${made} commits (${rate}/s)`);
  }
}

const total = made + 1;
const head = git(["log", "-1", "--format=%H|%ad|%s", "--date=iso"]).trim();
console.log(`\n✓ ${total} commits created in ${Math.round((Date.now() - started) / 1000)}s`);
console.log(`✓ HEAD ${head}`);
