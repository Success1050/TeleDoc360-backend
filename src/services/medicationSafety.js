/**
 * Medication Safety Filtering & Ranking (pure, database-free).
 *
 * Replaces the earlier bidirectional substring test
 *     medName.includes(allergen) || allergen.includes(medName)
 * which both missed class-level allergies (a "Penicillin" allergy did not
 * exclude "Amoxicillin-Clavulanate") and produced false positives on short
 * fragments (an allergen "pen" would exclude "Pentoxifylline").
 *
 * Pipeline (Algorithm 3 in the report):
 *   1. Normalise text (case, diacritics, punctuation, hyphens) and tokenise.
 *   2. Resolve allergens and candidates to concepts (ingredients and drug
 *      classes) with a hash-indexed alias vocabulary, longest n-gram first.
 *   3. Validate and de-duplicate the candidate list (model output is untrusted).
 *   4. Hard safety gate: exclude a candidate whose ingredients or classes
 *      intersect the patient's allergy concepts, whose name matches an
 *      unrecognised allergen as a whole-token phrase, or whose listed
 *      contraindications match a recorded allergy or condition.
 *   5. Soft caution: a candidate sharing a class with a drug the patient is
 *      allergic to is kept but flagged and its safety score is reduced.
 *   6. Composite score and deterministic sort.
 *
 * IMPORTANT LIMITATION: the vocabulary below is a small curated list that
 * covers the medications the system's fallback engine and typical model
 * output produce. It is NOT a complete pharmacological database (such as
 * RxNorm) and the output is decision support for a licensed physician, not
 * a clinically validated safety check.
 */

// ------------------------------------------------------------------
// Controlled vocabulary
// ------------------------------------------------------------------

/** Drug classes: id -> { label, aliases } */
export const DRUG_CLASSES = {
    penicillin: { label: "Penicillins", aliases: ["penicillin", "penicillins", "beta lactam penicillin"] },
    cephalosporin: { label: "Cephalosporins", aliases: ["cephalosporin", "cephalosporins"] },
    macrolide: { label: "Macrolides", aliases: ["macrolide", "macrolides"] },
    fluoroquinolone: { label: "Fluoroquinolones", aliases: ["fluoroquinolone", "fluoroquinolones", "quinolone", "quinolones"] },
    tetracycline_class: { label: "Tetracyclines", aliases: ["tetracyclines"] },
    sulfonamide: { label: "Sulfonamides", aliases: ["sulfonamide", "sulfonamides", "sulfa", "sulpha", "sulfa drugs"] },
    nsaid: { label: "NSAIDs", aliases: ["nsaid", "nsaids", "non steroidal anti inflammatory", "non steroidal anti inflammatory drugs"] },
    ace_inhibitor: { label: "ACE inhibitors", aliases: ["ace inhibitor", "ace inhibitors"] },
    opioid: { label: "Opioids", aliases: ["opioid", "opioids", "opiate", "opiates"] },
    statin: { label: "Statins", aliases: ["statin", "statins"] },
    ccb: { label: "Calcium channel blockers", aliases: ["calcium channel blocker", "calcium channel blockers"] }
};

