import { prisma } from "../config/db.js";

/**
 * Dynamic Patient Risk Scoring (Proposal Section 3.C.4)
 *
 * A transparent weighted sum of five normalised factors (each 0-100):
 *
 *   R = 0.15·Age + 0.25·Condition + 0.20·Behaviour + 0.30·Severity + 0.10·Activity
 *
 * Classification (on the 2-d.p. rounded score):
 *   R <= 30        -> LOW
 *   30 < R <= 60   -> MEDIUM
 *   R > 60         -> HIGH
 *
 * Complexity: the score itself is O(1) — a fixed number of arithmetic
 * operations once the factors are known. Deriving the factors costs
 * O(D) for D medical records (distinct-diagnosis set) plus one indexed
 * count of recent appointments. The weights are fixed by design; they
 * are not learned or tuned at runtime.
 *
 * This is a rule-based triage aid, not a validated clinical risk model.
 */

export const RISK_WEIGHTS = Object.freeze({
    age: 0.15,
    condition: 0.25,
    behavior: 0.20,
    severity: 0.30,
    activity: 0.10
});

export const SEVERITY_FACTORS = Object.freeze({
    EMERGENCY: 100,
    HIGH: 75,
    MEDIUM: 40,
    LOW: 15
});

const DAY_MS = 24 * 60 * 60 * 1000;
export const ACTIVITY_WINDOW_DAYS = 30;

/** Completed years between birth and `now` (birthday-exact, UTC). */
export const ageOnDate = (dateOfBirth, now = new Date()) => {
    const dob = new Date(dateOfBirth);
    if (Number.isNaN(dob.getTime())) return null;
    let age = now.getUTCFullYear() - dob.getUTCFullYear();
    const beforeBirthday =
        now.getUTCMonth() < dob.getUTCMonth() ||
        (now.getUTCMonth() === dob.getUTCMonth() && now.getUTCDate() < dob.getUTCDate());
    if (beforeBirthday) age -= 1;
    return age;
};

/** Age bands: <5 or >65 -> 90; 50-65 -> 65; 18-49 -> 30; 5-17 -> 20; unknown -> 30. */
export const ageFactorFor = (age) => {
    if (age === null || age === undefined || Number.isNaN(age) || age < 0) return 30;
    if (age < 5 || age > 65) return 90;
    if (age >= 50) return 65;
    if (age >= 18) return 30;
    return 20;
};

export const severityFactorFor = (severity) => {
    const key = String(severity || "MEDIUM").toUpperCase();
    return SEVERITY_FACTORS[key] ?? SEVERITY_FACTORS.MEDIUM;
};

const nonNegativeInt = (n) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** Pure: raw facts -> five factors in [0, 100]. O(D). */
export const deriveRiskFactors = ({ age, diagnoses = [], missedAppointments = 0, severity = "MEDIUM", recentAppointments = 0 }) => {
    const unique = new Set(
        diagnoses.map((d) => (typeof d === "string" ? d.toLowerCase().trim() : "")).filter(Boolean)
    );
    return {
        ageFactor: ageFactorFor(age),
        conditionFactor: Math.min(unique.size * 25, 100),
        behaviorFactor: Math.min(nonNegativeInt(missedAppointments) * 30, 100),
        severityFactor: severityFactorFor(severity),
        activityFactor: Math.min(nonNegativeInt(recentAppointments) * 20, 100)
    };
};

/** Pure: factors -> score in [0, 100], 2 d.p. O(1). */
export const computeRiskScore = ({ ageFactor, conditionFactor, behaviorFactor, severityFactor, activityFactor }) => {
    const raw =
        RISK_WEIGHTS.age * ageFactor +
        RISK_WEIGHTS.condition * conditionFactor +
        RISK_WEIGHTS.behavior * behaviorFactor +
        RISK_WEIGHTS.severity * severityFactor +
        RISK_WEIGHTS.activity * activityFactor;
    return Math.min(Math.max(Math.round(raw * 100) / 100, 0), 100);
};

/** Pure: score -> class. O(1). */
export const classifyRisk = (score) => {
    if (score > 60) return "HIGH";
    if (score > 30) return "MEDIUM";
    return "LOW";
};

export const calculatePatientRiskScore = async (patientId, currentSeverity = "MEDIUM", { db = prisma, now = new Date() } = {}) => {
    try {
        const patient = await db.patient.findUnique({
            where: { id: patientId },
            select: {
                dateOfBirth: true,
                missedAppointments: true,
                medicalRecords: { select: { diagnosis: true } }
            }
        });

        if (!patient) {
            return { riskScore: 20.0, classification: "LOW", breakdown: {}, defaulted: true };
        }

        const recentAppointments = await db.appointment.count({
            where: { patientId, createdAt: { gte: new Date(now.getTime() - ACTIVITY_WINDOW_DAYS * DAY_MS) } }
        });

        const breakdown = deriveRiskFactors({
            age: patient.dateOfBirth ? ageOnDate(patient.dateOfBirth, now) : null,
            diagnoses: patient.medicalRecords.map((r) => r.diagnosis),
            missedAppointments: patient.missedAppointments,
            severity: currentSeverity,
            recentAppointments
        });

        const riskScore = computeRiskScore(breakdown);

        await db.patient.update({ where: { id: patientId }, data: { riskScore } });

        return { riskScore, classification: classifyRisk(riskScore), breakdown, weights: RISK_WEIGHTS };
    } catch (error) {
        console.error("Risk score calculation error:", error);
        // Surface the failure instead of passing a default off as a real score.
        return { riskScore: 25.0, classification: "LOW", breakdown: {}, defaulted: true, error: "RISK_CALCULATION_FAILED" };
    }
};
