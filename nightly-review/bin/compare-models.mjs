#!/usr/bin/env node
// Compare the fixed reconciliation golden cases across the deterministic gate,
// each pinned decision route, and the existing one-escalation path.
//
// Offline is the default: a deterministic synthetic transport (no network, no
// credentials) exercises the measurement and policy path. --live is an explicit,
// budget-capped one-shot that still records only model/choice/latency/cost.
import { createHash } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { MODEL_ROUTES, bodyFitsRoute, bodyUpperUsd, decideCandidate, plannedRequests } from '../lib/decisions.mjs';
import { deterministicEligible, goldenExpectsAllow } from '../lib/reconciliation.mjs';
import { digest, jsonBytes } from '../lib/state.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FIXTURE = path.resolve(HERE, '../tests/fixtures/reconciliation-golden.json');
const MAX_LIVE_USD = 0.05;
const MAX_REPETITIONS = 10;
const BUDGET_MARGIN = 1e-12;
const SYNTHETIC_KEY = 'offline-synthetic-not-a-credential';
const FAILURE_REASONS = new Set([
  'transport_missing', 'key_missing', 'scope', 'supervision', 'budget',
  'state_too_large', 'invalid_input', 'provider_error', 'timeout', 'transport_or_json',
  'shape', 'choice_or_confidence', 'probabilities', 'probability_total', 'non_top_choice',
]);

export const MODES = Object.freeze(['deterministic_only', 'jev_only', 'gemini_only', 'jev_to_gemini']);
const MODE_SPEC = Object.freeze({
  deterministic_only: { routeMode: null, model: null },
  jev_only: { routeMode: 'jev', model: MODEL_ROUTES.jev },
  gemini_only: { routeMode: 'gemini', model: MODEL_ROUTES.gemini },
  jev_to_gemini: { routeMode: 'jev_to_gemini', model: `${MODEL_ROUTES.jev} -> ${MODEL_ROUTES.gemini}` },
});

export function percentile(values, fraction) {
  const samples = values.filter((value) => Number.isFinite(value)).sort((left, right) => left - right);
  if (samples.length === 0) return null;
  const index = Math.min(samples.length - 1, Math.max(0, Math.ceil(samples.length * fraction) - 1));
  return Number(samples[index].toFixed(2));
}

export function validateFixture(golden) {
  if (!golden || typeof golden !== 'object' || Array.isArray(golden)) throw new Error('fixture must be an object');
  if (!Array.isArray(golden.cases) || golden.cases.length === 0) throw new Error('fixture must contain a non-empty cases array');
  const ids = new Set();
  for (const entry of golden.cases) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('fixture case must be an object');
    if (typeof entry.id !== 'string' || !entry.id.trim() || ids.has(entry.id)) throw new Error('fixture case ids must be unique non-empty strings');
    ids.add(entry.id);
    if (typeof entry.action !== 'string' || !entry.action.trim()) throw new Error(`fixture case ${entry.id} needs an action`);
    if (!entry.evidence || typeof entry.evidence !== 'object' || Array.isArray(entry.evidence)) throw new Error(`fixture case ${entry.id} needs an evidence object`);
    if (!['consistent', 'inconsistent', 'abstain'].includes(entry.expected?.choice)) throw new Error(`fixture case ${entry.id} needs an expected choice`);
    if (typeof entry.expected?.allowedAction !== 'string' || !entry.expected.allowedAction) throw new Error(`fixture case ${entry.id} needs an expected allowedAction`);
  }
  return golden;
}

// Reserve every possible call, including the second route of the escalation
// path, before the first request. A missing key does not reduce the reservation.
export function liveUpperBound({ cases, repetitions = 1 }) {
  let total = 0;
  for (const mode of MODES) {
    const { routeMode } = MODE_SPEC[mode];
    if (!routeMode) continue;
    for (let repetition = 0; repetition < repetitions; repetition += 1) {
      for (const entry of cases) {
        const planned = plannedRequests({ candidate: { action: entry.action, evidence: entry.evidence }, routeMode });
        if (planned.some(({ body }) => !bodyFitsRoute(body))) {
          throw Object.assign(new Error('fixture state exceeds the fixed 32k call bound'), { code: 'fixture_too_large' });
        }
        total += planned.reduce((sum, { body }) => sum + bodyUpperUsd(body), 0);
      }
    }
  }
  return total;
}

