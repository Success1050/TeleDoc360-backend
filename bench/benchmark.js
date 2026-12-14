/**
 * Empirical complexity benchmark for TeleDoc360's core algorithms.
 *
 *   node bench/benchmark.js            -> bench/results/{results.json,results.csv}
 *   node bench/chart.js                -> bench/results/*.svg
 *
 * Every number comes from running the PRODUCTION functions imported below on
 * synthetic, seeded (reproducible) inputs. Nothing is estimated or typed in.
 * No database or network is involved, so the timings measure algorithmic
 * cost only, not end-to-end API latency.
 *
 * Method per (algorithm, n):
 *   - input built once, outside the timed region, from a fixed seed;
 *   - 5 untimed warm-up calls (lets V8's JIT compile the hot paths);
 *   - then timed calls until both >= MIN_REPS calls and >= MIN_TOTAL_MS have
 *     elapsed (capped at MAX_REPS); median, p95 and min are reported.
 *   - the empirical growth exponent is the least-squares slope of
 *     log(median) against log(n): ~1 means linear, ~2 quadratic.
 */
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    MINUTE_MS,
    findFirstConflict,
    computeRankedAlternatives,
    compareByProximity,
    intervalsOverlap
} from "../src/services/intervalScheduling.js";
import { filterAndRankMedications, INGREDIENTS } from "../src/services/medicationSafety.js";
import { deriveRiskFactors, computeRiskScore, classifyRisk } from "../src/services/riskScoringService.js";
import { validateTransition, VALID_TRANSITIONS, STATES } from "../src/services/appointmentFSMService.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "results");

const WARMUP = 5;
const MIN_REPS = 15;
const MAX_REPS = 2000;
const MIN_TOTAL_MS = 150;

// ---------------------------------------------------------------- PRNG
const mulberry32 = (seed) => () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// ---------------------------------------------------------------- timing
let sink = 0; // consume results so V8 cannot eliminate the call
const consume = (v) => { sink ^= (Array.isArray(v) ? v.length : v?.ranked?.length ?? (typeof v === "number" ? v | 0 : 1)); };

const measure = (fn) => {
    for (let i = 0; i < WARMUP; i++) consume(fn());
    const samples = [];
    let total = 0;
    while ((samples.length < MIN_REPS || total < MIN_TOTAL_MS) && samples.length < MAX_REPS) {
        const t0 = process.hrtime.bigint();
        consume(fn());
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        samples.push(ms);
        total += ms;
    }
    samples.sort((a, b) => a - b);
    const q = (p) => samples[Math.min(samples.length - 1, Math.floor(p * samples.length))];
    return { reps: samples.length, medianMs: q(0.5), p95Ms: q(0.95), minMs: samples[0] };
};

const slope = (points) => {
    const xs = points.map((p) => Math.log(p.n));
    const ys = points.map((p) => Math.log(p.medianMs));
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0, den = 0;
    for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
    return num / den;
};

// ---------------------------------------------------------------- inputs
const DAY = 24 * 60 * MINUTE_MS;

/** n busy intervals (15-60 min, may overlap) spread over enough 08:00-20:00 days. */
const scheduleInput = (n, seed) => {
    const rnd = mulberry32(seed);
    const days = Math.max(1, Math.ceil(n / 12)); // ~12 bookings per working day
    const windows = Array.from({ length: days }, (_, d) => ({ start: d * DAY + 8 * 60 * MINUTE_MS, end: d * DAY + 20 * 60 * MINUTE_MS }));
    const busy = Array.from({ length: n }, () => {
        const w = windows[Math.floor(rnd() * days)];
        const start = w.start + Math.floor(rnd() * 46) * 15 * MINUTE_MS;
        return { start, end: start + (15 + Math.floor(rnd() * 4) * 15) * MINUTE_MS };
    });
    const requestedStart = windows[Math.floor(days / 2)].start + 4 * 60 * MINUTE_MS;
    return { windows, busy, requestedStart };
};

/**
 * Baseline for comparison: the straightforward approach of testing every
 * 30-minute grid slot against every busy interval, then fully sorting.
 * O(G·B + G log G). Implemented here only for the benchmark.
 */
const naiveAlternatives = ({ windows, busy, durationMs, requestedStart, stepMs = 30 * MINUTE_MS, k = 5 }) => {
    const found = [];
    for (const w of windows) {
        for (let t = Math.ceil(w.start / stepMs) * stepMs; t + durationMs <= w.end; t += stepMs) {
            const slot = { start: t, end: t + durationMs };
            let clash = false;
            for (const b of busy) if (intervalsOverlap(slot, b)) { clash = true; break; }
            if (!clash) found.push(t);
        }
    }
    return found.sort(compareByProximity(requestedStart)).slice(0, k);
};

const KNOWN = Object.keys(INGREDIENTS);
const medicationInput = (n, seed) => {
    const rnd = mulberry32(seed);
    return Array.from({ length: n }, (_, i) => ({
        // a mix of recognised ingredients (first occurrence of each survives dedupe) and unique unknown names
        medication: i < KNOWN.length && rnd() < 0.7 ? KNOWN[i].replace(/_/g, " ") : `Compound ${i} ${Math.floor(rnd() * 1e6)}`,
        dosage: "1 tab",
        safetyScore: Math.floor(rnd() * 101),
        suitabilityScore: Math.floor(rnd() * 101),
        availabilityScore: Math.floor(rnd() * 101),
        contraindications: ["renal impairment", "pregnancy"]
    }));
};
const ALLERGY_PROFILE = { allergens: ["Penicillin", "Ibuprofen", "sulfa drugs"], conditions: ["Asthma", "Chronic kidney disease"] };

