import { getAIClinicalRecommendations } from "../services/aiRecommendationService.js";
import { calculatePatientRiskScore } from "../services/riskScoringService.js";
import { prisma } from "../config/db.js";
import { authorizePatientAccess, resolveActor, decideClinicalWriter, sendIfDenied } from "../services/accessControl.js";
import { ageOnDate } from "../services/riskScoringService.js";

/**
 * AI & Clinical Decision Support Controller
 */

export const getMedicationRecommendations = async (req, res) => {
    try {
        const {
            patientId,
            diagnosis,
            symptoms,
            patientAge,
            patientGender
        } = req.body;

        if (!diagnosis) {
            return res.status(400).json({ message: "diagnosis is required" });
        }

        // Decision support is for verified clinicians only. When a patient is
        // named, the doctor must also have a care relationship with them,
        // because the response reveals that patient's allergies.
        if (patientId) {
            if (sendIfDenied(res, await authorizePatientAccess(req.user, patientId, { requireApprovedDoctor: true }))) return;
            if (req.user.role === "PATIENT") {
                return res.status(403).json({ message: "Only doctors or administrators may request medication recommendations" });
            }
        } else if (sendIfDenied(res, decideClinicalWriter(await resolveActor(req.user)))) {
            return;
        }

        let resolvedAge = patientAge;
        let resolvedGender = patientGender;

        // If patientId is provided, pull age and gender from DB if not passed
        if (patientId && (!resolvedAge || !resolvedGender)) {
            const patient = await prisma.patient.findUnique({ where: { id: patientId } });
            if (patient) {
                if (!resolvedAge && patient.dateOfBirth) {
                    resolvedAge = ageOnDate(patient.dateOfBirth);
                }
                if (!resolvedGender && patient.gender) {
                    resolvedGender = patient.gender;
                }
            }
        }

        const result = await getAIClinicalRecommendations({
            patientId,
            diagnosis,
            symptoms: symptoms || [],
            patientAge: resolvedAge || 30,
            patientGender: resolvedGender || "PREFER_NOT_TO_SAY"
        });

        res.json({
            message: "Clinical recommendations generated successfully",
            data: result
        });
    } catch (error) {
        console.error("AI Recommendation Error:", error);
        res.status(500).json({ message: "Failed to generate recommendations", error: error.message });
    }
};

export const evaluatePatientRisk = async (req, res) => {
    try {
        const { patientId, severity = "MEDIUM" } = req.body;

        if (!patientId) {
            return res.status(400).json({ message: "patientId is required" });
        }
        // Patients: self only. Doctors: care relationship. Admins: any.
        if (sendIfDenied(res, await authorizePatientAccess(req.user, patientId))) return;

        const riskData = await calculatePatientRiskScore(patientId, severity);

        res.json({
            message: "Patient dynamic risk score evaluated successfully",
            riskData
        });
    } catch (error) {
        console.error("Evaluate Risk Error:", error);
        res.status(500).json({ message: "Failed to evaluate patient risk", error: error.message });
    }
};

