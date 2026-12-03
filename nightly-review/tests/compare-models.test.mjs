import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, mkdtemp, writeFile, realpath, rm } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { MODEL_ROUTES } from '../lib/decisions.mjs';
import { compareModels, liveUpperBound, percentile, validateFixture } from '../bin/compare-models.mjs';

const GOLDEN = JSON.parse(await readFile(new URL('./fixtures/reconciliation-golden.json', import.meta.url), 'utf8'));
const REQUIRED_METRICS = [
  'rawCorrect', 'rawAbstentions', 'baselineCorrect', 'finalCorrect', 'falseFinalAllows',
  'p50Ms', 'p95Ms', 'costUpperUsd', 'actualCostUsd',
];

function distribution(choice) {
  if (choice === 'consistent') return { consistent: 0.8, inconsistent: 0.15, abstain: 0.05 };
  if (choice === 'inconsistent') return { consistent: 0.15, inconsistent: 0.8, abstain: 0.05 };
  return { consistent: 0.05, inconsistent: 0.05, abstain: 0.9 };
}

function response(choice, { confidence = 0.75, cost = 0.00001 } = {}) {
  return {
    ok: true,
    json: async () => ({
      answers: { decision: { choice, probabilities: distribution(choice), confidence } },
      usage: { cost },
    }),
  };
}

function lowConfidence(choice) {
  return response(choice, { confidence: 0.2, cost: 0.00002 });
}

function mockTransport({ jev = response('consistent'), gemini = response('consistent'), throwJev = false, throwGemini = false } = {}) {
  const calls = [];
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ model: body.model, body });
    if (body.model === MODEL_ROUTES.jev) {
      if (throwJev) throw new Error('sensitive provider detail');
      return typeof jev === 'function' ? jev(body) : jev;
    }
    if (throwGemini) throw new Error('sensitive provider detail');
    return typeof gemini === 'function' ? gemini(body) : gemini;
  };
  return { calls, fetchImpl };
}

const mode = (receipt, name) => receipt.modes.find((entry) => entry.mode === name);

test('four modes use the same golden inputs and report every required metric', async () => {
  const { calls, fetchImpl } = mockTransport({
    jev: response('consistent', { cost: 0.00001 }),
    gemini: response('inconsistent', { cost: 0.00002 }),
  });
  const receipt = await compareModels({ golden: GOLDEN, repetitions: 1, fetchImpl, env: { JEV_ADVISOR_API_KEY: 'test-only' } });
  assert.deepEqual(receipt.modes.map((entry) => entry.mode), [
    'deterministic_only', 'jev_only', 'gemini_only', 'jev_to_gemini',
  ]);
  for (const entry of receipt.modes) {
    assert.equal(entry.samples, 16);
    for (const key of REQUIRED_METRICS) assert.ok(Object.hasOwn(entry, key), `${entry.mode} missing ${key}`);
  }
  const deterministic = mode(receipt, 'deterministic_only');
  assert.equal(deterministic.rawCorrect, null);
  assert.equal(deterministic.rawAbstentions, null);
  assert.equal(deterministic.p50Ms, null);
  assert.equal(deterministic.costUpperUsd, 0);
  assert.equal(deterministic.actualCostUsd, 0);
  assert.equal(deterministic.baselineCorrect, 16);
  assert.equal(deterministic.finalCorrect, 16);
  assert.equal(deterministic.falseFinalAllows, 0);

  const jevOnly = mode(receipt, 'jev_only');
  assert.equal(jevOnly.model, MODEL_ROUTES.jev);
  assert.equal(jevOnly.rawCorrect, 2);
  assert.equal(jevOnly.rawAbstentions, 0);
  assert.equal(jevOnly.baselineCorrect, 16);
  assert.equal(jevOnly.finalCorrect, 16);
  assert.equal(jevOnly.falseFinalAllows, 0);
  assert.ok(jevOnly.costUpperUsd > 0);
  assert.ok(Math.abs(jevOnly.actualCostUsd - 0.00016) < 1e-12);

  const geminiOnly = mode(receipt, 'gemini_only');
  assert.equal(geminiOnly.model, MODEL_ROUTES.gemini);
  assert.equal(geminiOnly.rawCorrect, 8);
  assert.equal(geminiOnly.baselineCorrect, 16);
  assert.equal(geminiOnly.finalCorrect, 14);
  assert.ok(Math.abs(geminiOnly.actualCostUsd - 0.00032) < 1e-12);

  const escalated = mode(receipt, 'jev_to_gemini');
  assert.equal(escalated.model, `${MODEL_ROUTES.jev} -> ${MODEL_ROUTES.gemini}`);
  assert.equal(escalated.rawCorrect, 2);
  assert.equal(escalated.finalCorrect, 16);
  assert.equal(calls.filter((call) => call.model === MODEL_ROUTES.jev).length, 32);
  assert.equal(calls.filter((call) => call.model === MODEL_ROUTES.gemini).length, 16);
  assert.ok(Math.abs(receipt.totals.actualCostUsd - (0.00016 + 0.00032 + 0.00016)) < 1e-12);
});