// ---------------------------------------------------------------- suite
const DURATION = 30 * MINUTE_MS;
const SIZES = [100, 250, 500, 1000, 2500, 5000, 10000];
const NAIVE_SIZES = [100, 250, 500, 1000, 2500, 5000]; // quadratic: 10k would only slow the run

const suite = [
    {
        id: "conflict",
        label: "Conflict detection (linear scan, worst case: no clash)",
        param: "A = appointments loaded for the doctor or patient",
        expected: "O(A)",
        sizes: SIZES,
        make: (n) => {
            const { busy } = scheduleInput(n, 11);
            const requested = { start: -2 * DAY, end: -2 * DAY + DURATION }; // never overlaps: full scan
            return () => findFirstConflict(requested, busy);
        }
    },
    {
        id: "alternatives",
        label: "Alternative slots: merge + sweep + bounded heap (production)",
        param: "B = busy intervals (W = B/12 availability windows)",
        expected: "O(W log W + B log B + S log K)",
        sizes: SIZES,
        make: (n) => {
            const inp = scheduleInput(n, 22);
            return () => computeRankedAlternatives({ ...inp, durationMs: DURATION, k: 5 });
        }
    },
    {
        id: "alternatives_naive",
        label: "Alternative slots: grid × busy scan + full sort (baseline)",
        param: "B = busy intervals (W = B/12 availability windows)",
        expected: "O(G·B + G log G)",
        sizes: NAIVE_SIZES,
        make: (n) => {
            const inp = scheduleInput(n, 22);
            return () => naiveAlternatives({ ...inp, durationMs: DURATION, k: 5 });
        }
    },
    {
        id: "medication",
        label: "Medication safety gate + ranking",
        param: "N = candidate medications",
        expected: "O(N·L + N log N)",
        sizes: SIZES,
        make: (n) => {
            const cands = medicationInput(n, 33);
            return () => filterAndRankMedications(cands, ALLERGY_PROFILE);
        }
    },
    {
        id: "risk",
        label: "Risk factors + score (diagnosis de-duplication)",
        param: "D = medical-record diagnoses",
        expected: "O(D)",
        sizes: SIZES,
        make: (n) => {
            const rnd = mulberry32(44);
            const diagnoses = Array.from({ length: n }, () => `Condition ${Math.floor(rnd() * n * 0.5)}`);
            return () => {
                const f = deriveRiskFactors({ age: 70, diagnoses, missedAppointments: 2, severity: "HIGH", recentAppointments: 3 });
                return computeRiskScore(f) + classifyRisk(computeRiskScore(f)).length;
            };
        }
    },
    {
        id: "fsm",
        label: "FSM guard (validateTransition), batch of n decisions",
        param: "n = transition requests in the batch (each decision O(1))",
        expected: "O(1) per decision → O(n) per batch",
        sizes: SIZES,
        make: (n) => {
            const rnd = mulberry32(55);
            const reqs = Array.from({ length: n }, () => {
                const from = STATES[Math.floor(rnd() * 4)];
                const to = VALID_TRANSITIONS[from][Math.floor(rnd() * VALID_TRANSITIONS[from].length)];
                return [from, to];
            });
            return () => {
                let ok = 0;
                for (const [from, to] of reqs) ok += validateTransition(from, to, "ADMIN", "r") ? 1 : 0;
                return ok;
            };
        }
    }
];

// ---------------------------------------------------------------- main
const cpus = os.cpus();
const environment = {
    date: new Date().toISOString(),
    node: process.version,
    v8: process.versions.v8,
    platform: `${os.type()} ${os.release()} (${process.arch})`,
    cpu: cpus[0]?.model?.trim(),
    cores: cpus.length,
    memoryGB: Math.round(os.totalmem() / 2 ** 30),
    method: { warmup: WARMUP, minReps: MIN_REPS, maxReps: MAX_REPS, minTotalMs: MIN_TOTAL_MS, statistic: "median" }
};

const results = [];
for (const alg of suite) {
    const points = [];
    for (const n of alg.sizes) {
        const fn = alg.make(n);
        const m = measure(fn);
        points.push({ n, ...m });
        process.stdout.write(`${alg.id.padEnd(20)} n=${String(n).padStart(6)}  median ${m.medianMs.toFixed(4)} ms  p95 ${m.p95Ms.toFixed(4)} ms  (${m.reps} reps)\n`);
    }
    results.push({ ...alg, make: undefined, points, empiricalExponent: Number(slope(points).toFixed(2)) });
}

// sanity: production and baseline must agree on every benchmarked input
for (const n of NAIVE_SIZES) {
    const inp = scheduleInput(n, 22);
    const a = computeRankedAlternatives({ ...inp, durationMs: DURATION, k: 5 });
    const b = naiveAlternatives({ ...inp, durationMs: DURATION, k: 5 });
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`baseline mismatch at n=${n}`);
}

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify({ environment, results }, null, 2));
const csv = ["algorithm,n,median_ms,p95_ms,min_ms,reps"];
for (const r of results) for (const p of r.points) csv.push([r.id, p.n, p.medianMs, p.p95Ms, p.minMs, p.reps].join(","));
fs.writeFileSync(path.join(OUT, "results.csv"), csv.join("\n") + "\n");

console.log("\nEmpirical exponents (slope of log time vs log n):");
for (const r of results) console.log(`  ${r.id.padEnd(20)} ${r.empiricalExponent.toFixed(2)}   expected ${r.expected}`);
console.log(`\nBaseline agreement check passed. Wrote ${path.relative(process.cwd(), OUT)}/results.{json,csv}  (sink ${sink & 1})`);