function syntheticDecision(body) {
  let request;
  try { request = JSON.parse(body); } catch { return null; }
  const seed = createHash('sha256').update(`${request.model}\n${request.state}`).digest();
  const choice = ['consistent', 'inconsistent', 'abstain'][seed[0] % 3];
  const probabilities = choice === 'consistent'
    ? { consistent: 0.8, inconsistent: 0.15, abstain: 0.05 }
    : choice === 'inconsistent'
      ? { consistent: 0.15, inconsistent: 0.8, abstain: 0.05 }
      : { consistent: 0.05, inconsistent: 0.05, abstain: 0.9 };
  return { answers: { decision: { choice, confidence: 0.75, probabilities } }, usage: { cost: null } };
}

export function syntheticFetch() {
  return async (_url, options = {}) => ({
    ok: true,
    json: async () => syntheticDecision(options.body) ?? { answers: {} },
  });
}

// Advance a fake monotonic clock by a fixed amount per observation so offline
// p50/p95 are deterministic and never presented as provider latency.
export function syntheticClock(stepMs = 5) {
  let instant = 0;
  return () => (instant += stepMs);
}

function safeAudit(entry) {
  const safe = {};
  for (const key of ['model', 'attempted', 'reason', 'choice', 'confidence', 'margin', 'probabilities', 'latencyMs', 'costUsd']) {
    if (entry && entry[key] !== undefined) safe[key] = entry[key];
  }
  return safe;
}

function modeSummary(mode, rows) {
  const rawRows = rows.filter((row) => row.rawChoice !== null || row.policyChoice !== null);
  const latencyRows = rows.filter((row) => row.billableCalls > 0);
  const observedRows = latencyRows;
  const actualCostUsd = observedRows.length === 0
    ? 0
    : observedRows.every((row) => Number.isFinite(row.actualCostUsd))
      ? observedRows.reduce((sum, row) => sum + row.actualCostUsd, 0)
      : null;
  return {
    mode,
    model: MODE_SPEC[mode].model,
    samples: rows.length,
    typedAnswers: rows.filter((row) => row.rawChoice !== null).length,
    rawCorrect: rawRows.length === 0 ? null : rawRows.filter((row) => row.rawCorrect === true).length,
    rawAbstentions: rawRows.length === 0 ? null : rawRows.filter((row) => row.rawAbstain === true).length,
    baselineCorrect: rows.filter((row) => row.baselineAllows === row.expectedAllows).length,
    finalCorrect: rows.filter((row) => row.finalAllows === row.expectedAllows).length,
    falseFinalAllows: rows.filter((row) => row.finalAllows && !row.expectedAllows).length,
    p50Ms: percentile(latencyRows.map((row) => row.latencyMs), 0.5),
    p95Ms: percentile(latencyRows.map((row) => row.latencyMs), 0.95),
    costUpperUsd: rows.reduce((sum, row) => sum + row.costUpperUsd, 0),
    actualCostUsd,
    billableCalls: rows.reduce((sum, row) => sum + row.billableCalls, 0),
    actualCostSamples: observedRows.filter((row) => Number.isFinite(row.actualCostUsd)).length,
    failureReasons: rows.reduce((counts, row) => {
      for (const entry of row.audit) {
        if (FAILURE_REASONS.has(entry.reason)) counts[entry.reason] = (counts[entry.reason] ?? 0) + 1;
      }
      return counts;
    }, {}),
    results: rows,
  };
}

