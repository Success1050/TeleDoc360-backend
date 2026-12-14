import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    normalizeText,
    resolveConcepts,
    validateCandidates,
    filterAndRankMedications,
    compositeScore,
    CAUTION_SAFETY_PENALTY
} from "../src/services/medicationSafety.js";
import { getRuleBasedFallback } from "../src/services/aiRecommendationService.js";

const cand = (medication, over = {}) => ({
    medication, dosage: "", reasoning: "", contraindications: [],
    safetyScore: 90, suitabilityScore: 80, availabilityScore: 90, ...over
});
const names = (r) => r.ranked.map(x => x.medication);

describe("AI-01..04 Normalisation and concept resolution", () => {
    test("AI-01 normalisation removes case, diacritics, hyphens and punctuation", () => {
        assert.equal(normalizeText("  Amoxicillin-Clavulanate (625mg) "), "amoxicillin clavulanate 625mg");
        assert.equal(normalizeText("Paracétamol"), "paracetamol");
    });
    test("AI-02 brand names and combination products resolve to ingredients and classes", () => {
        const c = resolveConcepts("Augmentin 625 mg tablet");
        assert.ok(c.ingredients.has("amoxicillin") && c.ingredients.has("clavulanate"));
        assert.ok(c.classes.has("penicillin"));
        assert.deepEqual(c.unresolved, []);
    });
    test("AI-03 multi-word aliases resolve by longest match", () => {
        assert.ok(resolveConcepts("Acetylsalicylic acid").ingredients.has("aspirin"));
        assert.ok(resolveConcepts("Tylenol").ingredients.has("paracetamol"));
    });
    test("AI-04 unknown words stay unresolved, dose units are ignored", () => {
        assert.deepEqual(resolveConcepts("Zorblaxin 20 mg").unresolved, ["zorblaxin"]);
    });
});

describe("AI-05..11 Hard safety gate", () => {
    test("AI-05 exact allergy match is excluded, case-insensitively", () => {
        const r = filterAndRankMedications([cand("IBUPROFEN"), cand("Paracetamol")], { allergens: ["ibuprofen"] });
        assert.deepEqual(names(r), ["Paracetamol"]);
        assert.equal(r.excluded[0].medication, "IBUPROFEN");
    });
    test("AI-06 class allergy: 'Penicillin' excludes Amoxicillin-Clavulanate (missed by the old substring filter)", () => {
        const r = filterAndRankMedications([cand("Amoxicillin-Clavulanate"), cand("Azithromycin")], { allergens: ["Penicillin"] });
        assert.deepEqual(names(r), ["Azithromycin"]);
        assert.match(r.excluded[0].reason, /Penicillins/);
    });
    test("AI-07 brand allergy: 'Advil' excludes ibuprofen; 'sulfa' excludes Bactrim", () => {
        assert.deepEqual(names(filterAndRankMedications([cand("Ibuprofen")], { allergens: ["Advil"] })), []);
        assert.deepEqual(names(filterAndRankMedications([cand("Bactrim DS")], { allergens: ["sulfa drugs"] })), []);
    });
    test("AI-08 no false positive from partial fragments (old filter excluded these)", () => {
        // old rule: "pentoxifylline".includes("pen") === true
        const r = filterAndRankMedications([cand("Pentoxifylline")], { allergens: ["pen"] });
        assert.deepEqual(names(r), ["Pentoxifylline"]);
        // old rule: "codeine".includes("code") === true
        assert.deepEqual(names(filterAndRankMedications([cand("Codeine")], { allergens: ["code"] })), ["Codeine"]);
    });
    test("AI-09 unrecognised allergen still matches as a whole-token phrase", () => {
        const r = filterAndRankMedications([cand("Zorblaxin Forte"), cand("Paracetamol")], { allergens: ["zorblaxin"] });
        assert.deepEqual(names(r), ["Paracetamol"]);
    });
    test("AI-10 multiple allergies are all enforced", () => {
        const r = filterAndRankMedications(
            [cand("Amoxicillin"), cand("Ibuprofen"), cand("Azithromycin"), cand("Paracetamol")],
            { allergens: ["penicillin", "NSAIDs", "erythromycin"] }
        );
        // erythromycin allergy: azithromycin is a macrolide -> kept with caution
        assert.deepEqual(names(r), ["Paracetamol", "Azithromycin"]);
    });
    test("AI-11 contraindication matching a recorded condition excludes the candidate", () => {
        const r = filterAndRankMedications(
            [cand("Lisinopril", { contraindications: ["Pregnancy", "History of angioedema"] }), cand("Amlodipine")],
            { conditions: ["Pregnancy - second trimester"] }
        );
        assert.deepEqual(names(r), ["Amlodipine"]);
        assert.match(r.excluded[0].reason, /condition/);
    });
});

