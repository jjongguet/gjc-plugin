import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decisionProvider } from "../../shared/lib/decision-contract";
import {
	ALIGNMENT_REQUEST_BYTES,
	ALIGNMENT_TIMEOUT_MS,
	ALIGNMENT_VERIFIABILITY,
	evaluateBackplanAlignment,
	precheckBackplanAlignment,
	type AlignmentResult,
} from "../lib/semantic-alignment";

const root = mkdtempSync(path.join(os.tmpdir(), "backplan-alignment-"));
const cliPath = fileURLToPath(new URL("../scripts/evaluate-alignment.ts", import.meta.url));
const provider = decisionProvider("openrouter/google/gemini-decision-1");
afterAll(() => rmSync(root, { recursive: true, force: true }));

type PlanInput = {
	goal: string;
	endState?: string;
	successCriteria?: string[];
	issueCriteria?: string[];
};

function makePlan(input: PlanInput) {
	const successCriteria = input.successCriteria ?? ["`bun test tests/widget.test.ts` passes"];
	const issueCriteria = input.issueCriteria ?? successCriteria;
	return {
		goal: input.goal,
		end_state: input.endState ?? "The requested change is observable and recorded",
		success_criteria: successCriteria,
		project: { name: "Widget pipeline", mode: "reuse", reason: "Existing active project for the widget pipeline" },
		issues: [
			{
				title: "Implement the requested widget change",
				objective: "The requested change is observable",
				context: "repo:widgets, src/widget.ts; reproduced with the local fixture",
				scope_in: ["Implement the requested change"],
				scope_out: ["Unrelated screens"],
				completion_criteria: issueCriteria,
				delivery: "Local commit on the topic branch",
			},
		],
		policy_decisions: [],
		automation_candidates: [],
	};
}

// The two acceptance fixtures: a restored-file hash goal and a button-colour
// goal. The local precheck judges neither meaning; the advisory answers do.
const hashPlan = makePlan({
	goal: "복원된 파일의 sha256 해시가 기록된 값과 일치한다",
	endState: "`bun test tests/restore.test.ts` passes and the restored file's sha256 equals the recorded digest",
	successCriteria: ["`bun test tests/restore.test.ts` passes", "sha256 of the restored file equals the recorded digest"],
	issueCriteria: ["`bun test tests/restore.test.ts` passes", "sha256 of the restored file equals the recorded digest"],
});

const buttonPlan = makePlan({
	goal: "버튼 색을 더 자연스럽고 보기 좋게 바꾼다",
	endState: "버튼 색이 자연스럽고 보기 좋다",
	successCriteria: ["버튼 색이 자연스럽고 보기 좋다"],
	issueCriteria: ["버튼 색이 자연스럽고 보기 좋다"],
});

type FetchCall = { url: string; init: RequestInit };

function harness(body: unknown, status = 200) {
	const calls: FetchCall[] = [];
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(input), init: init ?? {} });
		return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	return { calls, fetchImpl };
}

const model = provider?.model ?? "google/gemini-decision-1";

function validResponse(overrides: { model?: unknown; goalGap?: unknown; missing?: unknown; verifiability?: unknown } = {}) {
	return {
		model: overrides.model ?? `${model}-20261111`,
		answers: {
			goal_gap: overrides.goalGap ?? { type: "noul", noul: 0.72, confidence: 0.9 },
			missing_criterion:
				overrides.missing ?? { type: "choice", choice: "criterion_0", confidence: 0.8, probabilities: { criterion_0: 0.8, none: 0.1, unclear: 0.1 } },
			verifiability:
				overrides.verifiability ?? { type: "score", score: 3, confidence: 0.85, probabilities: { "0": 0.02, "1": 0.03, "2": 0.1, "3": 0.85 } },
		},
	};
}

function scored(result: AlignmentResult) {
	if (result.status !== "scored") throw new Error(`expected scored, got ${result.status}:${result.reason}`);
	return result;
}