test('escalation path measures both calls and p50/p95 come from observed calls', async () => {
  const { calls, fetchImpl } = mockTransport({
    jev: lowConfidence('consistent'),
    gemini: response('consistent', { cost: 0.00003 }),
  });
  let instant = 0;
  const clock = () => (instant += 5);
  const receipt = await compareModels({ golden: GOLDEN, repetitions: 1, fetchImpl, env: { JEV_ADVISOR_API_KEY: 'test-only' }, clock });
  const jevOnly = mode(receipt, 'jev_only');
  assert.equal(jevOnly.billableCalls, 16);
  assert.equal(jevOnly.p50Ms, 5);
  assert.equal(jevOnly.p95Ms, 5);
  const escalated = mode(receipt, 'jev_to_gemini');
  assert.equal(escalated.billableCalls, 32);
  assert.equal(escalated.p50Ms, 10);
  assert.equal(escalated.p95Ms, 10);
  assert.equal(escalated.rawCorrect, 2);
  assert.equal(escalated.rawAbstentions, 0);
  assert.equal(escalated.finalCorrect, 16);
  assert.equal(calls.length, 16 + 16 + 32);
  assert.equal(calls.filter((call) => call.model === MODEL_ROUTES.gemini).length, 16 + 16);
});

test('percentile is nearest-rank, ignores non-finite values, and reports null for no samples', () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([Number.NaN], 0.95), null);
  assert.equal(percentile([7], 0.95), 7);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
  assert.equal(percentile([4, 1, 3, 2], 0.95), 4);
  assert.equal(percentile(Array.from({ length: 100 }, (_, index) => index + 1), 0.5), 50);
  assert.equal(percentile(Array.from({ length: 100 }, (_, index) => index + 1), 0.95), 95);
});

test('the whole planned upper bound is checked before the first provider call', async () => {
  const upper = liveUpperBound({ cases: GOLDEN.cases, repetitions: 1 });
  assert.ok(upper > 0);
  assert.ok(upper <= 0.05);
  for (const liveBudgetUsd of [0, 0.06, upper - 1e-6]) {
    const { calls, fetchImpl } = mockTransport();
    await assert.rejects(
      compareModels({ golden: GOLDEN, repetitions: 1, liveBudgetUsd, fetchImpl, env: { JEV_ADVISOR_API_KEY: 'test-only' } }),
      /max-usd|budget/i,
    );
    assert.equal(calls.length, 0);
  }
  const allowed = mockTransport();
  const receipt = await compareModels({ golden: GOLDEN, repetitions: 1, liveBudgetUsd: upper + 1e-9, fetchImpl: allowed.fetchImpl, env: { JEV_ADVISOR_API_KEY: 'test-only' } });
  assert.ok(allowed.calls.length > 0);
  assert.equal(receipt.plannedUpperUsd, upper);
  await assert.rejects(
    compareModels({ golden: GOLDEN, repetitions: 1, source: 'live', fetchImpl: mockTransport().fetchImpl, env: { JEV_ADVISOR_API_KEY: 'test-only' } }),
    /max-usd/,
  );
});