describe("AI-12..13 Cross-reactivity caution (soft stage)", () => {
    test("AI-12 drug-level allergy flags same-class drugs and lowers their safety score", () => {
        const r = filterAndRankMedications([cand("Ampicillin", { safetyScore: 90 })], { allergens: ["Amoxicillin"] });
        assert.equal(r.ranked.length, 1);
        assert.equal(r.ranked[0].safetyScore, 90 - CAUTION_SAFETY_PENALTY);
        assert.match(r.ranked[0].caution, /Penicillins/);
    });
    test("AI-13 a candidate whose own contraindications name the allergic class is excluded", () => {
        const fallback = getRuleBasedFallback("bacterial infection");
        const r = filterAndRankMedications(fallback, { allergens: ["Ampicillin"] });
        // Amoxicillin-Clavulanate lists "Penicillin allergy" as a contraindication
        assert.deepEqual(names(r), ["Azithromycin"]);
    });
});

describe("AI-14..18 Validation of untrusted model output", () => {
    test("AI-14 empty / non-array input yields no recommendations", () => {
        assert.deepEqual(filterAndRankMedications([]).ranked, []);
        assert.deepEqual(filterAndRankMedications(null).ranked, []);
        assert.deepEqual(filterAndRankMedications({ medication: "x" }).ranked, []);
    });
    test("AI-15 items without a medication name are rejected instead of crashing", () => {
        const { valid, rejected } = validateCandidates([{ dosage: "5mg" }, { medication: 42 }, { medication: "  " }, cand("Paracetamol")]);
        assert.equal(valid.length, 1);
        assert.equal(rejected.length, 3);
    });
    test("AI-16 duplicates (same ingredients, different spelling/brand) are removed", () => {
        const { valid } = validateCandidates([cand("Ibuprofen"), cand("ADVIL"), cand("Augmentin"), cand("Amoxicillin + Clavulanic acid")]);
        assert.deepEqual(valid.map(v => v.medication), ["Ibuprofen", "Augmentin"]);
    });
    test("AI-17 scores are clamped to [0,100]; missing -> defaults; explicit 0 is kept", () => {
        const [v] = validateCandidates([cand("Paracetamol", { safetyScore: 250, suitabilityScore: "abc", availabilityScore: 0 })]).valid;
        assert.equal(v.safetyScore, 100);
        assert.equal(v.suitabilityScore, 75);
        assert.equal(v.availabilityScore, 0);
    });
    test("AI-18 composite formula 0.40*S + 0.35*U + 0.25*A", () => {
        assert.equal(compositeScore({ safetyScore: 90, suitabilityScore: 80, availabilityScore: 70 }), 81.5);
    });
});

describe("AI-19..21 Ranking and invariants", () => {
    test("AI-19 sorted by composite descending; ties broken by safety, then name", () => {
        const r = filterAndRankMedications([
            cand("Naproxen", { safetyScore: 80, suitabilityScore: 80, availabilityScore: 80 }),      // 80
            cand("Cefalexin", { safetyScore: 70, suitabilityScore: 80, availabilityScore: 96 }),     // 80
            cand("Azithromycin", { safetyScore: 80, suitabilityScore: 80, availabilityScore: 80 }),  // 80
            cand("Paracetamol", { safetyScore: 98, suitabilityScore: 85, availabilityScore: 100 })   // 93.95
        ]);
        assert.deepEqual(names(r), ["Paracetamol", "Azithromycin", "Naproxen", "Cefalexin"]);
    });
    test("AI-20 invariant: an excluded candidate never appears in the ranked list, whatever its score", () => {
        const r = filterAndRankMedications(
            [cand("Amoxicillin", { safetyScore: 100, suitabilityScore: 100, availabilityScore: 100 }), cand("Paracetamol", { safetyScore: 10 })],
            { allergens: ["penicillins"] }
        );
        assert.ok(!names(r).includes("Amoxicillin"));
    });
    test("AI-21 fallback engine is deterministic and passes through the same gate", () => {
        const a = filterAndRankMedications(getRuleBasedFallback("fever"), { allergens: ["Penicillin"] });
        const b = filterAndRankMedications(getRuleBasedFallback("fever"), { allergens: ["Penicillin"] });
        assert.deepEqual(a, b);
        assert.deepEqual(names(a), ["Azithromycin"]);
    });
});
