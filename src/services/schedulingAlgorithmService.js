import { prisma } from "../config/db.js";
import {
    MINUTE_MS,
    findFirstConflict,
    computeRankedAlternatives,
    clockToEpoch,
    epochToClock
} from "./intervalScheduling.js";

/**
 * Adaptive Intelligent Appointment Scheduling Algorithm (Section 3.C.1)
 * Multi-factor priority score calculation:
 * PriorityScore = (0.45 * PatientRiskScore) +
 *                 (0.30 * UrgencyLevelScore) +
 *                 (0.15 * DoctorWorkloadBalance) +
 *                 (0.10 * TemporalProximity)
 */

export const calculateUrgencyScore = (urgencyLevel) => {
    switch ((urgencyLevel || "MEDIUM").toUpperCase()) {
        case "EMERGENCY": return 100;
        case "HIGH": return 75;
        case "MEDIUM": return 45;
        case "LOW": return 20;
        default: return 40;
    }
};

export const calculateTemporalProximityScore = (targetDateTime) => {
    const diffHours = (new Date(targetDateTime).getTime() - Date.now()) / (1000 * 60 * 60);
    if (diffHours <= 0) return 100;
    if (diffHours <= 12) return 90;
    if (diffHours <= 24) return 80;
    if (diffHours <= 72) return 60;
    if (diffHours <= 168) return 40; // 1 week
    return 20;
};

export const calculateDoctorWorkloadIndex = async (doctorId, targetDate) => {
    const { dayStart, dayEnd } = utcDayBounds(targetDate);
    const startOfDay = new Date(dayStart);
    const endOfDay = new Date(dayEnd - 1);

    const activeAppointmentsCount = await prisma.appointment.count({
        where: {
            doctorId,
            appointmentDate: {
                gte: startOfDay,
                lte: endOfDay
            },
            status: { in: BLOCKING_STATUSES }
        }
    });

    // Inverse load balance score: lighter workload gives higher balance score (0 - 100)
    // E.g. 0 appointments = 100, 8 appointments = 20, >10 = 5
    const balanceScore = Math.max(10, 100 - (activeAppointmentsCount * 10));
    return { activeAppointmentsCount, balanceScore };
};

export const computePriorityScore = ({
    patientRiskScore,
    urgencyLevel,
    doctorWorkloadBalance,
    targetDateTime
}) => {
    const urgencyScore = calculateUrgencyScore(urgencyLevel);
    const temporalProximityScore = calculateTemporalProximityScore(targetDateTime);

    const raw = (
        (0.45 * (patientRiskScore || 20)) +
        (0.30 * urgencyScore) +
        (0.15 * doctorWorkloadBalance) +
        (0.10 * temporalProximityScore)
    );

    return parseFloat(raw.toFixed(2));
};


// ============================================================
// Conflict detection & alternative-slot generation
// ============================================================

/**
 * Appointment states that occupy the doctor's and patient's time.
 * COMPLETED, CANCELLED, NO_SHOW and RESCHEDULED release the interval.
 */
export const BLOCKING_STATUSES = ["REQUESTED", "APPROVED", "CONFIRMED", "IN_PROGRESS"];

const DAY_MS = 24 * 60 * MINUTE_MS;

/** UTC calendar-day bounds [dayStart, dayEnd) for a date or "YYYY-MM-DD". */
export const utcDayBounds = (dateLike) => {
    const d = new Date(typeof dateLike === "string" && dateLike.length === 10 ? `${dateLike}T00:00:00.000Z` : dateLike);
    const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return { dayStart, dayEnd: dayStart + DAY_MS };
};

/** Appointment row -> half-open interval using its own stored duration. */
export const appointmentToInterval = (appt) => {
    const start = new Date(appt.appointmentTime || appt.appointmentDate).getTime();
    return { start, end: start + (appt.duration || 30) * MINUTE_MS, appointment: appt };
};

/**
 * Load blocking appointments that can intersect [dayStart, dayEnd).
 * The window starts one day earlier so an appointment that began the previous
 * evening and runs past midnight is still seen. The predicate uses the
 * indexed columns doctorId/patientId, appointmentDate and status.
 */
const loadBlockingIntervals = async (db, where, dayStart, dayEnd) => {
    const rows = await db.appointment.findMany({
        where: {
            ...where,
            appointmentDate: { gte: new Date(dayStart - DAY_MS), lt: new Date(dayEnd) },
            status: { in: BLOCKING_STATUSES }
        },
        select: { id: true, appointmentDate: true, appointmentTime: true, duration: true, status: true }
    });
    return rows.map(appointmentToInterval).filter(i => i.end > dayStart && i.start < dayEnd);
};

/**
 * Algorithm 1 - conflict detection for a requested interval.
 * Two indexed queries (doctor, patient) then a linear scan of each:
 * O(A_d + A_p) comparisons. `db` may be a transaction client so the check
 * can be repeated inside the booking transaction.
 */
