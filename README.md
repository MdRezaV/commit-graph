# commit-graph

Generates a Git commit history whose volume **gradually increases** over a
configured date range, so the GitHub contribution graph fills in smoothly
instead of appearing in one block.

Everything is driven by [`config.json`](./config.json) — no code edits
required to change the range, the trend, the density or the texture.

## Quick start

```bash
node index.js --plan     # preview the schedule (writes nothing)
node index.js            # build the history
git push origin main
```

`node verify.js` measures the result — the daily-count distribution, the
autocorrelation, the empty stretches, the weekday/weekend split and the
seasonal curve — so you can confirm the history actually looks like a human's.

## Configuration

### `yearIntensity` — the trend

Commits **per calendar day** for each year. Years in between are
interpolated; years past the last entry continue with the same absolute
slope, so extending `endDate` keeps growing instead of flat-lining.

```json
"yearIntensity": {
  "2020": 0.020, "2021": 0.032, "2022": 0.055, "2023": 0.090,
  "2024": 0.160, "2025": 0.620, "2026": 0.880
}
```

### `yearActivity` — how many days are working days

The fraction of each year's days that carry any activity at all.

```json
"yearActivity": {
  "2020": 0.060, "2021": 0.070, "2022": 0.085, "2023": 0.100,
  "2024": 0.120, "2025": 0.110, "2026": 0.150
}
```

### Everything else

| Key | Default | What it does |
| --- | --- | --- |
| `startDate` | `2020-01-01` | First day of the generated history. |
| `endDate` | `2026-05-31` | Last day of the generated history. |
| `timezoneOffset` | `+03:30` | Offset used for every generated timestamp. |
| `workdayStartHour` / `workdayEndHour` | `6` / `23` | Window the commit times are drawn from. |
| `diurnal` | 24 weights | Per-hour likelihood of a commit — a morning peak, a second evening peak, nothing at 3am. |
| `author.name` / `author.email` | — | Identity written on every commit. Use a `users.noreply.github.com` address so GitHub attributes the commits to your account. |
| `seed` | `20240501` | PRNG seed. Same seed + same config = identical history. |

### `noise` — the texture

| Key | Default | What it does |
| --- | --- | --- |
| `runPersistence` | `0.72` | How long a streak of working days runs. Higher = longer streaks. |
| `monthFeedbackGain` | `2` | How hard the layout is pushed to hit each month's share of the year. This is what makes the seasonal weighting stick instead of drifting. |
| `episodeLevelSpread` | `0.55` | How much a streak varies from the norm — a frantic week next to a grindy one. |
| `burstSpread` | `0.70` | Day-to-day swing inside a streak. |
| `marathonChance` | `0.06` | Chance a working day is a big one. |
| `marathonMultiplier` | `5` | How much bigger a marathon day is. |
| `dispersion` | `1.2` | Extra variance in the daily count. Lower = tighter, higher = more outliers. |
| `weekendFactor` | `0.40` | Multiplier applied to Saturday and Sunday. |
| `summerMonths` | `[6, 7, 8]` | Which months count as summer. |
| `summerFactor` | `1.5` | Summer boost — applied to both *how many* working days and *how big* they are. |
| `bigBreakChance` | `0.80` | Chance a year contains a deep break. |
| `bigBreakMedianDays` | `45` | Median length of a deep break. |
| `bigBreakSpread` | `1.1` | Tail weight of the deep-break length. |
| `bigBreakMaxDays` | `140` | Hard ceiling on a deep break. |
| `bigBreakMaxFraction` | `0.35` | Ceiling on a deep break as a share of the year. |
| `yearVariation` | `0.08` | Small random wobble per year, so the ramp is a trend and not a straight line. |
| `maxCommitsPerDayCap` | `45` | Hard ceiling on a single day. |

## How the model works

The volume is **not** a smooth curve, and it is **not** uniform noise either.
Real history is *episodic*: a person works hard for a few days, wanders off,
comes back for a fortnight, then disappears for months.

**1. The layout — a two-state Markov chain over each year.**

```
EMPTY --enter--> WORKING --stay--> WORKING --leave--> EMPTY
```

`runPersistence` sets how long a streak runs (a geometric tail, so most
streaks are a few days and a few are a grind). `enter` is tuned per month,
which is how summer ends up carrying more working days as well as heavier
ones. Two feedback terms keep the chain honest: a year-level term so the
realised number of working days on a short year does not wander far from the
target, and a month-level term (`monthFeedbackGain`) so a month cannot be
skipped entirely — without it the chain drifts into a long empty stretch and
summer ends up with nothing in it.