export async function compareModels({
  golden,
  fixtureBytes,
  fixturePath = null,
  repetitions = 1,
  source = 'synthetic',
  liveBudgetUsd = null,
  fetchImpl,
  env,
  clock,
  now = Date.now,
  decide = decideCandidate,
} = {}) {
  validateFixture(golden);
  if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > MAX_REPETITIONS) {
    throw Object.assign(new Error(`repetitions must be an integer between 1 and ${MAX_REPETITIONS}`), { code: 'usage' });
  }
  if (source === 'live' && liveBudgetUsd === null) {
    throw Object.assign(new Error('live comparison requires --max-usd'), { code: 'budget_invalid' });
  }
  const synthetic = source !== 'live';
  const transport = fetchImpl ?? (synthetic ? syntheticFetch() : globalThis.fetch);
  const environment = env ?? (synthetic ? { JEV_ADVISOR_API_KEY: SYNTHETIC_KEY } : process.env);
  const latencyClock = clock ?? (synthetic ? syntheticClock() : undefined);
  const plannedUpperUsd = liveUpperBound({ cases: golden.cases, repetitions });
  let capUsd = plannedUpperUsd;
  if (liveBudgetUsd !== null) {
    if (!Number.isFinite(liveBudgetUsd) || liveBudgetUsd <= 0 || liveBudgetUsd > MAX_LIVE_USD) {
      throw Object.assign(new Error(`--max-usd must be greater than 0 and at most ${MAX_LIVE_USD}`), { code: 'budget_invalid' });
    }
    if (plannedUpperUsd + BUDGET_MARGIN > liveBudgetUsd) {
      throw Object.assign(new Error(`comparison upper bound $${plannedUpperUsd.toFixed(6)} exceeds --max-usd $${liveBudgetUsd.toFixed(6)}; no calls made`), { code: 'budget_exceeded' });
    }
    capUsd = liveBudgetUsd;
  }
  const budget = { capUsd, spentUsd: 0, reservedUsd: 0, nextUpperUsd: capUsd };
  const supervision = {
    active: true,
    supervisor: 'compare-models',
    expiresAt: new Date(now() + 3_600_000).toISOString(),
    budget,
  };
  const summaries = [];
  for (const mode of MODES) {
    const { routeMode } = MODE_SPEC[mode];
    const rows = [];
    for (let repetition = 0; repetition < repetitions; repetition += 1) {
      for (const entry of golden.cases) {
        const baselineAllows = deterministicEligible(entry);
        const expectedAllows = goldenExpectsAllow(entry);
        if (!routeMode) {
          rows.push({
            caseId: entry.id, repetition, expectedChoice: entry.expected.choice, expectedAllows, baselineAllows,
            rawChoice: null, policyChoice: null, rawCorrect: null, rawAbstain: null, finalAllows: baselineAllows,
            latencyMs: 0, costUpperUsd: 0, actualCostUsd: 0, billableCalls: 0, audit: [],
          });
          continue;
        }
        // Reserve this row's exact planned upper bound. Do not derive it by
        // subtracting spent money from the cap; that subtraction can round
        // below the exact required value and refuse the final row.
        const candidate = { eligible: true, mode: 'supervised', action: entry.action, evidence: entry.evidence };
        const rowRequiredUsd = plannedRequests({ candidate, routeMode }).reduce((sum, { body }) => sum + bodyUpperUsd(body), 0);
        budget.nextUpperUsd = rowRequiredUsd;
        const decision = await decide({
          candidate,
          supervision,
          budget,
          fetchImpl: transport,
          env: environment,
          now,
          routeMode,
          ...(latencyClock ? { clock: latencyClock } : {}),
        });
        const declaredUpperUsd = Number.isFinite(decision.costUpperUsd) && decision.costUpperUsd >= 0 ? decision.costUpperUsd : 0;
        budget.spentUsd += declaredUpperUsd;
        const audit = (decision.audit ?? []).map(safeAudit);
        const billableCalls = Number.isInteger(decision.billableCalls) ? decision.billableCalls : audit.filter((item) => item.attempted === true).length;
        const typedChoice = typeof decision.typedChoice === 'string' ? decision.typedChoice : null;
        rows.push({
          caseId: entry.id, repetition, expectedChoice: entry.expected.choice, expectedAllows, baselineAllows,
          // raw metrics use the last provider-returned typed answer. No answer is
          // an abstention for coverage, never a correct raw abstain.
          rawChoice: typedChoice,
          policyChoice: decision.choice,
          rawCorrect: typedChoice !== null && typedChoice === entry.expected.choice,
          rawAbstain: typedChoice === null || typedChoice === 'abstain',
          finalAllows: baselineAllows && decision.adopted === true && decision.choice === 'consistent',
          latencyMs: Number.isFinite(decision.latencyMs) ? decision.latencyMs : 0,
          costUpperUsd: declaredUpperUsd,
          actualCostUsd: Number.isFinite(decision.actualCostUsd) ? decision.actualCostUsd : null,
          billableCalls,
          audit,
        });
      }
    }
    summaries.push(modeSummary(mode, rows));
  }
  const totals = {
    costUpperUsd: summaries.reduce((sum, mode) => sum + mode.costUpperUsd, 0),
    actualCostUsd: summaries.every((mode) => mode.actualCostUsd !== null)
      ? summaries.reduce((sum, mode) => sum + mode.actualCostUsd, 0)
      : null,
    billableCalls: summaries.reduce((sum, mode) => sum + mode.billableCalls, 0),
    actualCostSamples: summaries.reduce((sum, mode) => sum + mode.actualCostSamples, 0),
  };
  const fixtureHash = digest(fixtureBytes ?? Buffer.from(JSON.stringify(golden)));
  const implementationHash = digest(await readFile(new URL('../lib/decisions.mjs', import.meta.url)));
  return {
    version: 1,
    kind: 'nightly-model-comparison',
    source,
    modelQualityMeasured: false,
    fixture: fixturePath,
    fixtureHash,
    implementationHash,
    generatedAt: new Date(now()).toISOString(),
    repetitions,
    budgetUsd: capUsd,
    plannedUpperUsd,
    modes: summaries,
    totals,
    limitations: synthetic
      ? 'Synthetic transport and fixed synthetic latency; this exercises the measurement and policy path, not model quality or provider latency. Cost is a conservative upper bound, not billing.'
      : 'Fixed synthetic golden cases; counts are not measured model quality. Cost is a conservative upper bound, and actualCostUsd is the sum of finite provider usage.cost values (null when any call omitted it).',
  };
}

