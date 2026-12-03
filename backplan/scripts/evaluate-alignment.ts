#!/usr/bin/env bun
/**
 * Opt-in semantic alignment CLI for a backplan draft.
 *
 *   bun backplan/scripts/evaluate-alignment.ts <plan.json> [--live]
 *
 * Without `--live` this prints only the deterministic precheck and never reads
 * a credential or calls the network, even when a key is present. With `--live`
 * one bounded advisory call may be made; missing keys, timeouts, provider
 * errors and invalid answers are typed results, not thrown errors. Output is
 * the result envelope only — the request `state` and plan text are never
 * echoed.
 */
import { lstatSync, readFileSync } from "node:fs";
import { BACKPLAN_PLAN_BYTES } from "../lib/backplan";
import { evaluateBackplanAlignment, precheckBackplanAlignment } from "../lib/semantic-alignment";

function fail(message: string): never {
	process.stderr.write(`${JSON.stringify({ advisory: true, status: "invalid_input", reason: message })}\n`);
	process.exit(2);
}

const args = process.argv.slice(2);
const live = args.includes("--live");
const paths = args.filter(argument => argument !== "--live");
const unknown = paths.filter(argument => argument.startsWith("--"));
if (unknown.length > 0) fail(`unknown option: ${unknown[0]}`);
if (paths.length !== 1) fail("usage: evaluate-alignment.ts <plan.json> [--live]");

const planPath = paths[0];
let info;
try {
	info = lstatSync(planPath);
} catch {
	fail("plan file is not readable");
}
if (!info.isFile() || info.isSymbolicLink()) fail("plan path must be a regular file (no symlinks)");
if (info.size > BACKPLAN_PLAN_BYTES) fail(`plan file exceeds the ${BACKPLAN_PLAN_BYTES}-byte limit`);

let text: string;
try {
	text = readFileSync(planPath, "utf8");
} catch {
	fail("plan file could not be read");
}

let plan: unknown;
try {
	plan = JSON.parse(text);
} catch {
	// Never echo the parser message: it can quote plan content.
	fail("plan is not valid JSON");
}

if (!live) {
	const precheck = precheckBackplanAlignment(plan);
	process.stdout.write(`${JSON.stringify({ ok: precheck.ok, advisory: true, live: false, status: "precheck", precheck }, null, 2)}\n`);
} else {
	const result = await evaluateBackplanAlignment(plan, { env: process.env });
	process.stdout.write(`${JSON.stringify({ ...result, live: true }, null, 2)}\n`);
}
