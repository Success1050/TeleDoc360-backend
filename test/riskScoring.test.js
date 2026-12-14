import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    RISK_WEIGHTS,
    ageOnDate,
    ageFactorFor,
    severityFactorFor,
    deriveRiskFactors,
    computeRiskScore,
    classifyRisk,
    calculatePatientRiskScore
} from "../src/services/riskScoringService.js";

describe("Risk scoring: formula and boundaries", () => {
    test("RISK-01: weights sum to exactly 1.0", () => {
        const sum = Object.values(RISK_WEIGHTS).reduce((a, b) => a + b, 0);
        assert.ok(Math.abs(sum - 1) < 1e-12);
    });

    test("RISK-02: classification boundaries 0, 30, 30.01, 60, 60.01, 100", () => {
        assert.equal(classifyRisk(0), "LOW");
        assert.equal(classifyRisk(30), "LOW");
        assert.equal(classifyRisk(30.01), "MEDIUM");
        assert.equal(classifyRisk(60), "MEDIUM");
        assert.equal(classifyRisk(60.01), "HIGH");
        assert.equal(classifyRisk(100), "HIGH");
    });

    test("RISK-03: all factors 0 → 0; all factors 100 → 100", () => {
        const z = { ageFactor: 0, conditionFactor: 0, behaviorFactor: 0, severityFactor: 0, activityFactor: 0 };
        const h = { ageFactor: 100, conditionFactor: 100, behaviorFactor: 100, severityFactor: 100, activityFactor: 100 };
        assert.equal(computeRiskScore(z), 0);
        assert.equal(computeRiskScore(h), 100);
    });

    test("RISK-04: worked example (adult, 2 diagnoses, 1 missed, HIGH, 3 recent) = 0.15·30+0.25·50+0.20·30+0.30·75+0.10·60 = 51.5 → MEDIUM", () => {
        const f = deriveRiskFactors({ age: 40, diagnoses: ["Asthma", "asthma ", "Diabetes"], missedAppointments: 1, severity: "high", recentAppointments: 3 });
        assert.deepEqual(f, { ageFactor: 30, conditionFactor: 50, behaviorFactor: 30, severityFactor: 75, activityFactor: 60 });
        assert.equal(computeRiskScore(f), 51.5);
        assert.equal(classifyRisk(51.5), "MEDIUM");
    });

    test("RISK-05: factor caps at 100 (5 diagnoses, 4 missed, 6 recent)", () => {
        const f = deriveRiskFactors({ age: 30, diagnoses: ["a", "b", "c", "d", "e"], missedAppointments: 4, recentAppointments: 6 });
        assert.equal(f.conditionFactor, 100);
        assert.equal(f.behaviorFactor, 100);
        assert.equal(f.activityFactor, 100);
    });

    test("RISK-06: age band edges 4, 5, 17, 18, 49, 50, 65, 66; unknown age → 30", () => {
        assert.deepEqual([4, 5, 17, 18, 49, 50, 65, 66].map(ageFactorFor), [90, 20, 20, 30, 30, 65, 65, 90]);
        assert.equal(ageFactorFor(null), 30);
        assert.equal(ageFactorFor(-1), 30);
    });

    test("RISK-07: age is birthday-exact (the year-only version was off by one before the birthday)", () => {
        const now = new Date("2026-06-14T12:00:00Z");
        assert.equal(ageOnDate("2008-06-15", now), 17); // turns 18 tomorrow — year-only gave 18
        assert.equal(ageOnDate("2008-06-14", now), 18);
        assert.equal(ageOnDate("not a date", now), null);
    });

    test("RISK-08: missing/invalid inputs fall back safely", () => {
        const f = deriveRiskFactors({ age: null, diagnoses: [null, "", 7], missedAppointments: -3, severity: "weird", recentAppointments: NaN });
        assert.deepEqual(f, { ageFactor: 30, conditionFactor: 0, behaviorFactor: 0, severityFactor: 40, activityFactor: 0 });
        assert.equal(severityFactorFor(undefined), 40);
        assert.equal(severityFactorFor("emergency"), 100);
    });

    test("RISK-09: monotone — raising any single factor never lowers the score", () => {
        const base = { ageFactor: 30, conditionFactor: 25, behaviorFactor: 30, severityFactor: 40, activityFactor: 20 };
        for (const k of Object.keys(base)) {
            const up = { ...base, [k]: Math.min(base[k] + 10, 100) };
            assert.ok(computeRiskScore(up) >= computeRiskScore(base), k);
        }
    });
});

describe("Risk scoring: service against a Prisma double", () => {
    const now = new Date("2026-06-14T12:00:00Z");
    const makeDb = (patient, recent = 0) => {
        const writes = [];
        return {
            writes,
            patient: {
                findUnique: async () => patient,
                update: async ({ data }) => writes.push(data)
            },
            appointment: { count: async () => recent }
        };
    };

    test("RISK-10: computes, persists and returns breakdown + weights", async () => {
        const db = makeDb({ dateOfBirth: new Date("1950-01-01"), missedAppointments: 0, medicalRecords: [{ diagnosis: "CHF" }] }, 1);
        const r = await calculatePatientRiskScore("p1", "EMERGENCY", { db, now });
        // 0.15·90 + 0.25·25 + 0 + 0.30·100 + 0.10·20 = 13.5 + 6.25 + 30 + 2 = 51.75
        assert.equal(r.riskScore, 51.75);
        assert.equal(r.classification, "MEDIUM");
        assert.deepEqual(db.writes, [{ riskScore: 51.75 }]);
        assert.ok(r.weights);
    });

    test("RISK-11: unknown patient → defaulted result, no write", async () => {
        const db = makeDb(null);
        const r = await calculatePatientRiskScore("missing", "LOW", { db, now });
        assert.equal(r.defaulted, true);
        assert.equal(db.writes.length, 0);
    });

    test("RISK-12: database failure is reported, not hidden", async () => {
        const db = { patient: { findUnique: async () => { throw new Error("db down"); } } };
        const r = await calculatePatientRiskScore("p1", "LOW", { db, now });
        assert.equal(r.defaulted, true);
        assert.equal(r.error, "RISK_CALCULATION_FAILED");
    });
});