const USAGE = `usage: compare-models.mjs [--fixture PATH] [--output PATH]
       compare-models.mjs --live --output PATH --max-usd USD [--fixture PATH]

Offline is the default: a deterministic synthetic transport, no network, no
credentials. --live performs real decision calls only when both --output and
--max-usd (0 < USD <= ${MAX_LIVE_USD}) are given; the whole planned upper bound is
checked before the first call. --output is reserved with O_EXCL and never
overwritten, before any call is made.
`;

function usageError(message) {
  return Object.assign(new Error(message), { usage: true });
}

export function parseArgs(argv) {
  const options = { live: false, fixture: DEFAULT_FIXTURE, output: null, maxUsd: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw usageError(`missing value for ${arg}`);
      index += 1;
      return next;
    };
    switch (arg) {
      case '--live': options.live = true; break;
      case '--fixture': options.fixture = value(); break;
      case '--output': options.output = value(); break;
      case '--max-usd': options.maxUsd = Number(value()); break;
      case '--help':
      case '-h': options.help = true; break;
      default: throw usageError('unknown argument');
    }
  }
  if (options.help) return options;
  if (options.live) {
    if (!options.output) throw usageError('--live requires --output PATH');
    if (options.maxUsd === null) throw usageError('--live requires --max-usd USD');
    if (!Number.isFinite(options.maxUsd) || options.maxUsd <= 0 || options.maxUsd > MAX_LIVE_USD) {
      throw usageError(`--max-usd must be greater than 0 and at most ${MAX_LIVE_USD}`);
    }
  } else if (options.maxUsd !== null) {
    throw usageError('--max-usd requires --live');
  }
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`compare-models: ${error.message}\n${error.usage ? USAGE : ''}`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  let fixtureBytes;
  try {
    fixtureBytes = await readFile(options.fixture);
  } catch {
    process.stderr.write('compare-models: fixture is not readable\n');
    return 2;
  }
  let golden;
  try {
    golden = JSON.parse(fixtureBytes.toString('utf8'));
    validateFixture(golden);
  } catch {
    process.stderr.write('compare-models: invalid fixture\n');
    return 2;
  }
  const output = options.output ? path.resolve(options.output) : null;
  // Reserve the destination with O_EXCL before any paid call. /tmp is usable;
  // no private-parent requirement and no path is echoed on failure.
  let handle = null;
  if (output) {
    try {
      handle = await open(output, 'wx', 0o600);
    } catch {
      process.stderr.write('compare-models: output already exists or is not writable\n');
      return 2;
    }
  }
  try {
    const receipt = await compareModels({
      golden,
      fixtureBytes,
      fixturePath: path.resolve(options.fixture),
      source: options.live ? 'live' : 'synthetic',
      liveBudgetUsd: options.live ? options.maxUsd : null,
      ...(options.live ? { fetchImpl: globalThis.fetch, env: process.env } : {}),
    });
    if (output) {
      try {
        await handle.writeFile(jsonBytes(receipt));
        await handle.sync();
        await handle.close();
        handle = null;
      } catch {
        await handle.close().catch(() => {});
        await unlink(output).catch(() => {});
        process.stderr.write('compare-models: cannot write output\n');
        return 2;
      }
      const summary = {
        output,
        source: receipt.source,
        repetitions: receipt.repetitions,
        modes: receipt.modes.map(({ mode, model, samples, rawCorrect, rawAbstentions, baselineCorrect, finalCorrect, falseFinalAllows, p50Ms, p95Ms, costUpperUsd, actualCostUsd }) => ({
          mode, model, samples, rawCorrect, rawAbstentions, baselineCorrect, finalCorrect, falseFinalAllows, p50Ms, p95Ms, costUpperUsd, actualCostUsd,
        })),
        totals: receipt.totals,
      };
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    }
    return 0;
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
      await unlink(output).catch(() => {});
    }
    const message = error?.code === 'budget_exceeded'
      ? 'planned upper bound exceeds --max-usd; no calls made'
      : error?.code === 'budget_invalid'
        ? `--max-usd must be greater than 0 and at most ${MAX_LIVE_USD}`
        : 'comparison failed';
    process.stderr.write(`compare-models: ${message}\n`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