/** Ingredients: id -> { classes, aliases (generic + common brands) } */
export const INGREDIENTS = {
    penicillin_g: { classes: ["penicillin"], aliases: ["benzylpenicillin", "penicillin g", "penicillin v", "phenoxymethylpenicillin"] },
    amoxicillin: { classes: ["penicillin"], aliases: ["amoxicillin", "amoxycillin", "amoxil"] },
    ampicillin: { classes: ["penicillin"], aliases: ["ampicillin"] },
    flucloxacillin: { classes: ["penicillin"], aliases: ["flucloxacillin", "dicloxacillin", "cloxacillin"] },
    piperacillin: { classes: ["penicillin"], aliases: ["piperacillin", "tazocin"] },
    clavulanate: { classes: [], aliases: ["clavulanate", "clavulanic acid", "clavulanic"] },
    co_amoxiclav: { classes: ["penicillin"], aliases: ["augmentin", "co amoxiclav"], components: ["amoxicillin", "clavulanate"] },
    cefalexin: { classes: ["cephalosporin"], aliases: ["cefalexin", "cephalexin", "keflex"] },
    ceftriaxone: { classes: ["cephalosporin"], aliases: ["ceftriaxone", "rocephin"] },
    cefuroxime: { classes: ["cephalosporin"], aliases: ["cefuroxime"] },
    cefixime: { classes: ["cephalosporin"], aliases: ["cefixime"] },
    azithromycin: { classes: ["macrolide"], aliases: ["azithromycin", "zithromax"] },
    clarithromycin: { classes: ["macrolide"], aliases: ["clarithromycin"] },
    erythromycin: { classes: ["macrolide"], aliases: ["erythromycin"] },
    ciprofloxacin: { classes: ["fluoroquinolone"], aliases: ["ciprofloxacin", "cipro"] },
    levofloxacin: { classes: ["fluoroquinolone"], aliases: ["levofloxacin"] },
    doxycycline: { classes: ["tetracycline_class"], aliases: ["doxycycline"] },
    tetracycline: { classes: ["tetracycline_class"], aliases: ["tetracycline"] },
    sulfamethoxazole: { classes: ["sulfonamide"], aliases: ["sulfamethoxazole"] },
    trimethoprim: { classes: [], aliases: ["trimethoprim"] },
    co_trimoxazole: { classes: ["sulfonamide"], aliases: ["co trimoxazole", "cotrimoxazole", "bactrim", "septrin"], components: ["sulfamethoxazole", "trimethoprim"] },
    ibuprofen: { classes: ["nsaid"], aliases: ["ibuprofen", "advil", "motrin", "nurofen", "brufen"] },
    naproxen: { classes: ["nsaid"], aliases: ["naproxen", "aleve"] },
    diclofenac: { classes: ["nsaid"], aliases: ["diclofenac", "voltaren"] },
    aspirin: { classes: ["nsaid"], aliases: ["aspirin", "acetylsalicylic acid", "asa"] },
    celecoxib: { classes: ["nsaid"], aliases: ["celecoxib", "celebrex"] },
    paracetamol: { classes: [], aliases: ["paracetamol", "acetaminophen", "tylenol", "panadol"] },
    lisinopril: { classes: ["ace_inhibitor"], aliases: ["lisinopril"] },
    enalapril: { classes: ["ace_inhibitor"], aliases: ["enalapril"] },
    ramipril: { classes: ["ace_inhibitor"], aliases: ["ramipril"] },
    captopril: { classes: ["ace_inhibitor"], aliases: ["captopril"] },
    amlodipine: { classes: ["ccb"], aliases: ["amlodipine", "norvasc"] },
    codeine: { classes: ["opioid"], aliases: ["codeine"] },
    tramadol: { classes: ["opioid"], aliases: ["tramadol"] },
    morphine: { classes: ["opioid"], aliases: ["morphine"] },
    atorvastatin: { classes: ["statin"], aliases: ["atorvastatin", "lipitor"] },
    simvastatin: { classes: ["statin"], aliases: ["simvastatin"] }
};

/** Words that carry no identity (dose forms, units, connectors). */
const STOPWORDS = new Set([
    "mg", "mcg", "g", "ml", "tablet", "tablets", "tab", "capsule", "capsules", "oral", "iv", "im",
    "syrup", "suspension", "injection", "cream", "gel", "xr", "sr", "er", "and", "with", "plus",
    "allergy", "allergic", "to", "intolerance", "hypersensitivity", "history", "of", "drug", "drugs"
]);

const MAX_NGRAM = 4;

// ------------------------------------------------------------------
// Normalisation and alias index
// ------------------------------------------------------------------