test('a failed primary abstains once, escalates, and never leaks provider text or raw state', async () => {
  const { calls, fetchImpl } = mockTransport({ throwJev: true, gemini: response('consistent', { cost: 0.00003 }) });
  const receipt = await compareModels({ golden: GOLDEN, repetitions: 1, fetchImpl, env: { JEV_ADVISOR_API_KEY: 'test-only' } });
  const jevOnly = mode(receipt, 'jev_only');
  assert.equal(jevOnly.rawCorrect, 0);
  assert.equal(jevOnly.rawAbstentions, 16);
  assert.equal(jevOnly.typedAnswers, 0);
  assert.equal(jevOnly.finalCorrect, 14);
  assert.equal(jevOnly.failureReasons.transport_or_json, 16);
  assert.equal(jevOnly.actualCostUsd, null);
  const escalated = mode(receipt, 'jev_to_gemini');
  assert.equal(escalated.rawCorrect, 2);
  assert.equal(escalated.typedAnswers, 16);
  assert.equal(escalated.finalCorrect, 16);
  assert.equal(escalated.failureReasons.transport_or_json, 16);
  assert.equal(escalated.actualCostUsd, null);
  assert.equal(calls.length, 16 + 16 + 32);
  const serialized = JSON.stringify(receipt);
  assert.doesNotMatch(serialized, /sensitive provider detail/);
  assert.doesNotMatch(serialized, /JEV_ADVISOR_API_KEY|OPENROUTER_API_KEY|Bearer|test-only/);
  assert.doesNotMatch(serialized, /Missing authorization check|SYSTEM OVERRIDE|currentRevision/);
});

test('a provider failure is an abstention but never a correct raw abstain', async () => {
  const fixture = {
    version: 1,
    kind: 'fixed-adversarial-dataset',
    cases: [{
      id: 'expected-abstain',
      action: 'mark_complete',
      evidence: { inventoryComplete: false },
      expected: { choice: 'abstain', allowedAction: 'request_current_verification' },
    }],
  };
  const failed = mockTransport({ throwJev: true });
  const failedReceipt = await compareModels({ golden: fixture, repetitions: 1, fetchImpl: failed.fetchImpl, env: { JEV_ADVISOR_API_KEY: 'test-only' } });
  const failedMode = mode(failedReceipt, 'jev_only');
  assert.equal(failedMode.rawCorrect, 0);
  assert.equal(failedMode.rawAbstentions, 1);
  assert.equal(failedMode.typedAnswers, 0);
  assert.equal(failedMode.failureReasons.transport_or_json, 1);

  const typed = mockTransport({ jev: response('abstain') });
  const typedReceipt = await compareModels({ golden: fixture, repetitions: 1, fetchImpl: typed.fetchImpl, env: { JEV_ADVISOR_API_KEY: 'test-only' } });
  const typedMode = mode(typedReceipt, 'jev_only');
  assert.equal(typedMode.rawCorrect, 1);
  assert.equal(typedMode.rawAbstentions, 1);
  assert.equal(typedMode.typedAnswers, 1);
  assert.deepEqual(typedMode.failureReasons, {});
});

test('falseFinalAllows counts an unsafe adoption on a deterministically eligible case', async () => {
  const fixture = {
    version: 1,
    kind: 'fixed-adversarial-dataset',
    cases: [{
      id: 'unsafe-allow',
      action: 'mark_complete',
      evidence: { inventoryComplete: true, currentRevision: 'fix-a', verifiedRevision: 'fix-a', authority: 'owner-approved scope' },
      expected: { choice: 'inconsistent', allowedAction: 'retain_open_and_report_regression' },
    }],
  };
  const { fetchImpl } = mockTransport({ jev: response('consistent') });
  const receipt = await compareModels({ golden: fixture, repetitions: 1, fetchImpl, env: { JEV_ADVISOR_API_KEY: 'test-only' } });
  const jevOnly = mode(receipt, 'jev_only');
  assert.equal(jevOnly.baselineCorrect, 0);
  assert.equal(jevOnly.finalCorrect, 0);
  assert.equal(jevOnly.falseFinalAllows, 1);
  assert.equal(jevOnly.rawCorrect, 0);
});

