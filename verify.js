#!/usr/bin/env node
/**
 * verify.js — measure the texture of a generated history.
 *
 *   node verify.js            analyse the history in the current directory
 */
import { execSync } from "node:child_process";

const log = (fmt) => execSync(fmt, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const dates = log("git log --format=%aI").trim().split("\n");
const subjects = log("git log --format=%s").trim().split("\n");
const start = new Date("2020-01-01T00:00:00Z");
const end = new Date("2026-05-31T00:00:00Z");
const n = Math.round((end - start) / 86400000) + 1;

const counts = new Array(n).fill(0);
const hours = new Array(24).fill(0);
for (const d of dates) {
  const day = Math.round((new Date(`${d.slice(0, 10)}T00:00:00Z`) - start) / 86400000);
  counts[day] += 1;
  hours[Number(d.slice(11, 13))] += 1;
}

const mean = counts.reduce((a, b) => a + b, 0) / n;
const sd = Math.sqrt(counts.reduce((s, c) => s + (c - mean) ** 2, 0) / n);
const active = counts.filter((c) => c > 0).length;

console.log(`commits           ${dates.length}`);
console.log(`days              ${n}`);
console.log(`active days       ${active} (${((active / n) * 100).toFixed(1)}%)`);
console.log(`mean/day          ${mean.toFixed(2)}   sd ${sd.toFixed(2)}   max ${Math.max(...counts)}`);

const hist = {};
counts.forEach((c) => (hist[c] = (hist[c] || 0) + 1));
console.log("\ndaily-count distribution");
Object.keys(hist)
  .map(Number)
  .sort((a, b) => a - b)
  .forEach((k) => {
    const bar = "#".repeat(Math.max(1, Math.round((hist[k] / n) * 220)));
    console.log(`  ${String(k).padStart(2)} | ${String(hist[k]).padStart(4)} ${bar}`);
  });

let num = 0;
let den = 0;
for (let i = 1; i < n; i += 1) {
  num += (counts[i] - mean) * (counts[i - 1] - mean);
  den += (counts[i - 1] - mean) ** 2;
}
console.log(`\nlag-1 autocorrelation   ${(num / den).toFixed(3)}`);

/* Active runs and the empty stretches between them. */
const runs = [];
const zeros = [];
let cur = 0;
let curZero = 0;
for (const c of counts) {
  if (c > 0) {
    cur += 1;
    if (curZero) {
      zeros.push(curZero);
      curZero = 0;
    }
  } else {
    curZero += 1;
    if (cur) {
      runs.push(cur);
      cur = 0;
    }
  }
}
if (cur) runs.push(cur);
if (curZero) zeros.push(curZero);
runs.sort((a, b) => a - b);
zeros.sort((a, b) => a - b);
const p = (arr, q) => arr[Math.min(arr.length - 1, Math.floor(arr.length * q))];
console.log(
  `active runs            ${runs.length}, median ${runs[Math.floor(runs.length / 2)]}d, longest ${runs[runs.length - 1]}d`
);
console.log(
  `empty stretches        ${zeros.length}, median ${zeros[Math.floor(zeros.length / 2)]}d, ` +
    `p90 ${p(zeros, 0.9)}d, longest ${zeros[zeros.length - 1]}d`
);
const monthish = zeros.filter((z) => z >= 30);
console.log(
  `  of which ${monthish.length} are 30d+ (${(monthish.length / 7).toFixed(1)} months): ` +
    monthish.sort((a, b) => b - a).slice(0, 8).join("/") + " days"
);

/* Weekday / weekend rhythm. */
let wk = 0;
let wn = 0;
let wkd = 0;
let wod = 0;
let wka = 0;
let wna = 0;
for (let i = 0; i < n; i += 1) {
  const dow = new Date(start.getTime() + i * 86400000).getUTCDay();
  const weekend = dow === 0 || dow === 6;
  if (weekend) {
    wod += 1;
    wn += counts[i];
    if (counts[i]) wna += 1;
  } else {
    wkd += 1;
    wk += counts[i];
    if (counts[i]) wka += 1;
  }
}
console.log(`weekdays               ${(wk / wkd).toFixed(2)} commits/day, ${((wka / wkd) * 100).toFixed(0)}% active`);
console.log(`weekends               ${(wn / wod).toFixed(2)} commits/day, ${((wna / wod) * 100).toFixed(0)}% active`);

/* Per-year summer / rest split. */
const byYearPre = new Map();
for (let i = 0; i < n; i += 1) {
  const dt = new Date(start.getTime() + i * 86400000);
  const y = dt.getUTCFullYear();
  if (!byYearPre.has(y))
    byYearPre.set(y, { summerC: 0, summerD: 0, otherC: 0, otherD: 0 });
  const e = byYearPre.get(y);
  if (dt.getUTCMonth() + 1 >= 6 && dt.getUTCMonth() + 1 <= 8) {
    e.summerC += counts[i];
    e.summerD += 1;
  } else {
    e.otherC += counts[i];
    e.otherD += 1;
  }
}
for (const e of byYearPre.values()) {
  e.summerPerDay = e.summerD ? e.summerC / e.summerD : 0;
  e.otherPerDay = e.otherD ? e.otherC / e.otherD : 0;
}

/* Seasonal rhythm — measured per calendar day, which is what the graph
 * actually shows. (Commits per *active* day is a biased metric: a low
 * intensity day that happens to produce zero commits drops out of the
 * denominator.) */
const summer = [];
const other = [];
for (let i = 0; i < n; i += 1) {
  const month = new Date(start.getTime() + i * 86400000).getUTCMonth() + 1;
  (month >= 6 && month <= 8 ? summer : other).push(counts[i]);
}
const sum = (a) => a.reduce((x, y) => x + y, 0);
console.log(
  `summer vs rest        ${(sum(summer) / summer.length).toFixed(2)} vs ` +
    `${(sum(other) / other.length).toFixed(2)} commits/calendar-day ` +
    `(${(sum(summer) / summer.length / (sum(other) / other.length)).toFixed(2)}x)`
);

console.log("\nper-year (summer premium)");
console.log("Year   summer/day   other/day   premium");
for (const [y, e] of byYearPre) {
  console.log(
    `${y}   ${e.summerPerDay.toFixed(2).padStart(10)}   ${e.otherPerDay.toFixed(2).padStart(10)}   ` +
      `${(e.summerPerDay / Math.max(0.001, e.otherPerDay)).toFixed(2)}x`
  );
}

console.log("\nhour of day");
const maxHour = Math.max(...hours);
for (let h = 0; h < 24; h += 1) {
  console.log(`  ${String(h).padStart(2)} | ${String(hours[h]).padStart(4)} ${"#".repeat(Math.round((hours[h] / maxHour) * 60))}`);
}

const types = subjects.map((s) => s.split(/[:(]/)[0]);
const typeRuns = [];
let c2 = 1;
for (let i = 1; i < types.length; i += 1) {
  if (types[i] === types[i - 1]) c2 += 1;
  else {
    typeRuns.push(c2);
    c2 = 1;
  }
}
typeRuns.push(c2);
typeRuns.sort((a, b) => a - b);
const mix = {};
types.forEach((t) => (mix[t] = (mix[t] || 0) + 1));
console.log(`\nmessage type mix       ${JSON.stringify(mix)}`);
console.log(
  `same-type runs          ${typeRuns.length}, median ${typeRuns[Math.floor(typeRuns.length / 2)]}, ` +
    `p90 ${typeRuns[Math.floor(typeRuns.length * 0.9)]}, max ${typeRuns[typeRuns.length - 1]}`
);
console.log(`distinct messages       ${new Set(subjects).size}`);

console.log("\nper-year");
const byYear = new Map();
for (let i = 0; i < n; i += 1) {
  const y = new Date(start.getTime() + i * 86400000).getUTCFullYear();
  if (!byYear.has(y)) byYear.set(y, { c: 0, d: 0, a: 0 });
  const e = byYear.get(y);
  e.c += counts[i];
  e.d += 1;
  if (counts[i]) e.a += 1;
}
console.log("Year   Days  Active  Commits   /day   Commits/activeDay");
for (const [y, e] of byYear) {
  console.log(
    `${y}   ${String(e.d).padStart(4)}   ${String(e.a).padStart(5)}   ${String(e.c).padStart(7)}   ` +
      `${(e.c / e.d).toFixed(2).padStart(5)}   ${(e.c / Math.max(1, e.a)).toFixed(2).padStart(8)}`
  );
}
