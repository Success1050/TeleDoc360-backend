import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    VALID_TRANSITIONS,
    ROLE_PERMISSIONS,
    STATES,
    TERMINAL_STATES,
    FSMError,
    validateTransition,
    transitionState
} from "../src/services/appointmentFSMService.js";

/**
 * These tests import the real FSM module (the previous version of this
 * file tested a hand-copied matrix, which could drift from production).
 */

const ROLES = ["PATIENT", "DOCTOR", "ADMIN"];
const reasonFor = (target) => (target === "CANCELLED" ? "patient unwell" : "");

// Expected matrix written out independently, as in the report's transition table.
const EXPECTED_EDGES = new Set([
    "REQUESTED>APPROVED", "REQUESTED>CANCELLED",
    "APPROVED>CONFIRMED", "APPROVED>CANCELLED", "APPROVED>RESCHEDULED",
    "CONFIRMED>IN_PROGRESS", "CONFIRMED>CANCELLED", "CONFIRMED>NO_SHOW", "CONFIRMED>RESCHEDULED",
    "IN_PROGRESS>COMPLETED", "IN_PROGRESS>CANCELLED"
]);

describe("FSM transition function δ (pure guard)", () => {
    test("FSM-01: the production matrix equals the documented matrix (11 edges)", () => {
        const actual = new Set();
        for (const from of STATES) for (const to of VALID_TRANSITIONS[from]) actual.add(`${from}>${to}`);
        assert.deepEqual([...actual].sort(), [...EXPECTED_EDGES].sort());
    });

    test("FSM-02: all 8×8 (from, to) pairs — legal edges pass for ADMIN, every other pair is rejected", () => {
        let accepted = 0, rejected = 0;
        for (const from of STATES) {
            for (const to of STATES) {
                const legal = EXPECTED_EDGES.has(`${from}>${to}`);
                if (legal) {
                    assert.equal(validateTransition(from, to, "ADMIN", reasonFor(to)), true);
                    accepted++;
                } else {
                    assert.throws(() => validateTransition(from, to, "ADMIN", reasonFor(to)),
                        (e) => e instanceof FSMError && e.code === "ILLEGAL_TRANSITION");
                    rejected++;
                }
            }
        }
        assert.equal(accepted, 11);
        assert.equal(rejected, 53);
    });

    test("FSM-03: terminal states are exactly COMPLETED, CANCELLED, NO_SHOW, RESCHEDULED", () => {
        assert.deepEqual([...TERMINAL_STATES].sort(), ["CANCELLED", "COMPLETED", "NO_SHOW", "RESCHEDULED"]);
    });

    test("FSM-04: role permission matrix for every legal edge × role (33 cases)", () => {
        for (const edge of EXPECTED_EDGES) {
            const [from, to] = edge.split(">");
            for (const role of ROLES) {
                const permitted = ROLE_PERMISSIONS[to].includes(role);
                if (permitted) {
                    assert.equal(validateTransition(from, to, role, reasonFor(to)), true, `${role} ${edge}`);
                } else {
                    assert.throws(() => validateTransition(from, to, role, reasonFor(to)),
                        (e) => e.status === 403 && e.code === "ROLE_FORBIDDEN", `${role} ${edge}`);
                }
            }
        }
    });

    test("FSM-05: a PATIENT cannot approve, start, complete or mark NO_SHOW", () => {
        assert.throws(() => validateTransition("REQUESTED", "APPROVED", "PATIENT"), { code: "ROLE_FORBIDDEN" });
        assert.throws(() => validateTransition("CONFIRMED", "IN_PROGRESS", "PATIENT"), { code: "ROLE_FORBIDDEN" });
        assert.throws(() => validateTransition("IN_PROGRESS", "COMPLETED", "PATIENT"), { code: "ROLE_FORBIDDEN" });
        assert.throws(() => validateTransition("CONFIRMED", "NO_SHOW", "PATIENT"), { code: "ROLE_FORBIDDEN" });
    });

    test("FSM-06: cancellation requires a non-blank reason", () => {
        assert.throws(() => validateTransition("REQUESTED", "CANCELLED", "PATIENT", ""), { code: "REASON_REQUIRED" });
        assert.throws(() => validateTransition("REQUESTED", "CANCELLED", "PATIENT", "   "), { code: "REASON_REQUIRED" });
        assert.equal(validateTransition("REQUESTED", "CANCELLED", "PATIENT", "travel"), true);
    });

    test("FSM-07: unknown target state and unknown current state are rejected", () => {
        assert.throws(() => validateTransition("REQUESTED", "ARCHIVED", "ADMIN"), { code: "UNKNOWN_STATE" });
        assert.throws(() => validateTransition("BOGUS", "APPROVED", "ADMIN"), { code: "ILLEGAL_TRANSITION" });
    });

    test("FSM-08: happy path REQUESTED → APPROVED → CONFIRMED → IN_PROGRESS → COMPLETED", () => {
        let s = "REQUESTED";
        for (const [next, role] of [["APPROVED", "DOCTOR"], ["CONFIRMED", "PATIENT"], ["IN_PROGRESS", "DOCTOR"], ["COMPLETED", "DOCTOR"]]) {
            assert.equal(validateTransition(s, next, role), true);
            s = next;
        }
        assert.equal(VALID_TRANSITIONS[s].length, 0);
    });
});

