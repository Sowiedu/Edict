// =============================================================================
// Levenshtein Distance — "Did you mean?" suggestions
// =============================================================================

/**
 * Compute the Levenshtein edit distance between two strings.
 * Uses the classic dynamic-programming O(m*n) algorithm.
 *
 * @param a - First string
 * @param b - Second string
 * @returns The minimum number of single-character edits (insert, delete, substitute)
 */
export function levenshteinDistance(a: string, b: string): number {
    const m = a.length;
    const n = b.length;

    // Optimisations for trivial cases
    if (m === 0) return n;
    if (n === 0) return m;
    if (a === b) return 0;

    // Use two rows instead of full matrix to save memory
    let prev = new Array<number>(n + 1);
    let curr = new Array<number>(n + 1);

    for (let j = 0; j <= n; j++) prev[j] = j;

    for (let i = 1; i <= m; i++) {
        curr[0] = i;
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr[j] = Math.min(
                prev[j]! + 1,       // deletion
                curr[j - 1]! + 1,   // insertion
                prev[j - 1]! + cost, // substitution
            );
        }
        [prev, curr] = [curr, prev];
    }

    return prev[n]!;
}

const DOMAIN_PREFIXES: ReadonlyArray<readonly [prefix: string, canonical: string]> = [
    ["string_", "string"],
    ["str_", "string"],
    ["array_", "array"],
    ["arr_", "array"],
    ["bytes_", "bytes"],
    ["math_", "math"],
    ["json_", "json"],
    ["regex_", "regex"],
    ["int_", "int"],
    ["float_", "float"],
    ["bool_", "bool"],
    ["option_", "option"],
    ["result_", "result"],
];

/**
 * Lowercase ASCII characters and strip underscores in a single O(L) pass.
 */
function normalizeIdent(s: string): string {
    let out = "";
    for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        if (ch === 95) continue; // '_'
        if (ch >= 65 && ch <= 90) {
            out += String.fromCharCode(ch + 32);
        } else {
            out += s[i]!;
        }
    }
    return out;
}

/**
 * Split an identifier into a canonical domain prefix (when present) and
 * its normalized stem (lowercased, underscores removed).
 */
function splitDomainStem(raw: string): { domain: string; stem: string } {
    const lower = raw.toLowerCase();
    for (let i = 0; i < DOMAIN_PREFIXES.length; i++) {
        const [prefix, canonical] = DOMAIN_PREFIXES[i]!;
        if (lower.startsWith(prefix) && lower.length > prefix.length) {
            return {
                domain: canonical,
                stem: normalizeIdent(lower.slice(prefix.length)),
            };
        }
    }
    return { domain: "", stem: normalizeIdent(lower) };
}

/**
 * Return true when one non-empty string is a prefix or suffix of the other,
 * the shorter string meets `minLen`, and it covers at least half the longer string.
 */
function isPrefixOrSuffixMatch(a: string, b: string, minLen: number): boolean {
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length <= b.length ? b : a;
    if (shorter.length < minLen) return false;
    if (shorter.length * 2 < longer.length) return false;
    return longer.startsWith(shorter) || longer.endsWith(shorter);
}

/**
 * Compute bounded Levenshtein distance between two normalized strings,
 * guarding short strings against noisy matches.
 */
function boundedNormDistance(a: string, b: string): number {
    const minLen = Math.min(a.length, b.length);
    if (minLen < 3) return Infinity;
    const limit = minLen === 3 ? 1 : 2;
    if (Math.abs(a.length - b.length) > limit) return Infinity;
    const dist = levenshteinDistance(a, b);
    return dist <= limit ? dist : Infinity;
}

/**
 * Score a candidate identifier in the secondary normalized pass.
 * Lower score is better; returns `Infinity` when there is no meaningful match.
 */
