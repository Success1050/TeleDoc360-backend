/**
 * Renders bench/results/results.json as static SVG figures for the report.
 * No dependencies. Log-log axes: a straight line of slope 1 is linear growth,
 * slope 2 quadratic. The dashed grey line in each panel is a slope-1
 * reference through the first measured point (not data).
 *
 *   node bench/chart.js
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "results");
const { environment, results } = JSON.parse(fs.readFileSync(path.join(OUT, "results.json"), "utf8"));
const byId = Object.fromEntries(results.map((r) => [r.id, r]));

// Validated default palette (light mode)
const C = {
    surface: "#ffffff", text: "#191919", text2: "#666666", grid: "#e7e7e7", axis: "#bdbdbd", ref: "#9c9c9c",
    s1: "#257de0", s2: "#f47230"
};
const FONT = `font-family="Segoe UI, Helvetica, Arial, sans-serif"`;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const fmtMs = (v) => (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v >= 1 ? v.toFixed(2) : v >= 0.01 ? v.toFixed(3) : v.toPrecision(2));
const fmtN = (n) => (n >= 1000 ? `${n / 1000}k` : String(n));

const decades = (lo, hi) => {
    const out = [];
    for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) out.push(10 ** e);
    return out;
};

/** One log-log panel. Returns SVG markup positioned at (x, y). */
const panel = ({ x, y, w, h, title, subtitle, series, reference = true, legend = false }) => {
    const m = { l: 56, r: 18, t: legend ? 72 : 46, b: 40 };
    const pw = w - m.l - m.r, ph = h - m.t - m.b;
    const all = series.flatMap((s) => s.points);
    const ns = [...new Set(all.map((p) => p.n))].sort((a, b) => a - b);
    const yVals = all.map((p) => p.medianMs);
    if (reference) for (const s of series) {
        const p0 = s.points[0];
        yVals.push(p0.medianMs * (ns[ns.length - 1] / p0.n));
    }
    const yTicks = decades(Math.min(...yVals), Math.max(...yVals));
    const yLo = Math.log10(yTicks[0]), yHi = Math.log10(yTicks[yTicks.length - 1]);
    const xLo = Math.log10(ns[0]), xHi = Math.log10(ns[ns.length - 1]);
    const sx = (n) => m.l + ((Math.log10(n) - xLo) / (xHi - xLo)) * pw;
    const sy = (v) => m.t + ph - ((Math.log10(v) - yLo) / (yHi - yLo)) * ph;

    let g = `<g transform="translate(${x},${y})">`;
    g += `<text x="0" y="16" ${FONT} font-size="14" font-weight="600" fill="${C.text}">${esc(title)}</text>`;
    if (subtitle) g += `<text x="0" y="33" ${FONT} font-size="11.5" fill="${C.text2}">${esc(subtitle)}</text>`;
    for (const t of yTicks) {
        g += `<line x1="${m.l}" x2="${m.l + pw}" y1="${sy(t)}" y2="${sy(t)}" stroke="${C.grid}" stroke-width="1"/>`;
        g += `<text x="${m.l - 6}" y="${sy(t) + 4}" text-anchor="end" ${FONT} font-size="11" fill="${C.text2}">${fmtMs(t)}</text>`;
    }
    for (const n of ns) {
        g += `<text x="${sx(n)}" y="${m.t + ph + 16}" text-anchor="middle" ${FONT} font-size="11" fill="${C.text2}">${fmtN(n)}</text>`;
    }
    g += `<line x1="${m.l}" x2="${m.l + pw}" y1="${m.t + ph}" y2="${m.t + ph}" stroke="${C.axis}" stroke-width="1"/>`;
    g += `<text x="${m.l + pw / 2}" y="${h - 4}" text-anchor="middle" ${FONT} font-size="11" fill="${C.text2}">input size n (log scale)</text>`;
    g += `<text transform="translate(12,${m.t + ph / 2}) rotate(-90)" text-anchor="middle" ${FONT} font-size="11" fill="${C.text2}">median time, ms (log)</text>`;

    if (reference) {
        const p0 = series[0].points[0];
        const nEnd = ns[ns.length - 1];
        g += `<line x1="${sx(p0.n)}" y1="${sy(p0.medianMs)}" x2="${sx(nEnd)}" y2="${sy(p0.medianMs * (nEnd / p0.n))}" stroke="${C.ref}" stroke-width="1.5" stroke-dasharray="5 4"/>`;
    }
    for (const s of series) {
        const d = s.points.map((p, i) => `${i ? "L" : "M"}${sx(p.n).toFixed(1)},${sy(p.medianMs).toFixed(1)}`).join("");
        g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
        for (const p of s.points) {
            g += `<circle cx="${sx(p.n)}" cy="${sy(p.medianMs)}" r="4" fill="${s.color}" stroke="${C.surface}" stroke-width="2"><title>${esc(s.name)} — n=${p.n}: median ${fmtMs(p.medianMs)} ms, p95 ${fmtMs(p.p95Ms)} ms</title></circle>`;
        }
        const last = s.points[s.points.length - 1];
        if (s.endLabel) {
            g += `<text x="${sx(last.n) - 8}" y="${sy(last.medianMs) - 9}" text-anchor="end" ${FONT} font-size="11.5" fill="${C.text}">${esc(s.endLabel)}</text>`;
        }
    }
    if (legend) {
        let lx = m.l;
        const ly = 54;
        for (const s of series) {
            g += `<line x1="${lx}" x2="${lx + 18}" y1="${ly}" y2="${ly}" stroke="${s.color}" stroke-width="2"/><circle cx="${lx + 9}" cy="${ly}" r="3.5" fill="${s.color}"/>`;
            g += `<text x="${lx + 24}" y="${ly + 4}" ${FONT} font-size="11.5" fill="${C.text}">${esc(s.name)}</text>`;
            lx += 30 + s.name.length * 6.3;
        }
        g += `<line x1="${lx}" x2="${lx + 18}" y1="${ly}" y2="${ly}" stroke="${C.ref}" stroke-width="1.5" stroke-dasharray="5 4"/>`;
        g += `<text x="${lx + 24}" y="${ly + 4}" ${FONT} font-size="11.5" fill="${C.text2}">linear reference (slope 1)</text>`;
    }
    return g + "</g>";
};