// ---------------------------------------------------------------
// transitionState() against an in-memory Prisma double
// ---------------------------------------------------------------

const PATIENT_USER = { id: "u-pat", role: "PATIENT" };
const OTHER_PATIENT_USER = { id: "u-pat2", role: "PATIENT" };
const DOCTOR_USER = { id: "u-doc", role: "DOCTOR" };
const OTHER_DOCTOR_USER = { id: "u-doc2", role: "DOCTOR" };
const UNAPPROVED_DOCTOR_USER = { id: "u-doc3", role: "DOCTOR" };
const ADMIN_USER = { id: "u-adm", role: "ADMIN" };

const makeDb = (status = "REQUESTED") => {
    const appt = { id: "a1", patientId: "p1", doctorId: "d1", status, duration: 30, patient: {}, doctor: {} };
    const history = [];
    const patients = { "u-pat": { id: "p1" }, "u-pat2": { id: "p2" } };
    const doctors = {
        "u-doc": { id: "d1", isApproved: true },
        "u-doc2": { id: "d2", isApproved: true },
        "u-doc3": { id: "d1", isApproved: false }
    };
    // A tiny lock so the compare-and-set is atomic, as a row-level UPDATE is in PostgreSQL.
    let chain = Promise.resolve();
    const db = {
        appt,
        history,
        patient: { findUnique: async ({ where }) => patients[where.userId] || null },
        doctor: { findUnique: async ({ where }) => doctors[where.userId] || null },
        appointment: {
            findUnique: async ({ where }) => (where.id === appt.id ? { ...appt } : null),
            updateMany: async ({ where, data }) => {
                // yield first, so concurrent callers really interleave
                await new Promise((r) => setImmediate(r));
                if (where.id === appt.id && where.status === appt.status) {
                    Object.assign(appt, data);
                    return { count: 1 };
                }
                return { count: 0 };
            }
        },
        appointmentStatusHistory: { create: async ({ data }) => history.push(data) },
        $transaction: (fn) => {
            const run = chain.then(() => fn(db));
            chain = run.catch(() => {});
            return run;
        }
    };
    return db;
};

const run = (db, user, targetState, reason = "", effects = []) =>
    transitionState({
        appointmentId: "a1", targetState, user, reason, db,
        sideEffects: async (e) => effects.push(e.targetState)
    });

