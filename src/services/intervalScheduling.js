/**
 * Interval Scheduling Algorithms (pure, database-free).
 *
 * All intervals are half-open [start, end) expressed as epoch milliseconds,
 * so two appointments that merely touch (10:00-10:30 and 10:30-11:00) do
 * NOT overlap. Every function here is deterministic and side-effect free,
 * which is what allows the unit tests and the benchmark script to exercise
 * the exact code used in production.
 *
 * Notation used in the complexity comments:
 *   A = blocking appointments (doctor + patient) loaded for the day
 *   B = busy intervals in total (appointments + doctor's BLOCKED periods)
 *   W = availability windows defined by the doctor for the day
 *   F = free intervals left after subtraction (F <= W + B)
 *   S = candidate start times generated from the free intervals
 *   K = number of alternatives returned (K = 5)
 */

export const MINUTE_MS = 60 * 1000;

/** Two half-open intervals overlap iff aStart < bEnd AND aEnd > bStart. O(1). */
export const intervalsOverlap = (a, b) => a.start < b.end && a.end > b.start;

/**
 * Linear conflict scan. Returns the first interval that overlaps `requested`,
 * or null. Time O(A), extra space O(1).
 */
export const findFirstConflict = (requested, intervals) => {
    for (const interval of intervals) {
        if (intervalsOverlap(requested, interval)) return interval;
    }
    return null;
};

/**
 * Sort by start, then coalesce overlapping/adjacent intervals.
 * Time O(n log n) for the sort + O(n) sweep, space O(n).
 * Invalid intervals (end <= start) are discarded.
 */
export const mergeIntervals = (intervals) => {
    const sorted = intervals
        .filter(i => Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start)
        .map(i => ({ start: i.start, end: i.end }))
        .sort((a, b) => a.start - b.start);

    const merged = [];
    for (const current of sorted) {
        const last = merged[merged.length - 1];
        if (last && current.start <= last.end) {
            last.end = Math.max(last.end, current.end);
        } else {
            merged.push(current);
        }
    }
    return merged;
};

/**
 * Interval subtraction: free = union(windows) \ union(busy).
 *
 * Both lists are merged (sorted + coalesced), then a two-pointer sweep walks
 * them once. Because both lists are sorted and disjoint, the busy pointer
 * never moves backwards, so the sweep is linear.
 *
 * Time O(W log W + B log B) (dominated by sorting), sweep O(W + B).
 * Space O(W + B).
 */
export const subtractIntervals = (windows, busy) => {
    const W = mergeIntervals(windows);
    const Bm = mergeIntervals(busy);
    const free = [];

    let j = 0;
    for (const window of W) {
        let cursor = window.start;

        // Skip busy intervals that finish before this window starts.
        while (j < Bm.length && Bm[j].end <= cursor) j++;

        let k = j;
        while (k < Bm.length && Bm[k].start < window.end) {
            if (Bm[k].start > cursor) {
                free.push({ start: cursor, end: Bm[k].start });
            }
            cursor = Math.max(cursor, Bm[k].end);
            if (cursor >= window.end) break;
            k++;
        }
        if (cursor < window.end) free.push({ start: cursor, end: window.end });

        // Busy intervals ending inside this window cannot affect later windows.
        while (j < Bm.length && Bm[j].end <= window.end) j++;
    }
    return free;
};

/**
 * Enumerate candidate start times inside free intervals.
 * Starts are aligned to a global grid of `stepMs` (e.g. :00 / :30) so that
 * suggestions are human-friendly, and each candidate must fit the FULL
 * requested duration (not an assumed 30 minutes).
 * Time O(F + S), space O(S).
 */
export const generateCandidateStarts = (freeIntervals, durationMs, stepMs, notBefore = -Infinity) => {
    const candidates = [];
    for (const free of freeIntervals) {
        const earliest = Math.max(free.start, notBefore);
        let t = Math.ceil(earliest / stepMs) * stepMs;
        while (t + durationMs <= free.end) {
            candidates.push(t);
            t += stepMs;
        }
    }
    return candidates;
};

/**
 * Ranking rule for alternative slots:
 *   1. smaller absolute distance from the requested start comes first;
 *   2. ties broken by earlier start time (deterministic total order).
 */
export const compareByProximity = (requestedStart) => (a, b) => {
    const da = Math.abs(a - requestedStart);
    const db = Math.abs(b - requestedStart);
    return da !== db ? da - db : a - b;
};

/**
 * Bounded binary max-heap top-K selection.
 * Keeps the K "best" items seen so far; the root is the worst of them, so a
 * new item replaces the root only if it is better. Each of the S items costs
 * at most O(log K), giving O(S log K) time and O(K) space, versus
 * O(S log S) for a full sort. The result is returned best-first.
 */
export const selectTopK = (items, k, compare) => {
    if (k <= 0) return [];
    const heap = []; // max-heap with respect to `compare` (root = worst kept)
    const worse = (i, j) => compare(heap[i], heap[j]) > 0;
    const swap = (i, j) => { [heap[i], heap[j]] = [heap[j], heap[i]]; };

    const siftUp = (i) => {
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (!worse(i, p)) break;
            swap(i, p);
            i = p;
        }
    };
    const siftDown = (i) => {
        for (;;) {
            const l = 2 * i + 1, r = l + 1;
            let m = i;
            if (l < heap.length && worse(l, m)) m = l;
            if (r < heap.length && worse(r, m)) m = r;
            if (m === i) return;
            swap(i, m);
            i = m;
        }
    };

    for (const item of items) {
        if (heap.length < k) {
            heap.push(item);
            siftUp(heap.length - 1);
        } else if (compare(item, heap[0]) < 0) {
            heap[0] = item;
            siftDown(0);
        }
    }
    return heap.sort(compare); // K log K, K is a small constant
};

/**
 * Full alternative-slot pipeline (Algorithm 2 in the report).
 * Returns up to K ranked start times (epoch ms) at which the requested
 * duration fits inside the doctor's availability and clashes with nothing
 * in `busy`.
 *
 * Time O(W log W + B log B + S log K), space O(W + B + S).
 */
export const computeRankedAlternatives = ({
    windows,
    busy,
    durationMs,
    requestedStart,
    stepMs = 30 * MINUTE_MS,
    k = 5,
    notBefore = -Infinity
}) => {
    const free = subtractIntervals(windows, busy);
    const candidates = generateCandidateStarts(free, durationMs, stepMs, notBefore);
    return selectTopK(candidates, k, compareByProximity(requestedStart));
};

/** "HH:MM" + UTC day start (ms) -> epoch ms. */
export const clockToEpoch = (dayStartMs, hhmm) => {
    const [h, m] = String(hhmm).split(":").map(Number);
    return dayStartMs + ((h || 0) * 60 + (m || 0)) * MINUTE_MS;
};

/** epoch ms -> "HH:MM" (UTC, consistent with availability slot strings). */
export const epochToClock = (ms) => new Date(ms).toISOString().slice(11, 16);