describe("deterministic precheck", () => {
	test("hash and button-colour plans both pass the contract; only counts are local", () => {
		const hash = precheckBackplanAlignment(hashPlan);
		expect(hash).toEqual({ ok: true, errors: [], warnings: [], successCriteria: 2, issues: 1 });
		const button = precheckBackplanAlignment(buttonPlan);
		expect(button).toEqual({ ok: true, errors: [], warnings: [], successCriteria: 1, issues: 1 });
	});

	test("an invalid plan is rejected without throwing and before any network call", async () => {
		const precheck = precheckBackplanAlignment({});
		expect(precheck.ok).toBe(false);
		expect(precheck.errors.length).toBeGreaterThan(0);
		const { calls, fetchImpl } = harness(validResponse());
		const result = await evaluateBackplanAlignment({}, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" } });
		expect(result).toMatchObject({ ok: false, status: "invalid_plan", reason: "invalid_plan", answers: null });
		expect(calls.length).toBe(0);
	});

	test("the precheck result carries no plan text", () => {
		const serialized = JSON.stringify(precheckBackplanAlignment(buttonPlan));
		expect(serialized).not.toContain(buttonPlan.goal);
		expect(serialized).not.toContain(buttonPlan.success_criteria[0]);
	});
});

describe("goal fixtures", () => {
	test("restored-file hash goal maps to no gap and a strong verifiability answer", async () => {
		const response = {
			model,
			answers: {
				goal_gap: { type: "noul", noul: 0.1, confidence: 0.9 },
				missing_criterion: {
					type: "choice",
					choice: "none",
					confidence: 0.9,
					probabilities: { criterion_0: 0.02, criterion_1: 0.03, none: 0.9, unclear: 0.05 },
				},
				verifiability: { type: "score", score: 3, confidence: 0.9, probabilities: { "0": 0.01, "1": 0.02, "2": 0.07, "3": 0.9 } },
			},
		};
		const { calls, fetchImpl } = harness(response);
		const result = scored(await evaluateBackplanAlignment(hashPlan, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" } }));
		expect(calls.length).toBe(1);
		const body = JSON.parse(String(calls[0].init.body));
		expect(typeof body.state).toBe("string");
		const state = JSON.parse(body.state);
		expect(state.goal).toBe(hashPlan.goal);
		expect(state.issues[0]).toMatchObject({
			objective: hashPlan.issues[0].objective,
			scope_in: hashPlan.issues[0].scope_in,
			scope_out: hashPlan.issues[0].scope_out,
		});
		expect(Object.keys(body.questions.missing_criterion.criteria).sort()).toEqual(["criterion_0", "criterion_1", "none", "unclear"]);
		expect(result.ok).toBe(true);
		expect(result.answers.goal_gap).toMatchObject({ probability: 0.1, confidence: 0.9, margin: 0.8, gap: false, adopted: true });
		expect(result.answers.missing_criterion).toMatchObject({ choice: "none", kind: "none", criterionIndex: null, adopted: true });
		expect(result.answers.verifiability).toMatchObject({ score: 3, label: "strong", adopted: true });
	});

	test("button-colour goal maps to a gap and a weak verifiability answer", async () => {
		const response = validResponse({
			goalGap: { type: "noul", noul: 0.8, confidence: 0.85 },
			missing: { type: "choice", choice: "criterion_0", confidence: 0.8, probabilities: { criterion_0: 0.8, none: 0.1, unclear: 0.1 } },
			verifiability: { type: "score", score: 1, confidence: 0.85, probabilities: { "0": 0.05, "1": 0.85, "2": 0.08, "3": 0.02 } },
		});
		const { calls, fetchImpl } = harness(response);
		const result = scored(await evaluateBackplanAlignment(buttonPlan, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" } }));
		const body = JSON.parse(String(calls[0].init.body));
		const state = JSON.parse(body.state);
		expect(state.goal).toBe(buttonPlan.goal);
		expect(result.answers.goal_gap).toMatchObject({ probability: 0.8, confidence: 0.85, margin: 0.6, gap: true, adopted: true });
		expect(result.answers.missing_criterion).toMatchObject({ choice: "criterion_0", kind: "criterion", criterionIndex: 0, adopted: true });
		expect(result.answers.verifiability).toMatchObject({ score: 1, label: "weak", adopted: true });
	});
});

describe("wire shape", () => {
	test("one POST to the registered Gemini provider with noul, choice and score questions", async () => {
		expect(provider).toBeDefined();
		const { calls, fetchImpl } = harness(validResponse());
		const result = scored(await evaluateBackplanAlignment(buttonPlan, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" } }));
		expect(calls.length).toBe(1);
		const [{ url, init }] = calls;
		expect(url).toBe(provider?.endpoint);
		expect(init.method).toBe("POST");
		expect(init.redirect).toBe("manual");
		const headers = new Headers(init.headers);
		expect(headers.get("authorization")).toBe("Bearer fixture-key");
		expect(headers.get("content-type")).toBe("application/json");
		const text = String(init.body);
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(ALIGNMENT_REQUEST_BYTES);
		const body = JSON.parse(text);
		expect(body.model).toBe(provider?.model);
		expect(typeof body.state).toBe("string");
		const state = JSON.parse(body.state);
		expect(state.success_criteria).toEqual([{ id: "criterion_0", text: buttonPlan.success_criteria[0] }]);
		expect(state.issues[0]).toMatchObject({
			objective: buttonPlan.issues[0].objective,
			scope_in: buttonPlan.issues[0].scope_in,
			scope_out: buttonPlan.issues[0].scope_out,
			completion_criteria: buttonPlan.issues[0].completion_criteria,
		});

		expect(body.questions.goal_gap.type).toBe("noul");
		expect(body.questions.goal_gap.criteria).toEqual({
			true: "The goal contains a requirement that the end state and success criteria do not cover.",
			false: "The end state and success criteria cover the stated goal.",
		});
		expect(body.questions.missing_criterion.type).toBe("choice");
		expect(Array.isArray(body.questions.missing_criterion.criteria)).toBe(false);
		expect(Object.keys(body.questions.missing_criterion.criteria).sort()).toEqual(["criterion_0", "none", "unclear"]);
		expect(body.questions.verifiability.type).toBe("score");
		expect(body.questions.verifiability.criteria).toEqual([...ALIGNMENT_VERIFIABILITY]);

		expect(result.ok).toBe(true);
		expect(JSON.stringify(result)).not.toContain(buttonPlan.goal);
		expect(JSON.stringify(result)).not.toContain(buttonPlan.success_criteria[0]);
	});

	test("criterion choices grow with the success-criteria count", async () => {
		const plan = makePlan({
			goal: "버튼 색을 더 자연스럽게 바꾼다",
			successCriteria: ["버튼 색이 자연스럽고 보기 좋다", "버튼 테두리가 자연스럽고 보기 좋다"],
			issueCriteria: ["버튼 색이 자연스럽고 보기 좋다", "버튼 테두리가 자연스럽고 보기 좋다"],
		});
		const response = validResponse({
			missing: { type: "choice", choice: "criterion_1", confidence: 0.8, probabilities: { criterion_0: 0.05, criterion_1: 0.8, none: 0.1, unclear: 0.05 } },
		});
		const { calls, fetchImpl } = harness(response);
		const result = scored(await evaluateBackplanAlignment(plan, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" } }));
		const body = JSON.parse(String(calls[0].init.body));
		expect(Object.keys(body.questions.missing_criterion.criteria).sort()).toEqual(["criterion_0", "criterion_1", "none", "unclear"]);
		expect(result.answers.missing_criterion.criterionIndex).toBe(1);
	});
});

describe("answer validation and adoption", () => {
	test("a complete scored envelope maps raw semantics and adoption separately", async () => {
		const { fetchImpl } = harness(validResponse());
		const result = scored(await evaluateBackplanAlignment(buttonPlan, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" } }));
		expect(result.model).toBe(`${model}-20261111`);
		expect(result.answers.goal_gap).toEqual({ probability: 0.72, confidence: 0.9, margin: 0.44, gap: true, adopted: true });
		expect(result.answers.missing_criterion).toMatchObject({ kind: "criterion", criterionIndex: 0, adopted: true });
		expect(result.answers.missing_criterion.margin).toBeCloseTo(0.7, 10);
		expect(result.answers.verifiability).toMatchObject({ score: 3, label: "strong", adopted: true });
		expect(result.answers.verifiability.margin).toBeCloseTo(0.75, 10);
		expect(result.adopted).toBe(true);
	});

	test("accepts OpenRouter wire-array score.probabilities and normalizes them to ordinal keys", async () => {
		const { fetchImpl } = harness(
			validResponse({
				verifiability: { type: "score", score: 3, confidence: 0.85, probabilities: [0.02, 0.03, 0.1, 0.85] },
			}),
		);
		const result = scored(await evaluateBackplanAlignment(buttonPlan, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" } }));
		expect(result.answers.verifiability).toMatchObject({
			score: 3,
			index: 3,
			label: "strong",
			probabilities: { "0": 0.02, "1": 0.03, "2": 0.1, "3": 0.85 },
			adopted: true,
		});
		expect(result.answers.verifiability.margin).toBeCloseTo(0.75, 10);
	});

	test("noul is p(true): p>=0.5 decides the gap, confidence and binary margin decide adoption", async () => {
		const below = scored(
			await evaluateBackplanAlignment(buttonPlan, {
				fetchImpl: harness(validResponse({ goalGap: { type: "noul", noul: 0.59 } })).fetchImpl,
				env: { OPENROUTER_API_KEY: "fixture-key" },
			}),
		);
		expect(below.answers.goal_gap).toEqual({ probability: 0.59, confidence: 0.59, margin: 0.18, gap: true, adopted: false });

		const boundary = scored(
			await evaluateBackplanAlignment(buttonPlan, {
				fetchImpl: harness(validResponse({ goalGap: { type: "noul", noul: 0.6, confidence: 0.5 } })).fetchImpl,
				env: { OPENROUTER_API_KEY: "fixture-key" },
			}),
		);
		expect(boundary.answers.goal_gap).toMatchObject({ confidence: 0.5, margin: 0.2, gap: true, adopted: false });
		expect(boundary.adopted).toBe(false);
	});

	test("a caller threshold applies to noul and to choice/score confidence", async () => {
		const result = scored(
			await evaluateBackplanAlignment(buttonPlan, {
				fetchImpl: harness(validResponse({ goalGap: { type: "noul", noul: 0.72, confidence: 0.65 } })).fetchImpl,
				env: { OPENROUTER_API_KEY: "fixture-key" },
				threshold: 0.7,
			}),
		);
		expect(result.answers.goal_gap).toMatchObject({ confidence: 0.65, margin: 0.44, gap: true, adopted: false });
		expect(result.answers.missing_criterion.adopted).toBe(true);
		expect(result.adopted).toBe(false);
	});

	test("none and unclear choices map without a criterion index", async () => {
		const none = scored(
			await evaluateBackplanAlignment(buttonPlan, {
				fetchImpl: harness(
					validResponse({ missing: { type: "choice", choice: "none", confidence: 0.9, probabilities: { criterion_0: 0.02, none: 0.95, unclear: 0.03 } } }),
				).fetchImpl,
				env: { OPENROUTER_API_KEY: "fixture-key" },
			}),
		);
		expect(none.answers.missing_criterion).toMatchObject({ kind: "none", criterionIndex: null, adopted: true });

		const unclear = scored(
			await evaluateBackplanAlignment(buttonPlan, {
				fetchImpl: harness(
					validResponse({ missing: { type: "choice", choice: "unclear", confidence: 0.9, probabilities: { criterion_0: 0.02, none: 0.03, unclear: 0.95 } } }),
				).fetchImpl,
				env: { OPENROUTER_API_KEY: "fixture-key" },
			}),
		);
		expect(unclear.answers.missing_criterion).toMatchObject({ kind: "unclear", criterionIndex: null, adopted: true });
	});

	test("missing optional scores are valid but never adopted; low margin is not adopted", async () => {
		const absent = scored(
			await evaluateBackplanAlignment(buttonPlan, {
				fetchImpl: harness(
					validResponse({
						missing: { type: "choice", choice: "criterion_0" },
						verifiability: { type: "score", score: 2.5 },
					}),
				).fetchImpl,
				env: { OPENROUTER_API_KEY: "fixture-key" },
			}),
		);
		expect(absent.answers.missing_criterion).toMatchObject({ confidence: null, probabilities: null, margin: null, adopted: false });
		expect(absent.answers.verifiability).toMatchObject({ score: 2.5, label: "strong", confidence: null, probabilities: null, margin: null, adopted: false });
		expect(absent.answers.verifiability.index).toBe(3);
		expect(absent.adopted).toBe(false);

		const lowMargin = scored(
			await evaluateBackplanAlignment(buttonPlan, {
				fetchImpl: harness(
					validResponse({
						missing: { type: "choice", choice: "criterion_0", confidence: 0.8, probabilities: { criterion_0: 0.45, none: 0.4, unclear: 0.15 } },
					}),
				).fetchImpl,
				env: { OPENROUTER_API_KEY: "fixture-key" },
			}),
		);
		expect(lowMargin.answers.missing_criterion.margin).toBeCloseTo(0.05, 10);
		expect(lowMargin.answers.missing_criterion.adopted).toBe(false);

		const inconsistentChoice = scored(
			await evaluateBackplanAlignment(buttonPlan, {
				fetchImpl: harness(
					validResponse({
						missing: { type: "choice", choice: "criterion_0", confidence: 0.9, probabilities: { criterion_0: 0.05, none: 0.9, unclear: 0.05 } },
					}),
				).fetchImpl,
				env: { OPENROUTER_API_KEY: "fixture-key" },
			}),
		);
		expect(inconsistentChoice.answers.missing_criterion).toMatchObject({ choice: "criterion_0", margin: 0.85, adopted: false });

		const inconsistentScore = scored(
			await evaluateBackplanAlignment(buttonPlan, {
				fetchImpl: harness(
					validResponse({
						verifiability: { type: "score", score: 3, confidence: 0.9, probabilities: { "0": 0.02, "1": 0.03, "2": 0.9, "3": 0.05 } },
					}),
				).fetchImpl,
				env: { OPENROUTER_API_KEY: "fixture-key" },
			}),
		);
		expect(inconsistentScore.answers.verifiability).toMatchObject({ score: 3, label: "strong", margin: 0.85, adopted: false });
	});

	test("malformed provider answers are invalid_answer, never thrown or adopted", async () => {
		const cases = [
			validResponse({ model: "typesafe/jev-1.14" }),
			{ ...validResponse(), model: undefined },
			{ model, answers: {} },
			validResponse({ goalGap: { type: "noul", noul: 1.2 } }),
			validResponse({ goalGap: { type: "noul", noul: 0.4, confidence: -0.1 } }),
			validResponse({ goalGap: { type: "choice", choice: "true" } }),
			validResponse({ missing: { type: "choice", choice: "criterion_9", confidence: 0.8, probabilities: { criterion_0: 0.8, none: 0.1, unclear: 0.1 } } }),
			validResponse({ missing: { type: "choice", choice: "criterion_0", confidence: 0.8, probabilities: { criterion_0: 0.8, none: 0.2 } } }),
			validResponse({ missing: { type: "choice", choice: "criterion_0", confidence: 1.1, probabilities: { criterion_0: 0.8, none: 0.1, unclear: 0.1 } } }),
			validResponse({ verifiability: { type: "score", score: 4, confidence: 0.9, probabilities: { "0": 0, "1": 0, "2": 0.1, "3": 0.9 } } }),
			validResponse({ verifiability: { type: "score", score: -0.1 } }),
			validResponse({ verifiability: { type: "score", score: 2, confidence: 0.9, probabilities: { "0": 0, "1": 0, "2": 0.5, "3": 0.5, extra: 0 } } }),
			validResponse({ verifiability: { type: "score", score: 2, confidence: 0.9, probabilities: [0.1, 0.9] } }),
			{ model, answers: { goal_gap: { type: "refusal" } } },
		];
		for (const body of cases) {
			const { calls, fetchImpl } = harness(body);
			const result = await evaluateBackplanAlignment(buttonPlan, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" } });
			expect(result).toMatchObject({ ok: false, status: "unavailable", reason: "invalid_answer", answers: null, adopted: false });
			expect(calls.length).toBe(1);
		}
	});
});

describe("safe nonthrowing fallbacks", () => {
	test("missing key returns before any transport", async () => {
		const { calls, fetchImpl } = harness(validResponse());
		const result = await evaluateBackplanAlignment(buttonPlan, { fetchImpl, env: {} });
		expect(result).toMatchObject({ ok: false, status: "unavailable", reason: "missing_key", answers: null });
		expect(calls.length).toBe(0);
	});

	test("the provider registry fixes credential order and the timeout cap", async () => {
		expect(provider?.authEnv).toEqual(["JEV_ADVISOR_API_KEY", "OPENROUTER_API_KEY"]);
		expect(ALIGNMENT_TIMEOUT_MS).toBe(3000);
		const { calls, fetchImpl } = harness(validResponse());
		await evaluateBackplanAlignment(buttonPlan, { fetchImpl, env: { JEV_ADVISOR_API_KEY: "first-key", OPENROUTER_API_KEY: "second-key" } });
		expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer first-key");
	});

	test("timeout aborts and returns a typed fallback", async () => {
		const calls: string[] = [];
		const fetchImpl = ((input: string, init?: RequestInit) => {
			calls.push(input);
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			});
		}) as typeof fetch;
		const result = await evaluateBackplanAlignment(buttonPlan, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" }, timeoutMs: 20 });
		expect(result).toMatchObject({ ok: false, status: "unavailable", reason: "timeout", answers: null });
		expect(calls.length).toBe(1);
	});

	test("provider errors and redirects are typed fallbacks", async () => {
		const server = await evaluateBackplanAlignment(buttonPlan, {
			fetchImpl: harness("upstream failure", 503).fetchImpl,
			env: { OPENROUTER_API_KEY: "fixture-key" },
		});
		expect(server).toMatchObject({ ok: false, status: "unavailable", reason: "provider_error", answers: null });

		const redirect = await evaluateBackplanAlignment(buttonPlan, {
			fetchImpl: harness("", 302).fetchImpl,
			env: { OPENROUTER_API_KEY: "fixture-key" },
		});
		expect(redirect).toMatchObject({ ok: false, status: "unavailable", reason: "provider_error" });

		const thrown = await evaluateBackplanAlignment(buttonPlan, {
			fetchImpl: (() => {
				throw new Error("synchronous transport failure");
			}) as typeof fetch,
			env: { OPENROUTER_API_KEY: "fixture-key" },
		});
		expect(thrown).toMatchObject({ ok: false, status: "unavailable", reason: "provider_error" });
	});

	test("invalid JSON is an invalid_answer fallback", async () => {
		const result = await evaluateBackplanAlignment(buttonPlan, {
			fetchImpl: harness("{not json").fetchImpl,
			env: { OPENROUTER_API_KEY: "fixture-key" },
		});
		expect(result).toMatchObject({ ok: false, status: "unavailable", reason: "invalid_answer" });
	});

	test("the 32 KiB request cap rejects oversized requests before transport", async () => {
		const long = (index: number) => `버튼 색을 자연스럽게 조정한다 ${index} ${"x".repeat(1900)}`;
		const plan = makePlan({
			goal: "버튼 색을 더 자연스럽게 바꾼다",
			successCriteria: Array.from({ length: 12 }, (_value, index) => long(index)),
			issueCriteria: Array.from({ length: 6 }, (_value, index) => long(100 + index)),
		});
		expect(precheckBackplanAlignment(plan).ok).toBe(true);
		const { calls, fetchImpl } = harness(validResponse());
		const result = await evaluateBackplanAlignment(plan, { fetchImpl, env: { OPENROUTER_API_KEY: "fixture-key" } });
		expect(result).toMatchObject({ ok: false, status: "unavailable", reason: "request_cap", answers: null });
		expect(calls.length).toBe(0);
	});
});

describe("CLI", () => {
	const cliPlanPath = path.join(root, "button-plan.json");
	writeFileSync(cliPlanPath, JSON.stringify(buttonPlan));

	test("without --live it prints only the precheck and never calls fetch, even with a key", () => {
		const marker = path.join(root, "fetch-called");
		const preload = path.join(root, "no-network.ts");
		writeFileSync(
			preload,
			`import { writeFileSync } from "node:fs";\nglobalThis.fetch = (() => { writeFileSync(${JSON.stringify(marker)}, "called"); throw new Error("network forbidden in offline test"); }) as typeof fetch;\n`,
		);
		const run = spawnSync(process.execPath, ["--no-env-file", "--preload", preload, cliPath, cliPlanPath], {
			cwd: root,
			encoding: "utf8",
			timeout: 15000,
			env: { ...process.env, HOME: root, OPENROUTER_API_KEY: "fixture-key", JEV_ADVISOR_API_KEY: "" },
		});
		expect(run.status).toBe(0);
		const output = JSON.parse(run.stdout);
		expect(output.ok).toBe(true);
		expect(output.live).toBe(false);
		expect(output.status).toBe("precheck");
		expect(output.precheck).toEqual({ ok: true, errors: [], warnings: [], successCriteria: 1, issues: 1 });
		expect(run.stdout).not.toContain(buttonPlan.goal);
		expect(run.stdout).not.toContain(buttonPlan.success_criteria[0]);
		expect(existsSync(marker)).toBe(false);
	});

	test("--live without a key returns missing_key without a transport", () => {
		const run = spawnSync(process.execPath, ["--no-env-file", cliPath, cliPlanPath, "--live"], {
			cwd: root,
			encoding: "utf8",
			timeout: 15000,
			env: { ...process.env, HOME: root, OPENROUTER_API_KEY: "", JEV_ADVISOR_API_KEY: "" },
		});
		expect(run.status).toBe(0);
		const output = JSON.parse(run.stdout);
		expect(output.live).toBe(true);
		expect(output).toMatchObject({ ok: false, status: "unavailable", reason: "missing_key", answers: null });
		expect(run.stdout).not.toContain(buttonPlan.goal);
	});

	test("usage and parse errors exit non-zero without echoing plan text", () => {
		const usage = spawnSync(process.execPath, ["--no-env-file", cliPath], { cwd: root, encoding: "utf8", timeout: 15000 });
		expect(usage.status).toBe(2);
		expect(usage.stdout).toBe("");
		expect(usage.stderr).toContain("usage");

		const badPath = path.join(root, "bad.json");
		writeFileSync(badPath, `{"goal": "${buttonPlan.goal}"`);
		const bad = spawnSync(process.execPath, ["--no-env-file", cliPath, badPath], { cwd: root, encoding: "utf8", timeout: 15000 });
		expect(bad.status).toBe(2);
		expect(bad.stdout).toBe("");
		expect(bad.stderr).toContain("not valid JSON");
		expect(bad.stderr).not.toContain(buttonPlan.goal);
	});
});