describe("FSM transitionState() with ownership and compare-and-set", () => {
    test("FSM-09: assigned doctor approves; status, history and side effect each recorded once", async () => {
        const db = makeDb("REQUESTED");
        const effects = [];
        const out = await run(db, DOCTOR_USER, "APPROVED", "", effects);
        assert.equal(out.status, "APPROVED");
        assert.ok(db.appt.approvedAt instanceof Date);
        assert.equal(db.history.length, 1);
        assert.deepEqual([db.history[0].previousStatus, db.history[0].newStatus], ["REQUESTED", "APPROVED"]);
        assert.deepEqual(effects, ["APPROVED"]);
    });

    test("FSM-10: another doctor cannot transition someone else's appointment (403)", async () => {
        const db = makeDb("REQUESTED");
        await assert.rejects(run(db, OTHER_DOCTOR_USER, "APPROVED"), (e) => e.status === 403 && e.code === "ACCESS_DENIED");
        assert.equal(db.appt.status, "REQUESTED");
    });

    test("FSM-11: another patient cannot cancel someone else's appointment (403)", async () => {
        const db = makeDb("REQUESTED");
        await assert.rejects(run(db, OTHER_PATIENT_USER, "CANCELLED", "x"), (e) => e.status === 403);
        assert.equal(db.appt.status, "REQUESTED");
        assert.equal(db.history.length, 0);
    });

    test("FSM-12: an unapproved doctor, even if assigned, cannot transition (403)", async () => {
        const db = makeDb("REQUESTED");
        await assert.rejects(run(db, UNAPPROVED_DOCTOR_USER, "APPROVED"), (e) => e.status === 403);
    });

    test("FSM-13: the owning patient cancels with a reason; cancelledBy and reason stored", async () => {
        const db = makeDb("APPROVED");
        await run(db, PATIENT_USER, "CANCELLED", "  feeling better  ");
        assert.equal(db.appt.status, "CANCELLED");
        assert.equal(db.appt.cancelledBy, "PATIENT");
        assert.equal(db.appt.cancellationReason, "feeling better");
    });

    test("FSM-14: admin may act on any appointment", async () => {
        const db = makeDb("IN_PROGRESS");
        await run(db, ADMIN_USER, "COMPLETED");
        assert.equal(db.appt.status, "COMPLETED");
    });

    test("FSM-15: missing appointment → 404", async () => {
        const db = makeDb();
        await assert.rejects(
            transitionState({ appointmentId: "nope", targetState: "APPROVED", user: ADMIN_USER, db }),
            (e) => e.status === 404
        );
    });

    test("FSM-16: a repeated COMPLETED request on a completed appointment is rejected; reward not paid twice", async () => {
        const db = makeDb("IN_PROGRESS");
        const effects = [];
        await run(db, DOCTOR_USER, "COMPLETED", "", effects);
        await assert.rejects(run(db, DOCTOR_USER, "COMPLETED", "", effects), { code: "ILLEGAL_TRANSITION" });
        assert.deepEqual(effects, ["COMPLETED"]);
    });

    test("FSM-17: 10 concurrent COMPLETED requests → exactly 1 succeeds, 9 get 409, side effect once", async () => {
        const db = makeDb("IN_PROGRESS");
        const effects = [];
        const results = await Promise.allSettled(
            Array.from({ length: 10 }, () => run(db, DOCTOR_USER, "COMPLETED", "", effects))
        );
        const ok = results.filter((r) => r.status === "fulfilled");
        const conflicts = results.filter((r) => r.status === "rejected" && r.reason.status === 409);
        assert.equal(ok.length, 1);
        assert.equal(conflicts.length, 9);
        assert.equal(db.history.length, 1);
        assert.deepEqual(effects, ["COMPLETED"]);
    });

    test("FSM-18: racing CANCELLED (patient) vs IN_PROGRESS (doctor) → one wins, the other 409", async () => {
        const db = makeDb("CONFIRMED");
        const results = await Promise.allSettled([
            run(db, PATIENT_USER, "CANCELLED", "clash"),
            run(db, DOCTOR_USER, "IN_PROGRESS")
        ]);
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
        assert.equal(results.filter((r) => r.status === "rejected" && r.reason.status === 409).length, 1);
        assert.ok(["CANCELLED", "IN_PROGRESS"].includes(db.appt.status));
        assert.equal(db.history.length, 1);
    });

    test("FSM-19: a side-effect failure does not undo a committed transition", async () => {
        const db = makeDb("CONFIRMED");
        const out = await transitionState({
            appointmentId: "a1", targetState: "NO_SHOW", user: DOCTOR_USER, db,
            sideEffects: async () => { throw new Error("smtp down"); }
        });
        assert.equal(out.status, "NO_SHOW");
    });
});