**2. Deep breaks.** Once or twice a year the layout forces a contiguous run
of empty days, drawn from a heavy tail: usually a few weeks, occasionally
three or four months. This is the single most human thing about a real
contribution graph — the blank block you get after a project ends, a job
starts, or life takes over.

**3. The count on a working day.** Each working day draws a multiplier
(streak level × burst × season × weekday) and then samples a **negative
binomial** from it. Because it is overdispersed, one day can be 0 or 25
without contradicting the trend — which is what real data looks like, and
what a plain rounded mean can never produce.

**4. Pinning the year.** Two things are pinned so the trend always holds:

* The streak level, the burst, the season and the weekday factors are each
  re-centred on a mean of 1 across that year's working days. The *relative*
  difference between a frantic week and a grindy one is what the graph shows,
  so that survives untouched — but without this, one unlucky year could
  average 0.6× and drown out the trend.
* Once the days are drawn, the year's counts are rescaled to land exactly on
  `yearIntensity`. Sampling days independently leaves a year with enough
  variance to come out quieter than the one before it, which would undo the
  ramp. Rescaling keeps every day's relative weight — the shape of the
  distribution is untouched — and puts the level where the trend says it goes.

The result is that the year-on-year totals are guaranteed to increase, while
the individual days stay genuinely random: a working day can carry 1 commit
or 45, and the same year will contain both.

On top of that:

- **Summer.** `summerFactor` applies twice: summer months claim more of the
  year's working days *and* each of those days carries more commits.
- **Workstreams.** Every 2–9 days the developer switches to a different kind
  of work (feature → fix → refactor → …), so message types cluster the way
  they do in a real repository instead of cycling through a list. One commit
  in six breaks out of the current workstream, the way a drive-by fix does.
- **Sessions.** Commits are grouped into 1–3 commit sessions sharing a single
  message, the way one sitting at the keyboard actually produces a burst.

## Details that matter

- **Unique timestamps.** Each commit gets its own second inside its day, so
  GitHub never collapses two commits into one square.
- **Author *and* committer dates are backdated.** Both are set explicitly via
  `GIT_AUTHOR_DATE` / `GIT_COMMITTER_DATE`; GitHub renders the commit on the
  day it happened.
- **One push at the end.** Committing 2000 times and pushing once is far
  faster than pushing per commit.
- **Deterministic.** The seeded PRNG means you can tweak one knob and get a
  history that differs only where you changed it.

## Re-running

The generator creates commits on top of whatever is already in the working
tree. To rebuild from scratch:

```bash
rm -rf .git && git init -b main
git remote add origin git@github.com:<user>/<repo>.git
node index.js && git push -f origin main
```

## A note on GitHub's contribution graph

GitHub's profile graph only renders the **last 53 weeks**. Commits older than
that still exist in the repository history and count toward the graph, but
they will not be visible on the profile page itself. To keep the visible
window filled, set `endDate` close to today and add the year to
`yearIntensity` / `yearActivity`.

### Private repositories

Commits in a **private** repository still count toward your contribution
graph — but only if *Settings → Public profile → Include private
contributions* is enabled on your account. The days show up as squares on
the graph; only the repository names stay hidden from other people.

This repository is set to private for exactly that reason:

```bash
gh api -X PATCH repos/MdRezaV/commit-graph -f visibility=private
```

Two things still have to be right for the commits to be attributed to you:

- the commit author email must be one GitHub knows for your account —
  `37976092+MdRezaV@users.noreply.github.com` is the canonical form;
- the commits must be reachable from the repository's default branch.

### Extending the range

The trend tables are interpolated, and years past the last entry continue
with the same absolute slope. Extending the range is a rebuild:

```bash
# 1. point endDate at today and add the new year to both tables
sed -i 's/"endDate": ".*"/"endDate": "2026-12-09"/' config.json

# 2. rebuild from scratch (~20s for ~2200 commits)
rm -rf .git && git init -b main
git remote add origin git@github.com:<user>/<repo>.git
node index.js

# 3. replace the history on GitHub
git push -f origin main
```

Preview the new shape before rebuilding with `node index.js --plan`.

---

Built from [DexxZone/GitHub-Commit-Generator](https://github.com/DexxZone/GitHub-Commit-Generator).
