import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    MINUTE_MS,
    intervalsOverlap,
    findFirstConflict,
    mergeIntervals,
    subtractIntervals,
    generateCandidateStarts,
    compareByProximity,
    selectTopK,
    computeRankedAlternatives
} from "../src/services/intervalScheduling.js";

const M = MINUTE_MS;
const iv = (s, e) => ({ start: s * M, end: e * M }); // minutes since midnight

// Deterministic pseudo-random generator (mulberry32) for property tests.
const rng = (seed) => () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const randomIntervals = (rand, n, span = 1440, maxLen = 120) =>
    Array.from({ length: n }, () => {
        const s = Math.floor(rand() * span);
        return iv(s, s + 5 + Math.floor(rand() * maxLen));
    });

describe("SCH-01..05 Overlap predicate and conflict scan", () => {
    test("SCH-01 overlapping intervals conflict", () => {
        assert.equal(intervalsOverlap(iv(600, 630), iv(615, 645)), true);
    });
    test("SCH-02 adjacent intervals do NOT conflict (half-open)", () => {
        assert.equal(intervalsOverlap(iv(600, 630), iv(630, 660)), false);
        assert.equal(intervalsOverlap(iv(630, 660), iv(600, 630)), false);
    });
    test("SCH-03 containment conflicts in both directions", () => {
        assert.equal(intervalsOverlap(iv(600, 720), iv(630, 640)), true);
        assert.equal(intervalsOverlap(iv(630, 640), iv(600, 720)), true);
    });
    test("SCH-04 different durations: a 60-min booking clashes with a later 15-min one", () => {
        const existing = [iv(540, 555), iv(645, 660)];
        assert.deepEqual(findFirstConflict(iv(600, 660), existing), iv(645, 660));
        assert.equal(findFirstConflict(iv(600, 630), existing), null);
    });
    test("SCH-05 empty schedule never conflicts", () => {
        assert.equal(findFirstConflict(iv(0, 30), []), null);
    });
});

describe("SCH-06..09 Interval merge and subtraction", () => {
    test("SCH-06 merge coalesces overlapping and adjacent intervals, drops invalid ones", () => {
        const merged = mergeIntervals([iv(60, 90), iv(0, 30), iv(30, 45), iv(80, 120), iv(200, 200)]);
        assert.deepEqual(merged, [iv(0, 45), iv(60, 120)]);
    });
    test("SCH-07 subtraction carves busy periods out of a window", () => {
        const free = subtractIntervals([iv(540, 720)], [iv(600, 630), iv(660, 690)]);
        assert.deepEqual(free, [iv(540, 600), iv(630, 660), iv(690, 720)]);
    });
    test("SCH-08 busy interval spanning two windows is subtracted from both", () => {
        const free = subtractIntervals([iv(540, 600), iv(590, 700), iv(800, 900)], [iv(580, 820)]);
        assert.deepEqual(free, [iv(540, 580), iv(820, 900)]);
    });
    test("SCH-09 property: subtraction matches a minute-by-minute brute force (200 random cases)", () => {
        const rand = rng(42);
        for (let c = 0; c < 200; c++) {
            const windows = randomIntervals(rand, 1 + Math.floor(rand() * 4), 1300, 300);
            const busy = randomIntervals(rand, Math.floor(rand() * 10));
            const free = subtractIntervals(windows, busy);
            for (let m = 0; m < 1600; m++) {
                const t = m * M + 1; // probe inside minute m
                const inWindow = windows.some(w => w.start <= t && t < w.end);
                const inBusy = busy.some(b => b.start <= t && t < b.end);
                const inFree = free.some(f => f.start <= t && t < f.end);
                assert.equal(inFree, inWindow && !inBusy, `case ${c}, minute ${m}`);
            }
            // output is sorted and disjoint
            for (let i = 1; i < free.length; i++) assert.ok(free[i - 1].end <= free[i].start);
        }
    });
});

describe("SCH-10..14 Candidate generation and ranking", () => {
    test("SCH-10 candidates are grid-aligned and fit the full duration", () => {
        const starts = generateCandidateStarts([iv(545, 660)], 45 * M, 30 * M);
        assert.deepEqual(starts.map(s => s / M), [570, 600]); // 630 + 45 = 675 > 660, so it does not fit
    });
    test("SCH-11 free interval shorter than the duration yields no candidates", () => {
        assert.deepEqual(generateCandidateStarts([iv(600, 620)], 30 * M, 30 * M), []);
    });
    test("SCH-12 notBefore excludes past slots", () => {
        const starts = generateCandidateStarts([iv(540, 720)], 30 * M, 30 * M, 610 * M);
        assert.equal(starts[0] / M, 630);
    });
    test("SCH-13 ranking: nearest first, equal distance broken by earlier start", () => {
        const cmp = compareByProximity(600 * M);
        const ranked = [540, 660, 630, 570, 720].map(x => x * M).sort(cmp).map(x => x / M);
        assert.deepEqual(ranked, [570, 630, 540, 660, 720]);
    });
    test("SCH-14 property: bounded-heap top-K equals full sort + slice (300 random cases)", () => {
        const rand = rng(7);
        for (let c = 0; c < 300; c++) {
            const n = Math.floor(rand() * 60);
            const items = Array.from({ length: n }, () => Math.floor(rand() * 48) * 30 * M);
            const req = Math.floor(rand() * 1440) * M;
            const k = 1 + Math.floor(rand() * 7);
            const cmp = compareByProximity(req);
            assert.deepEqual(selectTopK(items, k, cmp), [...items].sort(cmp).slice(0, k));
        }
    });
});

describe("SCH-15..17 End-to-end alternative pipeline", () => {
    const windows = [iv(540, 720), iv(840, 1020)]; // 09:00-12:00, 14:00-17:00
    test("SCH-15 returns at most 5 ranked, conflict-free slots", () => {
        const busy = [iv(600, 660), iv(870, 900)];
        const alts = computeRankedAlternatives({ windows, busy, durationMs: 30 * M, requestedStart: 600 * M });
        assert.ok(alts.length <= 5);
        assert.deepEqual(alts.map(a => a / M), [570, 540, 660, 690, 840]);
        for (const a of alts) assert.equal(findFirstConflict({ start: a, end: a + 30 * M }, busy), null);
    });
    test("SCH-16 fully booked / blocked day returns no alternatives", () => {
        const alts = computeRankedAlternatives({ windows, busy: [iv(0, 1440)], durationMs: 30 * M, requestedStart: 600 * M });
        assert.deepEqual(alts, []);
    });
    test("SCH-17 patient's own appointment elsewhere is excluded from suggestions", () => {
        const doctorBusy = [iv(600, 630)];
        const patientBusy = [iv(570, 600), iv(630, 660)]; // patient busy right around the request
        const alts = computeRankedAlternatives({
            windows, busy: [...doctorBusy, ...patientBusy], durationMs: 30 * M, requestedStart: 600 * M
        });
        assert.deepEqual(alts.map(a => a / M), [540, 660, 690, 840, 870]);
    });
});