export const checkOverlappingAppointments = async (doctorId, patientId, startDateTime, durationMinutes = 30, db = prisma) => {
    const start = new Date(startDateTime).getTime();
    const requested = { start, end: start + durationMinutes * MINUTE_MS };
    const { dayStart, dayEnd } = utcDayBounds(new Date(start));

    const doctorIntervals = await loadBlockingIntervals(db, { doctorId }, dayStart, dayEnd);
    const doctorClash = findFirstConflict(requested, doctorIntervals);
    if (doctorClash) {
        return {
            conflict: true,
            party: "DOCTOR",
            conflictingAppointment: doctorClash.appointment,
            reason: `Doctor has an existing ${doctorClash.appointment.status} appointment from ${epochToClock(doctorClash.start)} to ${epochToClock(doctorClash.end)} (UTC)`
        };
    }

    if (patientId) {
        const patientIntervals = await loadBlockingIntervals(db, { patientId }, dayStart, dayEnd);
        const patientClash = findFirstConflict(requested, patientIntervals);
        if (patientClash) {
            return {
                conflict: true,
                party: "PATIENT",
                conflictingAppointment: patientClash.appointment,
                reason: "Patient already has a consultation scheduled during this time window."
            };
        }
    }

    return { conflict: false };
};

/**
 * Doctor availability windows and BLOCKED periods for a UTC day.
 * Date-specific AVAILABLE rows are used in place of the recurring weekly
 * pattern when present (a per-date override); BLOCKED rows (recurring or
 * date-specific) are always subtracted.
 */
const loadAvailability = async (db, doctorId, dayStart, dayEnd) => {
    const dayOfWeek = new Date(dayStart).getUTCDay();
    const rows = await db.availabilitySlot.findMany({
        where: {
            doctorId,
            OR: [
                { isRecurring: true, dayOfWeek, date: null },
                { date: { gte: new Date(dayStart), lt: new Date(dayEnd) } }
            ]
        }
    });

    const toInterval = (row) => ({
        start: clockToEpoch(dayStart, row.startTime),
        end: clockToEpoch(dayStart, row.endTime)
    });

    const available = rows.filter(r => r.status === "AVAILABLE");
    const dated = available.filter(r => r.date);
    const windows = (dated.length ? dated : available.filter(r => !r.date)).map(toInterval);
    const blocked = rows.filter(r => r.status === "BLOCKED").map(toInterval);
    return { windows, blocked };
};

/**
 * Algorithm 2 - ranked alternative slots.
 * Busy set = doctor appointments + patient appointments + doctor BLOCKED
 * periods; free = availability \ busy (sort + sweep); candidates aligned to a
 * 30-minute grid that fit the full duration; top-5 by distance from the
 * requested time via a bounded heap. 3 DB reads in total, independent of
 * the number of candidates (the previous version issued one query per
 * candidate slot).
 */
export const suggestAlternativeSlots = async (doctorId, dateStr, duration = 30, options = {}) => {
    const { patientId = null, requestedStart = null, k = 5, now = Date.now(), db = prisma } = options;
    const { dayStart, dayEnd } = utcDayBounds(dateStr);
    const durationMinutes = Math.max(5, parseInt(duration) || 30);

    const [{ windows, blocked }, doctorBusy, patientBusy] = await Promise.all([
        loadAvailability(db, doctorId, dayStart, dayEnd),
        loadBlockingIntervals(db, { doctorId }, dayStart, dayEnd),
        patientId ? loadBlockingIntervals(db, { patientId }, dayStart, dayEnd) : Promise.resolve([])
    ]);

    const anchor = requestedStart ? new Date(requestedStart).getTime() : Math.max(dayStart, now);
    const ranked = computeRankedAlternatives({
        windows,
        busy: [...doctorBusy, ...patientBusy, ...blocked],
        durationMs: durationMinutes * MINUTE_MS,
        requestedStart: anchor,
        k,
        notBefore: now // never suggest a slot in the past
    });

    return ranked.map((start, index) => ({
        time: epochToClock(start),
        dateTime: new Date(start),
        rank: index + 1,
        minutesFromRequested: Math.round(Math.abs(start - anchor) / MINUTE_MS),
        // 100 for an exact match, minus 1 point per 10 minutes away, floor 10.
        suitabilityScore: Math.max(10, 100 - Math.round(Math.abs(start - anchor) / (10 * MINUTE_MS)))
    }));
};

// ============================================================
// Transaction-safe booking support
// ============================================================

export class SchedulingConflictError extends Error {
    constructor(conflict) {
        super(conflict.reason || "The requested time slot conflicts with an existing appointment.");
        this.name = "SchedulingConflictError";
        this.conflict = conflict;
    }
}

/**
 * Serialise concurrent bookings that touch the same doctor or patient.
 * pg_advisory_xact_lock blocks until the lock is free and releases it
 * automatically at COMMIT/ROLLBACK. Keys are sorted so two transactions
 * always acquire them in the same order (no deadlock).
 */
export const lockSchedules = async (tx, { doctorId, patientId }) => {
    const keys = [`doctor:${doctorId}`, `patient:${patientId}`].sort();
    for (const key of keys) {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))::text AS locked`;
    }
};

/**
 * Atomic booking: lock -> re-check -> create, all inside one transaction.
 * `create(tx)` performs the inserts and returns the created appointment.
 * Throws SchedulingConflictError if the re-check finds a clash; the
 * transaction is then rolled back and nothing is written.
 * `lock` is injectable only so tests can demonstrate the race without it.
 */
export const createAppointmentAtomically = async (db, {
    doctorId,
    patientId,
    startDateTime,
    durationMinutes,
    create,
    lock = lockSchedules
}) => db.$transaction(async (tx) => {
    await lock(tx, { doctorId, patientId });
    const recheck = await checkOverlappingAppointments(doctorId, patientId, startDateTime, durationMinutes, tx);
    if (recheck.conflict) throw new SchedulingConflictError(recheck);
    return create(tx);
});