function scoreNormalizedCandidate(
    normName: string,
    nameDomain: string,
    nameStem: string,
    candidate: string,
): number {
    const normCand = normalizeIdent(candidate);
    if (normCand.length === 0) return Infinity;

    // Tier 0: Exact normalized match (case/snake/camel differences only, e.g. int_to_string -> intToString)
    if (normName === normCand) return 0;

    const { domain: candDomain, stem: candStem } = splitDomainStem(candidate);

    // Reject cross-domain collisions (e.g. str_len should not suggest array_length or json_len)
    const crossDomain = nameDomain !== "" && candDomain !== "" && nameDomain !== candDomain;
    if (crossDomain) return Infinity;

    const sameDomain = nameDomain !== "" && nameDomain === candDomain;

    // Tier 1-2: Exact normalized stem match (e.g. str_concat -> string_concat, string_toLowerCase -> toLowerCase)
    if (nameStem.length >= 2 && nameStem === candStem) {
        return sameDomain ? 1 : 2;
    }

    // Tier 3-4: Prefix/suffix stem match (e.g. str_len -> string_length, string_to_lower -> toLowerCase)
    const minPrefixLen = sameDomain ? 3 : 4;
    if (isPrefixOrSuffixMatch(nameStem, candStem, minPrefixLen)) {
        return sameDomain ? 3 : 4;
    }

    // Tier 4b: Full normalized suffix match (e.g. stringToLowerCase -> toLowerCase)
    if (isPrefixOrSuffixMatch(normName, normCand, 4)) {
        return 4.5;
    }

    // Tier 5+: Small Levenshtein edit distance on normalized full name or stem
    const fullDist = boundedNormDistance(normName, normCand);
    const stemDist = boundedNormDistance(nameStem, candStem);
    const bestDist = Math.min(fullDist, stemDist);
    if (bestDist <= 2) {
        return (sameDomain ? 5 : 6) + bestDist;
    }

    return Infinity;
}

/**
 * Find candidate names that are close to the given name.
 * Returns names within maxDistance (default 2), sorted ascending by distance,
 * followed by normalized prefix/case/snake-camel matches when fewer than
 * `maxCandidates` exact matches are found.
 *
 * @param name - The misspelled or unknown name to find suggestions for
 * @param known - Array of valid names to compare against
 * @param maxDistance - Maximum Levenshtein distance to consider (default: 2)
 * @param maxCandidates - Maximum number of suggestions to return (default: 5)
 * @returns Array of similar names sorted by relevance (max 5 by default)
 */
export function findCandidates(
    name: string,
    known: string[],
    maxDistance = 2,
    maxCandidates = 5,
): string[] {
    if (maxCandidates <= 0 || name.length === 0 || known.length === 0) {
        return [];
    }

    const scored: Array<{ name: string; dist: number }> = [];
    const seen = new Set<string>();

    // Pass 1: Exact Levenshtein distance for close typos
    for (const k of known) {
        if (seen.has(k)) continue;
        // Quick length-based pre-filter: if length difference > maxDistance, skip
        if (Math.abs(k.length - name.length) > maxDistance) continue;

        const dist = levenshteinDistance(name, k);
        if (dist <= maxDistance && dist > 0) {
            seen.add(k);
            scored.push({ name: k, dist });
        }
    }

    scored.sort((a, b) => a.dist - b.dist || a.name.localeCompare(b.name));
    if (scored.length >= maxCandidates) {
        return scored.slice(0, maxCandidates).map((s) => s.name);
    }

    const results = scored.map((s) => s.name);
    const normName = normalizeIdent(name);
    if (normName.length === 0) return results;

    // Pass 2: Normalized case/snake/camel and domain-prefix stem matching
    const { domain: nameDomain, stem: nameStem } = splitDomainStem(name);
    const secondary: Array<{ name: string; score: number }> = [];

    for (const k of known) {
        if (k === name || seen.has(k)) continue;
        const score = scoreNormalizedCandidate(normName, nameDomain, nameStem, k);
        if (score < Infinity) {
            seen.add(k);
            secondary.push({ name: k, score });
        }
    }

    secondary.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
    const remaining = maxCandidates - results.length;
    for (let i = 0; i < secondary.length && i < remaining; i++) {
        results.push(secondary[i]!.name);
    }

    return results;
}
