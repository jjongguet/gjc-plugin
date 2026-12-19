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
			endpoint: "https://openrouter.ai/api/alpha/decisions", compatibleEndpoints: ["https://openrouter.ai/api/v1/decisions"],
			authEnv: ["JEV_ADVISOR_API_KEY", "OPENROUTER_API_KEY"],
		});
		const gemini2 = decisionProvider("openrouter/google/gemini-decision-2");
		expect(gemini2).toMatchObject({
			id: "openrouter/google/gemini-decision-2",
			model: "google/gemini-decision-2",
			provider: "openrouter",
			status: "baseline",
			contextTokens: 262144,
			endpoint: "https://openrouter.ai/api/v1/decisions",
			compatibleEndpoints: ["https://openrouter.ai/api/alpha/decisions"],
			authEnv: ["JEV_ADVISOR_API_KEY", "OPENROUTER_API_KEY"],
		});
		expect(gemini2?.note).toContain("$0.10/1M");
		expect(gemini2?.note).toContain("$0 output");
		expect(DECISION_PROVIDERS.some(entry => entry.id.startsWith("opengateway/"))).toBe(false);
		expect(decisionProvider("typesafe/jev-1.14")).toBeUndefined();
		expect(decisionProvider("google/gemini-decision-2")).toBeUndefined();
		for (const entry of DECISION_PROVIDERS) {
			expect(isAllowedDecisionEndpoint(entry.endpoint)).toBe(true);
			for (const compat of entry.compatibleEndpoints ?? []) {
				expect(isAllowedDecisionEndpoint(compat)).toBe(true);
			}
		}
	});
});

describe("endpoint policy", () => {
	test("allows recorded HTTPS origins and loopback only", () => {
		expect(isAllowedDecisionEndpoint("https://openrouter.ai/api/v1/decisions")).toBe(true);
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
		expect(isAllowedDecisionEndpoint("https://openrouter.ai/api/v1/decisions", advisor)).toBe(true);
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

	test("score supports fractional values and normalizes both object and array distributions", () => {
		const probabilities = { "0": 0.1, "1": 0.2, "2": 0.7 };
		expect(validateScoreAnswer(3, { type: "score", score: 1.6, probabilities, confidence: 0.8 })).toEqual({
			ok: true, score: 1.6, probabilities, confidence: 0.8,
		});
		const reordered = validateScoreAnswer(3, { type: "score", score: 1.6, probabilities: { "2": 0.7, "0": 0.1, "1": 0.2 } });
		expect(reordered).toEqual({ ok: true, score: 1.6, probabilities });
		if (reordered.ok) expect(Object.keys(reordered.probabilities ?? {})).toEqual(["0", "1", "2"]);

		const fromArray = validateScoreAnswer(3, { type: "score", score: 1.6, probabilities: [0.1, 0.2, 0.7], confidence: 0.8 });
		expect(fromArray).toEqual({ ok: true, score: 1.6, probabilities, confidence: 0.8 });
		if (fromArray.ok) expect(Object.keys(fromArray.probabilities ?? {})).toEqual(["0", "1", "2"]);

		const negZeroArray = validateScoreAnswer(3, { type: "score", score: 2, probabilities: [-0, 0.3, 0.7] });
		expect(negZeroArray).toEqual({ ok: true, score: 2, probabilities: { "0": 0, "1": 0.3, "2": 0.7 } });
		if (negZeroArray.ok) expect(Object.is(negZeroArray.probabilities?.["0"], 0)).toBe(true);

		expect(validateScoreAnswer(4, { type: "score", score: 2, probabilities: [0.25, 0.25, 0.25, 0.25] })).toEqual({
			ok: true, score: 2, probabilities: { "0": 0.25, "1": 0.25, "2": 0.25, "3": 0.25 },
		});

		expect(validateScoreAnswer(255, { type: "score", score: 254 })).toEqual({ ok: true, score: 254 });
		for (const count of [1, 256, 2.1, NaN]) expect(validateScoreAnswer(count, { type: "score", score: 0 }).ok).toBe(false);

		// eslint-disable-next-line no-sparse-arrays
		const sparse = [0.5, , 0.5];
		const withExtraProp = Object.assign([0.1, 0.2, 0.7], { extra: 0 });
		for (const fields of [
			{ score: -1 }, { score: 2.01 }, { score: NaN }, { confidence: Infinity }, { type: "noul" },
			{ probabilities: null }, { probabilities: "0.5" }, { probabilities: 1 }, { probabilities: true },
			{ probabilities: [] }, { probabilities: [0.5, 0.5] }, { probabilities: [0.25, 0.25, 0.25, 0.25] },
			{ probabilities: sparse }, { probabilities: withExtraProp },
			{ probabilities: [0.5, -0.1, 0.6] }, { probabilities: [1.2, 0, 0] },
			{ probabilities: [NaN, 0.5, 0.5] }, { probabilities: [Infinity, 0, 0] }, { probabilities: [-Infinity, 0.5, 0.5] },
			{ probabilities: ["0.1", 0.2, 0.7] }, { probabilities: [0.5, null, 0.5] }, { probabilities: [0.5, undefined, 0.5] }, { probabilities: [0.5, true, 0.5] },
			{ probabilities: [0.2, 0.2, 0.2] }, { probabilities: [0.5, 0.5, 0.5] },
			{ probabilities: { "0": 1 } }, { probabilities: { "0": 0.5, "1": 0.5 } },
			{ probabilities: { "0": 0.2, "1": 0.3, "2": 0.5, "3": 0 } },
			{ probabilities: { "0": 0, "1": 0.5, x: 0.5 } }, { probabilities: { "00": 0.5, "1": 0.25, "2": 0.25 } },
			{ probabilities: { "0": -0.1, "1": 0.5, "2": 0.6 } }, { probabilities: { "0": NaN, "1": 0.5, "2": 0.5 } },
			{ probabilities: { "0": Infinity, "1": 0, "2": 0 } }, { probabilities: { "0": "0.1", "1": 0.2, "2": 0.7 } },
			{ probabilities: { "0": 0.2, "1": 0.2, "2": 0.2 } },
		]) {
			expect(validateScoreAnswer(3, { type: "score", score: 1, ...fields })).toEqual({ ok: false, reason: "invalid_answer" });
		}
	});
});