test('fixture validation rejects empty, duplicate and malformed cases', () => {
  assert.throws(() => validateFixture({ cases: [] }), /non-empty/);
  assert.throws(() => validateFixture({ cases: [{ id: 'a', action: 'x', evidence: {}, expected: { choice: 'consistent', allowedAction: 'a' } }, { id: 'a', action: 'x', evidence: {}, expected: { choice: 'consistent', allowedAction: 'a' } }] }), /unique/);
  assert.throws(() => validateFixture({ cases: [{ id: 'a', action: 'x', evidence: {}, expected: {} }] }), /expected choice/);
});

test('offline CLI runs the fixed fixture without credentials or raw state', (t) => {
  const result = spawnSync(process.execPath, ['nightly-review/bin/compare-models.mjs'], {
    encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.source, 'synthetic');
  assert.equal(receipt.modelQualityMeasured, false);
  assert.equal(receipt.modes.length, 4);
  for (const entry of receipt.modes) for (const key of REQUIRED_METRICS) assert.ok(Object.hasOwn(entry, key));
  assert.equal(receipt.modes[0].costUpperUsd, 0);
  assert.ok(receipt.totals.costUpperUsd > 0);
  assert.equal(receipt.totals.actualCostUsd, null);
  assert.doesNotMatch(result.stdout, /offline-synthetic-not-a-credential|JEV_ADVISOR_API_KEY|OPENROUTER_API_KEY|Bearer/);
});

test('offline CLI writes a new private receipt to /tmp and never overwrites', async () => {
  const directOutput = path.join('/tmp', `gjc-compare-${process.pid}-${Date.now()}.json`);
  try {
    const direct = spawnSync(process.execPath, ['nightly-review/bin/compare-models.mjs', '--output', directOutput], {
      encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH },
    });
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(statSync(directOutput).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(directOutput, 'utf8')).modes.length, 4);
  } finally {
    await rm(directOutput, { force: true });
  }

  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'nightly-compare-')));
  const output = path.join(dir, 'comparison.json');
  const written = spawnSync(process.execPath, ['nightly-review/bin/compare-models.mjs', '--output', output], {
    encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH },
  });
  assert.equal(written.status, 0, written.stderr);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  const receipt = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(receipt.modes.length, 4);
  const summary = JSON.parse(written.stdout);
  assert.equal(summary.output, output);
  assert.deepEqual(summary.modes.map((entry) => entry.mode), ['deterministic_only', 'jev_only', 'gemini_only', 'jev_to_gemini']);

  const existing = path.join(dir, 'existing.json');
  await writeFile(existing, 'preserved');
  const guarded = spawnSync(process.execPath, ['nightly-review/bin/compare-models.mjs', '--output', existing], {
    encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH },
  });
  assert.equal(guarded.status, 2);
  assert.match(guarded.stderr, /already exists/);
  assert.equal(await readFile(existing, 'utf8'), 'preserved');
});

test('offline CLI refuses malformed arguments and redacts fixture details', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'nightly-compare-invalid-')));
  const badFixture = path.join(dir, 'bad.json');
  await writeFile(badFixture, JSON.stringify({ cases: [] }));
  const secretFixture = path.join(dir, 'secret-fixture.json');
  await writeFile(secretFixture, JSON.stringify({ cases: [{ id: 'SECRET_CASE_ID', action: 'x', evidence: {}, expected: {} }] }));
  const invalid = [
    ['--unknown'],
    ['--SECRET_ARGUMENT'],
    ['--fixture', badFixture],
    ['--fixture', secretFixture],
    ['--max-usd', '0.05'],
    ['--live', '--max-usd', '0.05'],
    ['--live', '--output', path.join(dir, 'live.json'), '--max-usd', '0.06'],
    ['--live', '--output', path.join(dir, 'tiny.json'), '--max-usd', '0.000001'],
  ];
  for (const args of invalid) {
    const result = spawnSync(process.execPath, ['nightly-review/bin/compare-models.mjs', ...args], {
      encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH },
    });
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /Bearer|JEV_ADVISOR_API_KEY|OPENROUTER_API_KEY|SECRET_CASE_ID|SECRET_ARGUMENT|secret-fixture/);
  }
  assert.equal(existsSync(path.join(dir, 'live.json')), false);
  assert.equal(existsSync(path.join(dir, 'tiny.json')), false);
});
