import { describe, expect, test } from "bun:test";
import {
	CONFIDENCE_KINDS,
	DECISION_PROVIDERS,
	NO_DECISION_REASONS,
	decisionProvider,
	isAllowedDecisionEndpoint,
	validateNoulAnswer,
	validateProbabilityMap,
	validateScoreAnswer,
} from "../lib/decision-contract";

test("invalid_case_id is a deterministic no-decision reason, never a scoring signal", () => {
	expect(NO_DECISION_REASONS).toContain("invalid_case_id");
});

describe("provider table", () => {
	test("records exact ids without appending context windows", () => {
		const jev = decisionProvider("openrouter/typesafe/jev-1.14");
		expect(jev.model).toBe("typesafe/jev-1.14");
		expect(jev.endpoint).toBe("https://openrouter.ai/api/alpha/decisions");
		expect(jev.contextTokens).toBe(262144);
		for (const entry of DECISION_PROVIDERS) {
			if (entry.contextTokens !== undefined) expect(entry.id.endsWith(String(entry.contextTokens))).toBe(false);
			expect(entry.authEnv.length).toBeGreaterThan(0);
		}
	});

	test("only the OpenRouter route remains; retired providers are gone, not aliases", () => {
		expect(decisionProvider("openrouter/typesafe/jev-1.14").status).toBe("baseline");
		expect(DECISION_PROVIDERS.every(entry => entry.provider === "openrouter")).toBe(true);
		expect(decisionProvider("openrouter/google/gemini-decision-1")).toMatchObject({
			model: "google/gemini-decision-1", provider: "openrouter", status: "baseline", contextTokens: 262144,
			endpoint: "https://openrouter.ai/api/alpha/decisions", authEnv: ["JEV_ADVISOR_API_KEY", "OPENROUTER_API_KEY"],
		});
		expect(DECISION_PROVIDERS.some(entry => entry.id.startsWith("opengateway/"))).toBe(false);
		expect(decisionProvider("typesafe/jev-1.14")).toBeUndefined();
	});
});

describe("endpoint policy", () => {
	test("allows recorded HTTPS origins and loopback only", () => {
		expect(isAllowedDecisionEndpoint("https://openrouter.ai/api/alpha/decisions")).toBe(true);
		expect(isAllowedDecisionEndpoint("https://api.typesafe.ai/v1/systemone")).toBe(true);
		expect(isAllowedDecisionEndpoint("https://unrecorded.invalid/v1/decisions")).toBe(false);
		expect(isAllowedDecisionEndpoint("http://127.0.0.1:8080/v1")).toBe(true);
		expect(isAllowedDecisionEndpoint("https://example.com/v1")).toBe(false);
		expect(isAllowedDecisionEndpoint("http://openrouter.ai/api")).toBe(false);
		expect(isAllowedDecisionEndpoint("https://user:pass@openrouter.ai/api")).toBe(false);
		expect(isAllowedDecisionEndpoint("not a url")).toBe(false);
	});

	test("a consumer may narrow the origin set", () => {
		const advisor = { origins: ["https://openrouter.ai", "https://api.typesafe.ai"] };
		expect(isAllowedDecisionEndpoint("https://api.typesafe.ai/v1", advisor)).toBe(true);
		expect(isAllowedDecisionEndpoint("https://openrouter.ai/api/alpha/decisions", advisor)).toBe(true);
		expect(isAllowedDecisionEndpoint("http://localhost:1234/v1", advisor)).toBe(true);
	});
});

describe("probability validation", () => {
	const labels = ["a", "b", "c"] as const;
	test("accepts a normalised complete distribution", () => {
		expect(validateProbabilityMap(labels, { a: 0.5, b: 0.3, c: 0.2 }, { complete: true })).toEqual({
			ok: true,
			probabilities: { a: 0.5, b: 0.3, c: 0.2 },
		});
	});
	test("rejects missing, unknown, out-of-range and unnormalised maps", () => {
		expect(validateProbabilityMap(labels, { a: 0.5, b: 0.5 }, { complete: true })).toEqual({ ok: false, reason: "missing_label" });
		expect(validateProbabilityMap(labels, { a: 0.5, b: 0.5, d: 0 })).toEqual({ ok: false, reason: "unknown_label" });
		expect(validateProbabilityMap(labels, { a: 1.2 })).toEqual({ ok: false, reason: "out_of_range" });
		expect(validateProbabilityMap(labels, { a: 0.9, b: 0.9 })).toEqual({ ok: false, reason: "sum" });
		expect(validateProbabilityMap(labels, [])).toEqual({ ok: false, reason: "not_object" });
	});
});

describe("vocabulary", () => {
	test("keeps the two confidence kinds apart and lists every no-decision reason", () => {
		expect([...CONFIDENCE_KINDS]).toEqual(["provider_choice", "self_reported"]);
		for (const reason of ["missing_context", "insufficient_evidence", "timeout", "redirect", "missing_key"]) {
			expect([...NO_DECISION_REASONS]).toContain(reason);
		}
	});
});

describe("typed ordinal and binary answers", () => {
	test("noul preserves p(true) independently of optional confidence", () => {
		expect(validateNoulAnswer({ type: "noul", noul: 0, confidence: 1 })).toEqual({ ok: true, noul: 0, confidence: 1 });
		expect(validateNoulAnswer({ type: "noul", noul: 1 })).toEqual({ ok: true, noul: 1 });
		for (const invalid of [null, [], { type: "choice", noul: 0 }, { type: "noul", noul: false },
			{ type: "noul", noul: NaN }, { type: "noul", noul: 1.1 }, { type: "noul", noul: 0.6, confidence: -1 }]) {
			expect(validateNoulAnswer(invalid).ok).toBe(false);
		}
	});

	test("score supports fractional values and validates the entire optional distribution", () => {
		const probabilities = { "0": 0.1, "1": 0.2, "2": 0.7 };
		expect(validateScoreAnswer(3, { type: "score", score: 1.6, probabilities, confidence: 0.8 })).toEqual({
			ok: true, score: 1.6, probabilities, confidence: 0.8,
		});
		expect(validateScoreAnswer(255, { type: "score", score: 254 })).toEqual({ ok: true, score: 254 });
		for (const count of [1, 256, 2.1, NaN]) expect(validateScoreAnswer(count, { type: "score", score: 0 }).ok).toBe(false);
		for (const fields of [{ score: -1 }, { score: 2.01 }, { score: NaN }, { confidence: Infinity }, { type: "noul" },
			{ probabilities: [] }, { probabilities: { "0": 1 } }, { probabilities: { "0": 0, "1": 0.5, x: 0.5 } }]) {
			expect(validateScoreAnswer(3, { type: "score", score: 1, ...fields }).ok).toBe(false);
		}
	});
});
