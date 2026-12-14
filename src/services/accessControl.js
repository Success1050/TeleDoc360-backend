import { prisma } from "../config/db.js";

/**
 * Server-side authorization policy (RBAC + ownership + care relationship).
 *
 * The decision functions are pure (no I/O) so the complete permission
 * matrix can be unit-tested; the loaders below gather the facts they need.
 *
 * Policy:
 *   ADMIN    -> any patient / appointment.
 *   PATIENT  -> only their own patient record and their own appointments.
 *   DOCTOR   -> appointments where they are the assigned doctor;
 *               patient data only with a care relationship (an appointment,
 *               medical record or prescription linking doctor and patient);
 *               clinical writes and AI decision support require an
 *               administrator-approved (verified) doctor account.
 */

export const deny = (status, message) => ({ allowed: false, status, message });
export const ALLOW = Object.freeze({ allowed: true });

/** Pure: may `actor` act on patient `targetPatientId`? */
export const decidePatientAccess = (actor, targetPatientId, { requireApprovedDoctor = false } = {}) => {
    if (!actor) return deny(401, "Unauthorized");
    switch (actor.role) {
        case "ADMIN":
            return ALLOW;
        case "PATIENT":
            if (!actor.patientId) return deny(404, "Patient profile not found");
            return actor.patientId === targetPatientId
                ? ALLOW
                : deny(403, "Patients may only access their own records");
        case "DOCTOR":
            if (!actor.doctorId) return deny(404, "Doctor profile not found");
            if (requireApprovedDoctor && !actor.doctorApproved) {
                return deny(403, "Doctor profile is pending administrative verification. Sensitive medical actions are restricted.");
            }
            return actor.hasCareRelationship
                ? ALLOW
                : deny(403, "No care relationship with this patient (no appointment, record or prescription)");
        default:
            return deny(403, "Forbidden");
    }
};

/** Pure: may `actor` view or act on `appointment`? */
export const decideAppointmentAccess = (actor, appointment, { requireApprovedDoctor = false } = {}) => {
    if (!actor) return deny(401, "Unauthorized");
    if (!appointment) return deny(404, "Appointment not found");
    switch (actor.role) {
        case "ADMIN":
            return ALLOW;
        case "PATIENT":
            return actor.patientId && actor.patientId === appointment.patientId
                ? ALLOW
                : deny(403, "This appointment belongs to another patient");
        case "DOCTOR":
            if (!actor.doctorId || actor.doctorId !== appointment.doctorId) {
                return deny(403, "This appointment is assigned to another doctor");
            }
            if (requireApprovedDoctor && !actor.doctorApproved) {
                return deny(403, "Doctor profile is pending administrative verification.");
            }
            return ALLOW;
        default:
            return deny(403, "Forbidden");
    }
};

/** Pure: is this doctor allowed to perform clinical writes / AI use? */
export const decideClinicalWriter = (actor) => {
    if (!actor) return deny(401, "Unauthorized");
    if (actor.role === "ADMIN") return ALLOW;
    if (actor.role !== "DOCTOR") return deny(403, "Only doctors or administrators may perform this action");
    if (!actor.doctorId) return deny(404, "Doctor profile not found");
    if (!actor.doctorApproved) return deny(403, "Doctor profile is pending administrative verification. Sensitive medical actions are restricted.");
    return ALLOW;
};

// ------------------------------------------------------------------
// Loaders
// ------------------------------------------------------------------

/** Resolve the authenticated user to their role profile. 1 indexed query. */
export const resolveActor = async (user, db = prisma) => {
    if (!user?.id) return null;
    const actor = { role: user.role, userId: user.id };
    if (user.role === "PATIENT") {
        const p = await db.patient.findUnique({ where: { userId: user.id }, select: { id: true } });
        actor.patientId = p?.id || null;
    } else if (user.role === "DOCTOR") {
        const d = await db.doctor.findUnique({ where: { userId: user.id }, select: { id: true, isApproved: true } });
        actor.doctorId = d?.id || null;
        actor.doctorApproved = Boolean(d?.isApproved);
    }
    return actor;
};

/** Doctor-patient care relationship: 3 indexed existence checks. */
export const hasCareRelationship = async (doctorId, patientId, db = prisma) => {
    if (!doctorId || !patientId) return false;
    const where = { doctorId, patientId };
    const [a, r, p] = await Promise.all([
        db.appointment.findFirst({ where, select: { id: true } }),
        db.medicalRecord.findFirst({ where, select: { id: true } }),
        db.prescription.findFirst({ where, select: { id: true } })
    ]);
    return Boolean(a || r || p);
};

/** Load facts + decide. Returns the decision with `actor` attached. */
export const authorizePatientAccess = async (user, patientId, opts = {}, db = prisma) => {
    const actor = await resolveActor(user, db);
    if (actor?.role === "DOCTOR") {
        actor.hasCareRelationship = await hasCareRelationship(actor.doctorId, patientId, db);
    }
    return { ...decidePatientAccess(actor, patientId, opts), actor };
};

/** Express helper: send the denial and return true if access was refused. */
export const sendIfDenied = (res, decision) => {
    if (decision.allowed) return false;
    res.status(decision.status).json({ message: decision.message });
    return true;
};
