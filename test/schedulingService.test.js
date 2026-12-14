/**
 * Database-layer scheduling tests against an in-memory fake of the Prisma
 * client. The fake honours the `where` predicates the service actually
 * sends (ids, date range, status list), so these tests exercise the real
 * service code paths without a live PostgreSQL instance.
 *
 * The concurrency tests (SCH-24/25) simulate PostgreSQL advisory locks with
 * an in-process mutex and insert artificial awaits between read and write to
 * force the worst-case interleaving. They verify the booking protocol
 * (lock -> re-check -> insert); they do not replace a test against a real
 * database.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    checkOverlappingAppointments,
    suggestAlternativeSlots,
    createAppointmentAtomically,
    lockSchedules,
    SchedulingConflictError
} from "../src/services/schedulingAlgorithmService.js";

const DAY = "2027-03-10"; // a Wednesday
const at = (hhmm, day = DAY) => new Date(`${day}T${hhmm}:00.000Z`);
const tick = () => new Promise(r => setImmediate(r));

const inRange = (value, range) => {
    if (!range) return true;
    const v = new Date(value).getTime();
    if (range.gte && v < new Date(range.gte).getTime()) return false;
    if (range.gt && v <= new Date(range.gt).getTime()) return false;
    if (range.lt && v >= new Date(range.lt).getTime()) return false;
    if (range.lte && v > new Date(range.lte).getTime()) return false;
    return true;
};

const makeFakeDb = ({ appointments = [], slots = [] } = {}) => {
    const locks = new Map();
    let seq = 0;
    const db = {
        appointments,
        lockLog: [],
        appointment: {
            findMany: async ({ where }) => {
                await tick(); // simulate I/O so concurrent flows interleave
                return appointments.filter(a =>
                    (!where.doctorId || a.doctorId === where.doctorId) &&
                    (!where.patientId || a.patientId === where.patientId) &&
                    inRange(a.appointmentDate, where.appointmentDate) &&
                    (!where.status?.in || where.status.in.includes(a.status))
                );
            },
            create: async ({ data }) => {
                await tick();
                const row = { id: `appt-${++seq}`, ...data };
                appointments.push(row);
                return row;
            }
        },
        availabilitySlot: {
            findMany: async ({ where }) => slots.filter(s =>
                s.doctorId === where.doctorId &&
                where.OR.some(c =>
                    (c.isRecurring && s.isRecurring && s.dayOfWeek === c.dayOfWeek && s.date == null) ||
                    (c.date && s.date && inRange(s.date, c.date))
                ))
        },
        // Advisory-lock simulation: pg_advisory_xact_lock(key) waits for the
        // previous holder of `key`; all locks are released when the tx ends.
        $transaction: async (fn) => {
            const held = [];
            const tx = {
                ...db,
                $queryRaw: async (strings, key) => {
                    db.lockLog.push(key);
                    const prev = locks.get(key) || Promise.resolve();
                    let release;
                    const mine = new Promise(r => { release = r; });
                    locks.set(key, prev.then(() => mine));
                    held.push(release);
                    await prev;
                    return [{ locked: "" }];
                }
            };
            try { return await fn(tx); } finally { held.forEach(r => r()); }
        }
    };
    return db;
};

const appt = (over) => ({
    doctorId: "doc-1",
    patientId: "pat-9",
    appointmentDate: at("00:00"),
    duration: 30,
    status: "CONFIRMED",
    ...over
});

describe("SCH-18..21 Conflict detection through the service layer", () => {
    test("SCH-18 doctor conflict is detected and attributed to the doctor", async () => {
        const db = makeFakeDb({ appointments: [appt({ appointmentTime: at("10:00") })] });
        const r = await checkOverlappingAppointments("doc-1", "pat-1", at("10:15"), 30, db);
        assert.equal(r.conflict, true);
        assert.equal(r.party, "DOCTOR");
    });
    test("SCH-19 patient conflict with a different doctor is detected", async () => {
        const db = makeFakeDb({ appointments: [appt({ doctorId: "doc-2", patientId: "pat-1", appointmentTime: at("10:00") })] });
        const r = await checkOverlappingAppointments("doc-1", "pat-1", at("10:00"), 30, db);
        assert.equal(r.party, "PATIENT");
    });
    test("SCH-20 CANCELLED / COMPLETED / NO_SHOW / RESCHEDULED appointments do not block", async () => {
        const db = makeFakeDb({
            appointments: ["CANCELLED", "COMPLETED", "NO_SHOW", "RESCHEDULED"]
                .map(status => appt({ status, appointmentTime: at("10:00") }))
        });
        const r = await checkOverlappingAppointments("doc-1", "pat-1", at("10:00"), 30, db);
        assert.equal(r.conflict, false);
    });
    test("SCH-21 appointment starting the previous evening and crossing midnight blocks", async () => {
        const db = makeFakeDb({
            appointments: [appt({ appointmentDate: at("00:00", "2027-03-09"), appointmentTime: at("23:30", "2027-03-09"), duration: 60 })]
        });
        const r = await checkOverlappingAppointments("doc-1", "pat-1", at("00:00"), 30, db);
        assert.equal(r.conflict, true);
    });
});

describe("SCH-22..23 Alternative slots from real availability", () => {
    const slots = [
        { doctorId: "doc-1", dayOfWeek: 3, startTime: "09:00", endTime: "12:00", status: "AVAILABLE", isRecurring: true, date: null },
        { doctorId: "doc-1", dayOfWeek: 3, startTime: "10:30", endTime: "11:00", status: "BLOCKED", isRecurring: false, date: at("00:00") }
    ];
    test("SCH-22 excludes doctor appointments, patient appointments and BLOCKED periods; ranked by proximity", async () => {
        const db = makeFakeDb({
            slots,
            appointments: [
                appt({ appointmentTime: at("10:00") }),                                        // doctor busy 10:00-10:30
                appt({ doctorId: "doc-2", patientId: "pat-1", appointmentTime: at("11:00") })  // patient busy 11:00-11:30
            ]
        });
        const alts = await suggestAlternativeSlots("doc-1", DAY, 30, {
            db, patientId: "pat-1", requestedStart: at("10:00"), now: at("00:00").getTime()
        });
        assert.deepEqual(alts.map(a => a.time), ["09:30", "09:00", "11:30"]);
        assert.deepEqual(alts.map(a => a.rank), [1, 2, 3]);
        assert.equal(alts[0].minutesFromRequested, 30);
    });
    test("SCH-23 a date-specific AVAILABLE slot overrides the recurring pattern", async () => {
        const db = makeFakeDb({
            slots: [...slots, { doctorId: "doc-1", dayOfWeek: 3, startTime: "15:00", endTime: "16:00", status: "AVAILABLE", isRecurring: false, date: at("00:00") }]
        });
        const alts = await suggestAlternativeSlots("doc-1", DAY, 30, { db, requestedStart: at("10:00"), now: 0 });
        assert.deepEqual(alts.map(a => a.time), ["15:00", "15:30"]);
    });
});

describe("SCH-24..26 Transaction-safe booking under concurrency", () => {
    const book = (db, patientId, lock) => createAppointmentAtomically(db, {
        doctorId: "doc-1",
        patientId,
        startDateTime: at("10:00"),
        durationMinutes: 30,
        lock,
        create: (tx) => tx.appointment.create({
            data: appt({ patientId, status: "REQUESTED", appointmentTime: at("10:00") })
        })
    });

    test("SCH-24 control: WITHOUT the lock, 10 concurrent requests double-book the doctor", async () => {
        const db = makeFakeDb();
        await Promise.allSettled(Array.from({ length: 10 }, (_, i) => book(db, `pat-${i}`, async () => {})));
        assert.ok(db.appointments.length > 1, `race reproduced: ${db.appointments.length} bookings`);
    });
    test("SCH-25 WITH lock + re-check, exactly one of 10 concurrent requests succeeds", async () => {
        const db = makeFakeDb();
        const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => book(db, `pat-${i}`)));
        assert.equal(db.appointments.length, 1);
        assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
        for (const r of results.filter(r => r.status === "rejected")) {
            assert.ok(r.reason instanceof SchedulingConflictError);
        }
    });
    test("SCH-26 locks are taken in sorted key order (deadlock avoidance)", async () => {
        const db = makeFakeDb();
        await db.$transaction(tx => lockSchedules(tx, { doctorId: "zzz", patientId: "aaa" }));
        assert.deepEqual(db.lockLog, ["doctor:zzz", "patient:aaa"]);
        db.lockLog.length = 0;
        await db.$transaction(tx => lockSchedules(tx, { doctorId: "aaa", patientId: "aaa" }));
        assert.deepEqual(db.lockLog, ["doctor:aaa", "patient:aaa"]);
    });
});