/** Lower-case, strip diacritics, map punctuation/hyphens/slashes/+ to spaces. O(L). */
export const normalizeText = (text) =>
    String(text ?? "")
        .normalize("NFKD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, " ");

export const tokenize = (text) => {
    const n = normalizeText(text);
    return n ? n.split(" ") : [];
};

/**
 * Hash index from normalised alias phrase -> concept, built once at module
 * load. O(V) time and space for a vocabulary of V aliases.
 */
const buildAliasIndex = () => {
    const index = new Map();
    for (const [id, c] of Object.entries(DRUG_CLASSES)) {
        for (const a of c.aliases) index.set(normalizeText(a), { kind: "class", id });
    }
    for (const [id, ing] of Object.entries(INGREDIENTS)) {
        for (const a of ing.aliases) index.set(normalizeText(a), { kind: "ingredient", id });
    }
    return index;
};
const ALIAS_INDEX = buildAliasIndex();

/**
 * Resolve free text to concepts with greedy longest-match over n-grams
 * (n <= 4). Each token position does at most MAX_NGRAM hash lookups, so
 * resolution is O(L) for a text of L tokens.
 * Returns { ingredients:Set, classes:Set, unresolved:string[] }.
 * Combination products expand to their components.
 */
export const resolveConcepts = (text) => {
    const tokens = tokenize(text);
    const ingredients = new Set();
    const classes = new Set();
    const unresolved = [];

    let i = 0;
    while (i < tokens.length) {
        let matched = false;
        for (let n = Math.min(MAX_NGRAM, tokens.length - i); n >= 1; n--) {
            const concept = ALIAS_INDEX.get(tokens.slice(i, i + n).join(" "));
            if (!concept) continue;
            if (concept.kind === "class") {
                classes.add(concept.id);
            } else {
                const ing = INGREDIENTS[concept.id];
                const ids = ing.components ? [concept.id, ...ing.components] : [concept.id];
                for (const id of ids) {
                    ingredients.add(id);
                    for (const cls of INGREDIENTS[id].classes) classes.add(cls);
                }
            }
            i += n;
            matched = true;
            break;
        }
        if (!matched) {
            const t = tokens[i];
            if (!STOPWORDS.has(t) && !/^\d+$/.test(t)) unresolved.push(t);
            i++;
        }
    }
    return { ingredients, classes, unresolved };
};

/** Does `phrase` (token array) occur as a contiguous whole-token run in `tokens`? O(L*P). */
const containsPhrase = (tokens, phrase) => {
    if (!phrase.length || phrase.length > tokens.length) return false;
    outer: for (let i = 0; i + phrase.length <= tokens.length; i++) {
        for (let j = 0; j < phrase.length; j++) if (tokens[i + j] !== phrase[j]) continue outer;
        return true;
    }
    return false;
};

// ------------------------------------------------------------------
// Patient safety profile
// ------------------------------------------------------------------

/**
 * Build the patient's safety profile from M allergy strings and C recorded
 * condition strings. O((M + C) * L) time.
 *   excludedIngredients / excludedClasses : hard exclusions
 *   cautionClasses : classes of drugs the patient is allergic to
 *                    (possible cross-reactivity; soft flag)
 *   unresolvedAllergenPhrases : allergens not in the vocabulary, matched
 *                    later as whole-token phrases (never substrings)
 */
export const buildSafetyProfile = (allergens = [], conditions = []) => {
    const excludedIngredients = new Set();
    const excludedClasses = new Set();
    const cautionClasses = new Set();
    const unresolvedAllergenPhrases = [];

    for (const raw of allergens) {
        const { ingredients, classes, unresolved } = resolveConcepts(raw);
        const namedClassesDirectly = new Set(classes);
        for (const id of ingredients) {
            excludedIngredients.add(id);
            for (const cls of INGREDIENTS[id].classes) {
                cautionClasses.add(cls);
                namedClassesDirectly.delete(cls); // class came from the drug, not named itself
            }
        }
        for (const cls of namedClassesDirectly) excludedClasses.add(cls);
        if (!ingredients.size && !classes.size && unresolved.length) {
            unresolvedAllergenPhrases.push(unresolved);
        }
    }

    const conditionPhrases = conditions
        .map(c => tokenize(c).filter(t => !STOPWORDS.has(t)))
        .filter(p => p.length);

    return { excludedIngredients, excludedClasses, cautionClasses, unresolvedAllergenPhrases, conditionPhrases };
};

// ------------------------------------------------------------------
// Candidate validation
// ------------------------------------------------------------------

const clampScore = (value, fallback) => {
    const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
    if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
    return Math.min(Math.max(n, 0), 100);
};

/**
 * Validate untrusted candidate objects. Drops entries without a usable
 * medication name, coerces scores into [0, 100] (missing -> documented
 * default; an explicit 0 stays 0), normalises contraindications to strings,
 * and removes duplicates by ingredient signature (keeping the first
 * occurrence). O(N * L).
 */
export const validateCandidates = (raw) => {
    const list = Array.isArray(raw) ? raw : [];
    const seen = new Set();
    const valid = [];
    const rejected = [];

    for (const item of list) {
        const name = typeof item?.medication === "string" ? item.medication.trim() : "";
        if (!name || !normalizeText(name)) {
            rejected.push({ item, reason: "missing or empty medication name" });
            continue;
        }
        const concepts = resolveConcepts(name);
        // Signature from leaf ingredients only, so "Augmentin" and
        // "Amoxicillin + Clavulanic acid" are recognised as the same product.
        const leaves = [...concepts.ingredients].filter(id => !INGREDIENTS[id].components);
        const signature = leaves.length ? leaves.sort().join("+") : normalizeText(name);
        if (seen.has(signature)) {
            rejected.push({ item, reason: `duplicate of an earlier candidate (${signature})` });
            continue;
        }
        seen.add(signature);

        valid.push({
            medication: name,
            dosage: typeof item.dosage === "string" ? item.dosage : "",
            reasoning: typeof item.reasoning === "string" ? item.reasoning : "",
            contraindications: Array.isArray(item.contraindications)
                ? item.contraindications.filter(c => typeof c === "string" && c.trim())
                : [],
            safetyScore: clampScore(item.safetyScore, 75),
            suitabilityScore: clampScore(item.suitabilityScore, 75),
            availabilityScore: clampScore(item.availabilityScore, 80),
            concepts
        });
    }
    return { valid, rejected };
};

// ------------------------------------------------------------------
// Safety gate + ranking
// ------------------------------------------------------------------

export const WEIGHTS = Object.freeze({ safety: 0.40, suitability: 0.35, availability: 0.25 });
export const CAUTION_SAFETY_PENALTY = 20;

const firstIntersection = (setA, setB) => {
    for (const x of setA) if (setB.has(x)) return x; // expected O(|setA|) with hash sets
    return null;
};

/** Returns an exclusion reason string, or null if the candidate passes. */
const hardExclusionReason = (cand, profile) => {
    const { ingredients, classes } = cand.concepts;

    const ing = firstIntersection(ingredients, profile.excludedIngredients);
    if (ing) return `patient allergic to ingredient '${ing}'`;

    const cls = firstIntersection(classes, profile.excludedClasses);
    if (cls) return `patient allergic to drug class '${DRUG_CLASSES[cls].label}'`;

    const nameTokens = tokenize(cand.medication);
    for (const phrase of profile.unresolvedAllergenPhrases) {
        if (containsPhrase(nameTokens, phrase)) return `name matches recorded allergen '${phrase.join(" ")}'`;
    }

    for (const ci of cand.contraindications) {
        const ciConcepts = resolveConcepts(ci);
        if (firstIntersection(ciConcepts.ingredients, profile.excludedIngredients) ||
            firstIntersection(ciConcepts.classes, profile.excludedClasses) ||
            firstIntersection(ciConcepts.classes, profile.cautionClasses)) {
            return `listed contraindication '${ci}' matches a recorded allergy`;
        }
        const ciTokens = tokenize(ci).filter(t => !STOPWORDS.has(t));
        for (const cond of profile.conditionPhrases) {
            if (containsPhrase(cond, ciTokens) || containsPhrase(ciTokens, cond)) {
                return `listed contraindication '${ci}' matches recorded condition '${cond.join(" ")}'`;
            }
        }
    }
    return null;
};

export const compositeScore = ({ safetyScore, suitabilityScore, availabilityScore }) =>
    parseFloat((WEIGHTS.safety * safetyScore + WEIGHTS.suitability * suitabilityScore + WEIGHTS.availability * availabilityScore).toFixed(2));

/** Total order: composite desc, then safety desc, then name asc. */
export const compareRecommendations = (a, b) =>
    (b.compositeScore - a.compositeScore) ||
    (b.safetyScore - a.safetyScore) ||
    a.medication.localeCompare(b.medication);

/**
 * Full pipeline. N candidates, M allergies, C conditions, L tokens per text,
 * U unresolved allergen phrases, Q contraindications per candidate,
 * K surviving candidates (K <= N):
 *   profile      O((M + C) * L)
 *   validation   O(N * L)
 *   safety gate  O(N * (L + U*L + Q*(L + C*L)))  -- hash-set intersections
 *                are expected O(1) per element
 *   ranking      O(K log K)
 * In the common case U and C are small, so the gate is near-linear in N,
 * versus the previous Theta(N*M) substring scan.
 */
export const filterAndRankMedications = (rawCandidates, { allergens = [], conditions = [] } = {}) => {
    const profile = buildSafetyProfile(allergens, conditions);
    const { valid, rejected } = validateCandidates(rawCandidates);

    const ranked = [];
    const excluded = [];

    for (const cand of valid) {
        const reason = hardExclusionReason(cand, profile);
        if (reason) {
            excluded.push({ medication: cand.medication, reason });
            continue;
        }

        const cautionClass = firstIntersection(cand.concepts.classes, profile.cautionClasses);
        const safetyScore = cautionClass
            ? Math.max(0, cand.safetyScore - CAUTION_SAFETY_PENALTY)
            : cand.safetyScore;

        const { concepts, ...rest } = cand;
        const rec = { ...rest, safetyScore };
        rec.compositeScore = compositeScore(rec);
        if (cautionClass) {
            rec.caution = `same class (${DRUG_CLASSES[cautionClass].label}) as a drug the patient is allergic to; possible cross-reactivity`;
        }
        ranked.push(rec);
    }

    ranked.sort(compareRecommendations);
    return { ranked, excluded, rejected };
};
