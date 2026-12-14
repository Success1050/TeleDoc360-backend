import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    decidePatientAccess,
    decideAppointmentAccess,
    decideClinicalWriter,
    resolveActor,
    hasCareRelationship,
    authorizePatientAccess
} from "../src/services/accessControl.js";
import { validatePatientReputationForSlot } from "../src/services/reputationIncentiveService.js";

const admin = { role: "ADMIN" };
const patientP1 = { role: "PATIENT", patientId: "p1" };
const patientNoProfile = { role: "PATIENT", patientId: null };
const doctorLinked = { role: "DOCTOR", doctorId: "d1", doctorApproved: true, hasCareRelationship: true };
const doctorUnlinked = { role: "DOCTOR", doctorId: "d2", doctorApproved: true, hasCareRelationship: false };
const doctorUnapproved = { role: "DOCTOR", doctorId: "d1", doctorApproved: false, hasCareRelationship: true };

describe("Patient-data permission matrix", () => {
    const cases = [
        // [id, actor, target, opts, expectedStatus or "ALLOW"]
        ["ACL-01 admin → any patient", admin, "p9", {}, "ALLOW"],
        ["ACL-02 patient → own record", patientP1, "p1", {}, "ALLOW"],
        ["ACL-03 patient → other patient", patientP1, "p2", {}, 403],
        ["ACL-04 patient without profile", patientNoProfile, "p1", {}, 404],
        ["ACL-05 doctor with care relationship", doctorLinked, "p1", {}, "ALLOW"],
        ["ACL-06 doctor without relationship", doctorUnlinked, "p1", {}, 403],
        ["ACL-07 unapproved doctor, read", doctorUnapproved, "p1", {}, "ALLOW"],
        ["ACL-08 unapproved doctor, write", doctorUnapproved, "p1", { requireApprovedDoctor: true }, 403],
        ["ACL-09 unauthenticated", null, "p1", {}, 401],
        ["ACL-10 unknown role", { role: "NURSE" }, "p1", {}, 403]
    ];
    for (const [name, actor, target, opts, expected] of cases) {
        test(name, () => {
            const d = decidePatientAccess(actor, target, opts);
            if (expected === "ALLOW") assert.equal(d.allowed, true);
            else {
                assert.equal(d.allowed, false);
                assert.equal(d.status, expected);
            }
        });
    }
});

describe("Appointment ownership matrix", () => {
    const appt = { patientId: "p1", doctorId: "d1" };
    test("ACL-11: admin, owning patient and assigned doctor are allowed", () => {
        assert.equal(decideAppointmentAccess(admin, appt).allowed, true);
        assert.equal(decideAppointmentAccess(patientP1, appt).allowed, true);
        assert.equal(decideAppointmentAccess(doctorLinked, appt).allowed, true);
    });
    test("ACL-12: other patient / other doctor → 403; missing appointment → 404", () => {
        assert.equal(decideAppointmentAccess({ role: "PATIENT", patientId: "p2" }, appt).status, 403);
        assert.equal(decideAppointmentAccess(doctorUnlinked, appt).status, 403);
        assert.equal(decideAppointmentAccess(admin, null).status, 404);
    });
    test("ACL-13: assigned but unapproved doctor blocked only when approval is required", () => {
        assert.equal(decideAppointmentAccess(doctorUnapproved, appt).allowed, true);
        assert.equal(decideAppointmentAccess(doctorUnapproved, appt, { requireApprovedDoctor: true }).status, 403);
    });
});

describe("Clinical writer (prescriptions, records, AI decision support)", () => {
    test("ACL-14: only approved doctors or admins", () => {
        assert.equal(decideClinicalWriter(admin).allowed, true);
        assert.equal(decideClinicalWriter(doctorLinked).allowed, true);
        assert.equal(decideClinicalWriter(doctorUnapproved).status, 403);
        assert.equal(decideClinicalWriter(patientP1).status, 403);
        assert.equal(decideClinicalWriter(null).status, 401);
    });
});

describe("Loaders against a Prisma double", () => {
    const db = {
        patient: { findUnique: async ({ where }) => (where.userId === "u1" ? { id: "p1" } : null) },
        doctor: { findUnique: async ({ where }) => (where.userId === "u2" ? { id: "d1", isApproved: true } : null) },
        appointment: { findFirst: async ({ where }) => (where.doctorId === "d1" && where.patientId === "p1" ? { id: "a" } : null) },
        medicalRecord: { findFirst: async () => null },
        prescription: { findFirst: async ({ where }) => (where.doctorId === "d1" && where.patientId === "p3" ? { id: "rx" } : null) }
    };
    test("ACL-15: resolveActor maps user → patient/doctor profile", async () => {
        assert.deepEqual(await resolveActor({ id: "u1", role: "PATIENT" }, db), { role: "PATIENT", userId: "u1", patientId: "p1" });
        assert.deepEqual(await resolveActor({ id: "u2", role: "DOCTOR" }, db), { role: "DOCTOR", userId: "u2", doctorId: "d1", doctorApproved: true });
        assert.equal(await resolveActor(null, db), null);
    });
    test("ACL-16: care relationship from an appointment or a prescription", async () => {
        assert.equal(await hasCareRelationship("d1", "p1", db), true);
        assert.equal(await hasCareRelationship("d1", "p3", db), true);
        assert.equal(await hasCareRelationship("d1", "p2", db), false);
    });
    test("ACL-17: authorizePatientAccess end to end", async () => {
        const doc = { id: "u2", role: "DOCTOR" };
        assert.equal((await authorizePatientAccess(doc, "p1", {}, db)).allowed, true);
        assert.equal((await authorizePatientAccess(doc, "p2", {}, db)).status, 403);
        assert.equal((await authorizePatientAccess({ id: "u1", role: "PATIENT" }, "p2", {}, db)).status, 403);
    });
});

describe("Reputation gate regression", () => {
    test("REP-01: reputation 0 is NOT treated as 100 at peak hours", () => {
        assert.equal(validatePatientReputationForSlot({ reputationScore: 0 }, "10:00").allowed, false);
    });
    test("REP-02: missing score defaults to 100; boundary 50 allowed, 49.99 blocked; off-peak always allowed", () => {
        assert.equal(validatePatientReputationForSlot({ reputationScore: null }, "10:00").allowed, true);
        assert.equal(validatePatientReputationForSlot({ reputationScore: 50 }, "09:00").allowed, true);
        assert.equal(validatePatientReputationForSlot({ reputationScore: 49.99 }, "15:30").allowed, false);
        assert.equal(validatePatientReputationForSlot({ reputationScore: 0 }, "11:00").allowed, true);
        assert.equal(validatePatientReputationForSlot({ reputationScore: 0 }, "16:00").allowed, true);
    });
});
