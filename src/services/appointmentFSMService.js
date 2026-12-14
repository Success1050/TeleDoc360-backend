import { prisma } from "../config/db.js";
import { handlePatientAppointmentCompletion, handleDoctorAppointmentCompletion } from "./reputationIncentiveService.js";
import { sendAppointmentCancellation } from "./emailService.js";
import { resolveActor, decideAppointmentAccess } from "./accessControl.js";

/**
 * Appointment Lifecycle Finite State Machine (Section 3.C.2)
 *
 * M = (Q, Σ, δ, q0, F)
 *   Q  = { REQUESTED, APPROVED, CONFIRMED, IN_PROGRESS,
 *          COMPLETED, CANCELLED, NO_SHOW, RESCHEDULED }
 *   Σ  = target states requested by an actor with role ∈ {PATIENT, DOCTOR, ADMIN}
 *   δ  = VALID_TRANSITIONS (below), further restricted by ROLE_PERMISSIONS
 *        and by ownership (the actor must be the appointment's patient,
 *        its assigned doctor, or an admin)
 *   q0 = REQUESTED
 *   F  = { COMPLETED, CANCELLED, NO_SHOW, RESCHEDULED } (no outgoing edges)
 *
 * Every decision is O(1): constant-size table lookups.
 *
 * Concurrency: the state change is a compare-and-set
 *   UPDATE appointment SET status = target WHERE id = ? AND status = current
 * so if two requests race from the same state, exactly one updates a row;
 * the other gets 409 and no side effects (reputation, e-mail) run for it.
 */

export const VALID_TRANSITIONS = Object.freeze({
    REQUESTED: Object.freeze(["APPROVED", "CANCELLED"]),
    APPROVED: Object.freeze(["CONFIRMED", "CANCELLED", "RESCHEDULED"]),
    CONFIRMED: Object.freeze(["IN_PROGRESS", "CANCELLED", "NO_SHOW", "RESCHEDULED"]),
    IN_PROGRESS: Object.freeze(["COMPLETED", "CANCELLED"]),
    COMPLETED: Object.freeze([]),
    CANCELLED: Object.freeze([]),
    NO_SHOW: Object.freeze([]),
    RESCHEDULED: Object.freeze([])
});

export const STATES = Object.freeze(Object.keys(VALID_TRANSITIONS));
export const TERMINAL_STATES = Object.freeze(STATES.filter((s) => VALID_TRANSITIONS[s].length === 0));

// Roles allowed to move an appointment INTO each target state.
export const ROLE_PERMISSIONS = Object.freeze({
    APPROVED: Object.freeze(["DOCTOR", "ADMIN"]),
    CONFIRMED: Object.freeze(["PATIENT", "DOCTOR", "ADMIN"]),
    IN_PROGRESS: Object.freeze(["DOCTOR", "ADMIN"]),
    COMPLETED: Object.freeze(["DOCTOR", "ADMIN"]),
    NO_SHOW: Object.freeze(["DOCTOR", "ADMIN"]),
    CANCELLED: Object.freeze(["PATIENT", "DOCTOR", "ADMIN"]),
    RESCHEDULED: Object.freeze(["PATIENT", "DOCTOR", "ADMIN"])
});

export class FSMError extends Error {
    constructor(message, status = 400, code = "INVALID_TRANSITION") {
        super(message);
        this.name = "FSMError";
        this.status = status;
        this.code = code;
    }
}

/**
 * Pure guard: throws FSMError if (current --target--> by role) is not allowed.
 * Order of checks: unknown state, illegal edge, role, cancellation reason.
 */
export const validateTransition = (currentState, targetState, actorRole, reason = "") => {
    if (!STATES.includes(targetState)) {
        throw new FSMError(`Unknown target state '${targetState}'.`, 400, "UNKNOWN_STATE");
    }
    const allowedTargets = VALID_TRANSITIONS[currentState] || [];
    if (!allowedTargets.includes(targetState)) {
        throw new FSMError(
            `Illegal state transition from '${currentState}' to '${targetState}'. Permitted transitions: [${allowedTargets.join(", ") || "None - Terminal State"}]`,
            400,
            "ILLEGAL_TRANSITION"
        );
    }
    const permittedRoles = ROLE_PERMISSIONS[targetState] || [];
    if (!permittedRoles.includes(actorRole)) {
        throw new FSMError(
            `Role '${actorRole}' is not authorized to transition appointment to '${targetState}'. Allowed: [${permittedRoles.join(", ")}]`,
            403,
            "ROLE_FORBIDDEN"
        );
    }
    if (targetState === "CANCELLED" && !(typeof reason === "string" && reason.trim())) {
        throw new FSMError("Cancellation reason is required when transitioning to CANCELLED state.", 400, "REASON_REQUIRED");
    }
    return true;
};

