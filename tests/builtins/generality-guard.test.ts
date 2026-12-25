// =============================================================================
// Language Generality Guard Tests
// =============================================================================
// Enforces that Edict remains a general-purpose agent language:
//   1. No app-specific proving-ground names leak into src/, schema/, scripts/, examples/.
//   2. Every builtin in ALL_BUILTINS is registered in docs/language-surface.json
//      with a standard-library precedent (no silent language-surface creep).
//   3. Every AST node kind in schema/edict.schema.json is registered in
//      docs/language-surface.json with a language precedent.
//   4. Proves the guard itself catches leaks, unregistered builtins, and
//      unregistered AST kinds.

import { describe, it, expect } from "vitest";
import {
    checkLanguageGenerality,
    loadLanguageSurfaceManifest,
    scanForbiddenAppTerms,
} from "../../scripts/check-language-generality.js";

describe("language generality guard", () => {
    it("passes with zero violations on the live repository", () => {
        const violations = checkLanguageGenerality(process.cwd());
        expect(violations).toEqual([]);
    });

    it("rejects app-specific proving-ground term leaks", () => {
        const manifest = loadLanguageSurfaceManifest(process.cwd());
        const violations = scanForbiddenAppTerms(process.cwd(), manifest.forbiddenAppTerms, [
            { relPath: "src/builtins/domains/example.ts", content: "// helper for TacOps Mission Control sitrep" },
        ]);
        expect(violations.length).toBeGreaterThanOrEqual(3);
        expect(violations.every(v => v.kind === "app_term_leak")).toBe(true);
    });

    it("rejects unregistered new builtins and stale manifest entries", () => {
        const manifest = loadLanguageSurfaceManifest(process.cwd());
        const builtinNames = [...Object.keys(manifest.builtins), "custom_niche_helper"];
        const violations = checkLanguageGenerality(process.cwd(), {
            manifest,
            builtinNames,
            skipFileScan: true,
        });
        expect(violations).toHaveLength(1);
        expect(violations[0]!.kind).toBe("unregistered_builtin");
        expect(violations[0]!.target).toBe("custom_niche_helper");
    });

    it("rejects unregistered new AST node kinds and empty precedents", () => {
        const manifest = loadLanguageSurfaceManifest(process.cwd());
        const astKinds = [...Object.keys(manifest.astKinds), "custom_dashboard_widget"];
        const badManifest = {
            ...manifest,
            builtins: { ...manifest.builtins, abs: "x" },
        };
        const violations = checkLanguageGenerality(process.cwd(), {
            manifest: badManifest,
            astKinds,
            skipFileScan: true,
        });
        expect(violations.map(v => v.kind).sort()).toEqual([
            "missing_builtin_precedent",
            "unregistered_ast_kind",
        ]);
    });
});