const svgDoc = (w, h, body, caption) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="${w}" height="${h}" fill="${C.surface}"/>${body}` +
    `<text x="16" y="${h - 10}" ${FONT} font-size="10.5" fill="${C.text2}">${esc(caption)}</text></svg>\n`;

const envLine = `Measured ${environment.date.slice(0, 10)} · Node ${environment.node} · ${environment.cpu} · median of ≥${environment.method.minReps} runs after ${environment.method.warmup} warm-ups · synthetic seeded inputs, no I/O`;

// Figure A: production alternatives vs naive baseline
{
    const prod = byId.alternatives, naive = byId.alternatives_naive;
    const nMax = naive.points[naive.points.length - 1];
    const prodAt = prod.points.find((p) => p.n === nMax.n);
    const speed = (nMax.medianMs / prodAt.medianMs).toFixed(0);
    const body = panel({
        x: 16, y: 12, w: 768, h: 430,
        title: `Alternative-slot search: interval sweep vs naive grid scan`,
        subtitle: `At n = ${fmtN(nMax.n)} busy intervals: ${fmtMs(prodAt.medianMs)} ms vs ${fmtMs(nMax.medianMs)} ms (${speed}× faster). Fitted slope ${prod.empiricalExponent} vs ${naive.empiricalExponent}.`,
        legend: true,
        series: [
            { name: "Production: merge + sweep + top-K heap", color: C.s1, points: prod.points, endLabel: `slope ${prod.empiricalExponent}` },
            { name: "Baseline: grid × busy scan + sort", color: C.s2, points: naive.points, endLabel: `slope ${naive.empiricalExponent}` }
        ]
    });
    fs.writeFileSync(path.join(OUT, "fig_alternatives_vs_naive.svg"), svgDoc(800, 470, body, envLine));
}

// Figure B: small multiples, one panel per production algorithm
{
    const panels = [
        ["conflict", "Conflict detection", "A = appointments scanned"],
        ["alternatives", "Alternative slots (production)", "B = busy intervals", "O(B log B)"],
        ["medication", "Medication safety gate + ranking", "N = candidate medications"],
        ["risk", "Risk factor derivation + score", "D = recorded diagnoses"],
        ["fsm", "FSM guard, batch of n decisions", "O(1) per decision", "O(n) per batch"]
    ];
    const W = 380, H = 270, cols = 2;
    let body = "";
    panels.forEach(([id, title, sub, shortExpected], i) => {
        const r = byId[id];
        body += panel({
            x: 16 + (i % cols) * (W + 16), y: 12 + Math.floor(i / cols) * (H + 10), w: W, h: H,
            title, subtitle: `${sub} · expected ${shortExpected || r.expected.split(" →")[0]} · slope ${r.empiricalExponent}`,
            series: [{ name: title, color: C.s1, points: r.points }]
        });
    });
    // key in the empty sixth cell
    const kx = 16 + W + 16 + 20, ky = 12 + 2 * (H + 10) + 60;
    body += `<g ${FONT} font-size="12" fill="${C.text}">`;
    body += `<line x1="${kx}" x2="${kx + 22}" y1="${ky}" y2="${ky}" stroke="${C.s1}" stroke-width="2"/><circle cx="${kx + 11}" cy="${ky}" r="4" fill="${C.s1}"/><text x="${kx + 30}" y="${ky + 4}">measured median</text>`;
    body += `<line x1="${kx}" x2="${kx + 22}" y1="${ky + 26}" y2="${ky + 26}" stroke="${C.ref}" stroke-width="1.5" stroke-dasharray="5 4"/><text x="${kx + 30}" y="${ky + 30}" fill="${C.text2}">linear reference (slope 1)</text>`;
    body += `<text x="${kx}" y="${ky + 62}" fill="${C.text2}">Slope ≈ 1 on log-log axes means time</text><text x="${kx}" y="${ky + 78}" fill="${C.text2}">grows in proportion to n.</text>`;
    body += `</g>`;
    fs.writeFileSync(path.join(OUT, "fig_complexity_small_multiples.svg"), svgDoc(2 * W + 48, 3 * (H + 10) + 34, body, envLine));
}

console.log("Wrote fig_alternatives_vs_naive.svg and fig_complexity_small_multiples.svg");