const buildUpdateData = (targetState, actorRole, reason, now) => {
    const data = { status: targetState };
    if (targetState === "APPROVED") data.approvedAt = now;
    else if (targetState === "COMPLETED") data.completedAt = now;
    else if (targetState === "CANCELLED") {
        data.cancelledAt = now;
        data.cancelledBy = actorRole;
        data.cancellationReason = reason.trim();
    }
    return data;
};

const defaultSideEffects = async ({ appointment, targetState, actorRole, reason }) => {
    if (targetState === "COMPLETED") {
        await handlePatientAppointmentCompletion(appointment.patientId, true);
        await handleDoctorAppointmentCompletion(appointment.doctorId, appointment.duration || 30);
    } else if (targetState === "NO_SHOW") {
        await handlePatientAppointmentCompletion(appointment.patientId, false);
    } else if (targetState === "CANCELLED") {
        const toDoctor = actorRole === "PATIENT";
        const recipientEmail = toDoctor ? appointment.doctor?.user?.email : appointment.patient?.user?.email;
        const recipientUserId = toDoctor ? appointment.doctor?.userId : appointment.patient?.userId;
        if (recipientEmail) {
            await sendAppointmentCancellation(appointment, recipientEmail, recipientUserId, reason);
        }
    }
};

/**
 * Apply one transition.
 * @param {object}  p
 * @param {string}  p.appointmentId
 * @param {string}  p.targetState
 * @param {object}  p.user          authenticated user { id, role }
 * @param {string} [p.reason]
 * @param {object} [p.db]           Prisma client (injectable for tests)
 * @param {function} [p.sideEffects] post-commit hook (injectable for tests)
 */
export const transitionState = async ({
    appointmentId,
    targetState,
    user,
    reason = "",
    db = prisma,
    sideEffects = defaultSideEffects,
    now = new Date()
}) => {
    const appointment = await db.appointment.findUnique({
        where: { id: appointmentId },
        include: {
            patient: { include: { user: true } },
            doctor: { include: { user: true } }
        }
    });
    if (!appointment) throw new FSMError("Appointment not found", 404, "NOT_FOUND");

    // Ownership: only the appointment's own patient, its doctor, or an admin.
    const actor = await resolveActor(user, db);
    const access = decideAppointmentAccess(actor, appointment, { requireApprovedDoctor: true });
    if (!access.allowed) throw new FSMError(access.message, access.status, "ACCESS_DENIED");

    const currentState = appointment.status;
    validateTransition(currentState, targetState, actor.role, reason);

    const updated = await db.$transaction(async (tx) => {
        // Compare-and-set: only succeeds if nobody changed the state since we read it.
        const { count } = await tx.appointment.updateMany({
            where: { id: appointmentId, status: currentState },
            data: buildUpdateData(targetState, actor.role, reason, now)
        });
        if (count !== 1) {
            throw new FSMError(
                `Appointment state changed concurrently (expected '${currentState}'). Reload and try again.`,
                409,
                "CONCURRENT_MODIFICATION"
            );
        }
        await tx.appointmentStatusHistory.create({
            data: {
                appointmentId,
                previousStatus: currentState,
                newStatus: targetState,
                changedBy: `${actor.role} (${user?.id || "System"})`,
                reason: (typeof reason === "string" && reason.trim()) || `Transitioned to ${targetState}`
            }
        });
        return tx.appointment.findUnique({ where: { id: appointmentId } });
    });

    // Runs only after a successful commit, so at most once per real transition.
    try {
        await sideEffects({ appointment, targetState, actorRole: actor.role, reason });
    } catch (sideEffectError) {
        console.error("Post-transition hook execution note:", sideEffectError.message);
    }

    return updated;
};
