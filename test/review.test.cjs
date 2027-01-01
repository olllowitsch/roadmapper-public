const assert = require('node:assert/strict');
const { test } = require('node:test');
const { applyStrictReview, claudeReviewSchema, repairableFindings, reviewPassCounts, reviewSnapshot, validateReview } = require('../dist/review.js');

test('Claude schema binds the issued job and snapshot while REVIEW verifies the report', () => {
  const snapshot = reviewSnapshot('revision', 'Build;Test');
  const job = 'current-job';
  const schema = claudeReviewSchema(job, snapshot);
  assert.deepEqual(['job', 'revision', 'snapshot'].map(field => schema.properties[field].const),
    [job, snapshot.revision, snapshot.hash]);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.criteria.items.additionalProperties, false);
  const report = { version: 1, job, revision: snapshot.revision, snapshot: snapshot.hash, summary: 'Fixture',
    criteria: snapshot.criteria.map(({ id }, index) => ({ id, verdict: 'PASS', evidence: 'Check ' + index })),
    findings: [] };
  const raw = JSON.stringify(report);
  const validate = value => validateReview(value, job, snapshot);
  assert.ok(validate(raw).data);
  assert.match(validate('Seven checks passed.\n' + raw).error, /Malformed JSON/);
  for (const binding of [{ job: 'old-job' }, { revision: 'old-revision' }, { snapshot: 'old-hash' }])
    assert.match(validate(JSON.stringify({ ...report, ...binding })).error, /snapshot mismatch/);
  for (const criteria of [[report.criteria[0]], [report.criteria[0], report.criteria[0]],
    [{ ...report.criteria[0], id: 'foreign' }, report.criteria[1]]])
    assert.match(validate(JSON.stringify({ ...report, criteria })).error, /criterion/);
});

test('criterion IDs survive reordering, duplicate text and revision changes', () => {
  const a = reviewSnapshot('r1', 'A; B\r\nA');
  const b = reviewSnapshot('r2', ' B\nA; A ');
  assert.equal(new Set(a.criteria.map(row => row.id)).size, 3);
  assert.deepEqual(b.criteria, [a.criteria[1], a.criteria[0], a.criteria[2]]);
  assert.notEqual(a.hash, reviewSnapshot('r2', 'A; B\r\nA').hash);
  assert.deepEqual(a, reviewSnapshot('r1', 'A\nB; A'));
});

test('advisory notes require the released question and preserve binding verdicts', () => {
  const standard = reviewSnapshot('revision', 'Build;Personal visual inspection');
  const visual = reviewSnapshot('revision', 'Build;Personal visual inspection', 'Does the heading feel balanced?');
  assert.deepEqual(visual.criteria, standard.criteria);
  assert.notEqual(visual.hash, standard.hash);
  const report = {
    version: 1, job: 'job', revision: 'revision', snapshot: visual.hash, summary: 'Synthetic',
    criteria: [
      { id: visual.criteria[0].id, verdict: 'PASS', evidence: 'Build exited 0' },
      { id: visual.criteria[1].id, verdict: 'MANUAL_REQUIRED', evidence: 'Operator assesses the specified visual criterion' },
    ],
    findings: [], advisory_visual_note: 'The heading feels crowded.',
  };
  const validate = (data, snapshot) => validateReview(JSON.stringify(data), 'job', snapshot);
  assert.deepEqual(validate(report, visual).data.criteria.map(row => row.verdict), ['PASS', 'MANUAL_REQUIRED']);
  assert.equal(validate(report, visual).data.advisory_visual_note, report.advisory_visual_note);
  assert.ok(validate({ ...report, advisory_visual_note: undefined }, visual).data);
  assert.match(validate({ ...report, snapshot: standard.hash }, standard).error, /require a released/);
  assert.match(validate(report, reviewSnapshot('revision', 'Build;Personal visual inspection', 'Different question')).error, /snapshot mismatch/);
  assert.match(validate({ ...report, advisory_visual_note: { verdict: 'PASS' } }, visual).error, /Invalid advisory_visual_note/);
});

test('reject ambiguous JSON, missing or duplicate evidence, wrong binding and invalid findings', () => {
  const snapshot = reviewSnapshot('revision', 'A; B');
  const sample = {
    version: 1, job: 'job', revision: 'revision', snapshot: snapshot.hash, summary: 'Synthetic',
    criteria: snapshot.criteria.map(({ id }, index) => ({ id, verdict: 'PASS', evidence: 'Test ' + index })),
    findings: [{ severity: 'low', cause: 'Missing line', blocking: false }],
  };
  const raw = JSON.stringify(sample);
  const check = text => validateReview(text, 'job', snapshot);
  assert.deepEqual(check(raw).data.criteria.map(row => row.text), ['A', 'B']);
  for (const change of [
    data => delete data.criteria[0].evidence,
    data => data.criteria[0].evidence = '  ',
    data => data.criteria[0].evidence = ' Test 1 ',
    data => data.criteria[0].id = 'unknown',
    data => data.criteria.push(data.criteria[0]),
    data => data.criteria.pop(),
    data => data.criteria[0].verdict = 'OK',
    data => data.version++,
    data => data.job = 'other',
    data => data.revision = 'other',
    data => data.snapshot = 'other',
    data => data.candidate_tree = 'claimed',
    data => data.findings[0].severity = 'other',
    data => delete data.findings[0].blocking,
    data => data.findings[0].repairable = 'true',
    data => data.findings[0].cause = ' ',
  ]) {
    const data = structuredClone(sample);
    change(data);
    assert.ok(check(JSON.stringify(data)).error, String(change));
  }
  assert.match(check(raw.replace('"id":', '"\\u0069d":"extra","id":')).error, /Duplicate/);
  assert.match(check(raw.replace('"evidence":', '"evidence":"other","evidence":')).error, /Duplicate/);
  assert.match(check(raw + raw).error, /Malformed/);
});

test('REVIEW findings select only substantiated coding blockers for corrections', () => {
  const snapshot = reviewSnapshot('revision', 'Build;Service');
  const finding = (cause, fields) => ({ severity: 'high', blocking: true, cause, ...fields });
  const review = {
    version: 1, job: 'job', revision: 'revision', snapshot: snapshot.hash, summary: 'Synthetic',
    criteria: snapshot.criteria.map(({ id }, index) => ({ id, verdict: 'PASS', evidence: 'Test ' + index })),
    findings: [
      finding('Explicit CODE defect', { repairable: true }),
      finding('Explicit technical obstacle', { repairable: false, file: 'service.txt' }),
      finding('Legacy service witness missing', { file: 'service.txt' }),
      finding('Legacy unclassified note', {}),
      finding('Nonblocking improvement', { repairable: true, blocking: false }),
    ],
  };
  const repairable = () => repairableFindings(validateReview(JSON.stringify(review), 'job', snapshot).data).map(f => f.cause);
  assert.deepEqual(repairable(), ['Explicit CODE defect']);
  review.criteria[1].verdict = 'BLOCKED';
  assert.deepEqual(repairable(), ['Explicit CODE defect']);
});

test('bind the core test results and validate separately justified additional REVIEW tests', () => {
  const snapshot = reviewSnapshot('revision', 'Build');
  const criterion_id = snapshot.criteria[0].id;
  const core_tests = [{ id: 'T-core', criterion_id, kind: 'negative', preconditions: 'Empty fixture',
    action: 'Submit invalid input', expected_result: 'Reject it', evidence: 'Exit and persisted state' }];
  const assignment = { core_plan: { plan_hash: 'fixture', core_tests }, package_ids: [], regressions: [] };
  const report = {
    version: 1, job: 'job', revision: 'revision', snapshot: snapshot.hash, summary: 'Synthetic',
    criteria: [{ id: criterion_id, verdict: 'PASS', evidence: 'Build exited 0' }], findings: [], regressions: [],
    core_tests: [{ id: 'T-core', status: 'unavailable', evidence: 'Fixture runtime missing' }],
    additional_tests: [{ id: 'T-extra', criterion_id, reason: 'Observe behavior with a repeated submission',
      preconditions: 'Clean fixture', action: 'Submit twice', expected_result: 'Second request rejected',
      status: 'pass', evidence: 'Second request returned an error' }],
  };
  const validate = data => validateReview(JSON.stringify(data), 'job', snapshot, assignment);
  const results = applyStrictReview(validate(report).data, undefined, null, assignment);
  assert.equal(results.criteria[0].verdict, 'BLOCKED');
  assert.deepEqual(results.additional_tests, report.additional_tests);
  assert.deepEqual(assignment.core_plan.core_tests, core_tests);
  for (const change of [
    copy => { copy.core_tests = []; },
    copy => { copy.additional_tests[0].id = 'T-core'; },
    copy => { copy.additional_tests[0].criterion_id = 'unassigned'; },
    copy => { copy.additional_tests[0].work_package_id = 'unassigned'; },
    copy => { delete copy.additional_tests[0].reason; },
  ]) {
    const copy = structuredClone(report);
    change(copy);
    assert.ok(validate(copy).error);
  }
});

test('polling reuses a historical count and revalidates a changed job row', async () => {
  const criteria = 'First;Second';
  const snapshot = reviewSnapshot('revision', criteria);
  const binding = { id: 'check', candidate: 'a'.repeat(40) + ':' + 'b'.repeat(40), attempt: 1 };
  const row = { job_id: 'history', cache_key: 'history:1', review_base: 'base', binding, attempt: 2, last_attempt: 2, state: 'stale' };
  const report = { id: row.job_id, audited_verdicts: [], snapshot, criteria, review_base: 'base', result: JSON.stringify({
    version: 1, job: row.job_id, revision: snapshot.revision, snapshot: snapshot.hash, summary: 'Synthetic',
    criteria: snapshot.criteria.map(({ id }, index) => ({ id, verdict: index ? 'FAIL' : 'PASS', evidence: 'Observation ' + index })),
    findings: [],
  }) };
  let evidenceReads = 0;
  const client = { async query(statement) {
    if (!statement.includes('AS audited_verdicts')) return { rows: [row] };
    evidenceReads++;
    return { rows: [{ ...report, cache_key: row.cache_key }] };
  } };
  const current = reviewSnapshot('revision', 'Changed criteria');
  const poll = async () => (await reviewPassCounts(client, 'project', 'revision', null, current, true)).get(row.job_id);
  row.state = 'ready';
  row.attempt = row.last_attempt = 1;
  row.candidate_head = 'a'.repeat(40);
  row.candidate_tree = 'c'.repeat(40);
  assert.equal(await poll(), undefined);
  row.state = 'inspect_queued';
  row.attempt = row.last_attempt = 2;
  assert.equal(await poll(), undefined, 'an earlier attempt alone is not a verified binding');
  // Model an older verified report with matching criterion audit evidence.
  row.cache_key = 'history:verified';
  report.audited_verdicts = [Object.fromEntries(snapshot.criteria.map(({ id }, index) => [id, index ? 'FAIL' : 'PASS']))];
  for (let n = 0; n < 3; n++) assert.deepEqual(await poll(), {
    pass: { passed: 1, total: 2, historical: true },
    outcome: { failed: 1, blocked: 0, blockedReason: undefined },
  });
  assert.equal(evidenceReads, 2);
  row.cache_key = 'history:2';
  report.result = '{}';
  assert.equal(await poll(), undefined);
  assert.equal(await poll(), undefined);
  assert.equal(evidenceReads, 3);
});

test('local Responses fixture binds observations and rejects incomplete private runs', () => {
  const { privateProbe } = require('./fixtures/codex-responses.cjs');
  const { reviewPrompt } = require('../dist/review.js');
  const probe = privateProbe();
  const snapshot = reviewSnapshot('revision', 'Build\nBrowser');
  const hash = 'a'.repeat(64);
  const definition = { review_snapshot: snapshot, review_base: 'base', review_format: reviewPrompt('job') };
  const message = { content: [{ text: 'Verify SHA-256 ' + hash + ' and candidate_head:candidate_tree head:tree.\nCheckpoint definition (JSON):\n' + JSON.stringify(definition) + '\n' }] };
  const verdicts = output => validateReview(probe.report(message, output), 'job', snapshot).data.criteria.map(row => row.verdict);
  const output = ['COMPARISON_RO ' + hash + ' revision base head:tree', 'SHELL_ISOLATED', 'Private REVIEW namespaces verified', 'RUNNER_ISOLATED',
    'Offline npm install and build passed', 'Private HTTP over TCP and Unix socket passed',
    'Private PostgreSQL over TCP and Unix socket passed'].join('\n');
  assert.deepEqual(verdicts('Playwright application check passed'), ['BLOCKED', 'BLOCKED']);
  assert.deepEqual(verdicts(output.replace(hash, 'b'.repeat(64))), ['BLOCKED', 'BLOCKED']);
  assert.deepEqual(verdicts(output.replace('head:tree', 'other:tree')), ['BLOCKED', 'BLOCKED']);
  assert.deepEqual(verdicts(output), ['PASS', 'BLOCKED']);
  assert.deepEqual(verdicts(output + "\nactual: 'pending'\nexpected: 'ready'"), ['PASS', 'FAIL']);
  assert.deepEqual(verdicts(output + '\nPlaywright application check passed'), ['PASS', 'PASS']);
});

test('private Responses exchange issues the shell command and correlates its result', async t => {
  const { privateProbe, responsesFixture } = require('./fixtures/codex-responses.cjs');
  const { reviewPrompt } = require('../dist/review.js');
  const { spawnSync } = require('node:child_process');
  const probe = privateProbe();
  const provider = await responsesFixture(undefined, { privateReview: probe });
  t.after(() => provider.close());
  const snapshot = reviewSnapshot('revision', 'Build\nBrowser');
  const definition = { review_snapshot: snapshot, review_format: reviewPrompt('job') };
  const message = { role: 'user', content: [{ type: 'input_text',
    text: 'Checkpoint definition (JSON):\n' + JSON.stringify(definition) + '\n\nTask:\nPRIVATE_RUNNER_PROBE' }] };
  for (const name of ['exec_command', 'shell_command', 'shell']) {
    const exchange = async input => {
      const response = await fetch('http://127.0.0.1:' + provider.port + '/v1/responses', {
        method: 'POST', body: JSON.stringify({ tools: [{ name }], input }),
      });
      assert.equal(response.status, 200);
      const events = (await response.text()).trim().split('\n\n').map(event => JSON.parse(event.split('data: ')[1]));
      assert.deepEqual(events.map(event => event.type), ['response.created', 'response.output_item.added',
        'response.output_item.done', 'response.completed']);
      return events.at(-1).response.output[0];
    };
    const call = await exchange([message]);
    assert.equal(call.type, 'function_call');
    assert.equal(call.name, name);
    const args = JSON.parse(call.arguments);
    const script = name === 'shell' ? args.command.at(-1) : args.cmd ?? args.command;
    assert.equal(script, probe.command(provider.port));
    const mountCheck = script.split("node - <<'CHECK'\n")[1].split('\nCHECK\n')[0];
    assert.equal(spawnSync(process.execPath, ['--check'], { input: mountCheck }).status, 0);
    assert.equal(spawnSync('/bin/bash', ['-n'], { input: script }).status, 0);
    const result = await exchange([message, call, { type: 'function_call_output', call_id: call.call_id,
      output: 'Process exited with code 74\nOutput:\nSHELL_STARTED' }]);
    assert.deepEqual(probe.events.slice(-2).map(event => event.call), [call.call_id, call.call_id]);
    assert.deepEqual(validateReview(result.content[0].text, 'job', snapshot).data.criteria.map(row => row.verdict),
      ['BLOCKED', 'BLOCKED']);
  }
});

test('private probe distinguishes mount targets, shell environment and reachable provider', async t => {
  const { privateProbe, responsesFixture } = require('./fixtures/codex-responses.cjs');
  const { spawnSync } = require('node:child_process');
  const { chmodSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } = require('node:fs');
  const { join } = require('node:path');
  const root = mkdtempSync(join(require('node:os').tmpdir(), 'review-shell-'));
  const cwd = join(root, 'candidate');
  const scratch = join(root, 'scratch');
  mkdirSync(cwd);
  t.after(() => { chmodSync(cwd, 0o700); rmSync(root, { recursive: true }); });
  mkdirSync(scratch);
  writeFileSync(join(cwd, 'probe.cjs'), '');
  writeFileSync(join(scratch, 'review-test'), 'exit 99');
  const provider = await responsesFixture();
  t.after(() => provider.close());
  const script = privateProbe().command(provider.port);
  const run = (code, home = scratch) => {
    chmodSync(cwd, 0o500);
    const result = spawnSync('/bin/bash', ['-c', script], { cwd, encoding: 'utf8', timeout: 5000,
      env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: scratch, CODEX_HOME: join(scratch, 'codex') } });
    chmodSync(cwd, 0o700);
    assert.equal(result.status, code, result.stderr);
    return result.stdout;
  };
  for (const name of ['.git', '.codex']) {
    mkdirSync(join(cwd, name));
    assert.equal(run(74), 'SHELL_STARTED\n');
    rmdirSync(join(cwd, name));
  }
  assert.equal(run(75, root), 'SHELL_STARTED\n');
  // No namespace here. The real loopback provider must stop the probe before the runner.
  assert.equal(run(71), 'SHELL_STARTED\nSHELL_READY\n');
});

test('personal deferral keeps the independent manual verdict and requires a marked criterion', () => {
  const snapshot = reviewSnapshot('revision', 'Build\n[Deferrable personal] Judge the spacing');
  const manual = { id: snapshot.criteria[1].id, verdict: 'MANUAL_REQUIRED',
    evidence: 'Technical layout checks passed. The operator judges the spacing.', deferred_personal: true };
  const report = { version: 1, job: 'job', revision: 'revision', snapshot: snapshot.hash, summary: 'Synthetic', findings: [],
    criteria: [{ id: snapshot.criteria[0].id, verdict: 'PASS', evidence: 'Build exited 0' }, manual] };
  const check = () => validateReview(JSON.stringify(report), 'job', snapshot);
  assert.equal(check().data.criteria[1].verdict, 'MANUAL_REQUIRED');
  assert.equal(check().data.criteria[1].deferred_personal, true);
  report.criteria[0].deferred_personal = true;
  assert.match(check().error, /marked MANUAL_REQUIRED/);
  delete report.criteria[0].deferred_personal;
  delete manual.deferred_personal;
  manual.verdict = 'PASS';
  assert.match(check().error, /requires the operator/);
});

test('service markers survive repeated, reordered and list-prefixed legacy snapshots and cached PASS', async () => {
  const { readDefinition } = require('../dist/roadmap.js');
  const { isDeferrablePersonal, verifiedReview } = require('../dist/review.js');
  const { strictRequested, strictPairRequested } = require('../dist/strict-review.js');
  const { requireBatchEvidence } = require('../dist/provisional-development.js');
  const personal = '[Deferrable personal]';
  const single = '[M60.250]', pair = '[M60.290]';
  const proof = { id: 'git', agent_id: 'agent', base_commit: 'base' };
  const row = { id: 'check', state: 'ready', attempt: 1, base_commit: 'base', candidate_head: 'a'.repeat(40), candidate_tree: 'b'.repeat(40) };
  const scope = { targets: [{ revision: 'r', checkpoint: 'c' }] };
  for (const service of [single, pair]) {
    for (const prefix of [service, personal + ' ' + service, service + ' ' + personal,
      '- ' + personal + '\t' + personal + service, '2) ' + service + '\u00a0' + service + ' * ' + personal,
      '+ [ Deferrable  personal ] 1. ' + service, single + pair, pair + '\t' + single,
      personal + ' -' + service, '1)' + service + personal, personal + single + pair, pair + personal + single]) {
      const source = prefix + ' Test';
      const snapshot = reviewSnapshot('r', source);
      const [criterion] = snapshot.criteria;
      assert.equal(strictRequested(snapshot), true, source);
      assert.equal(strictPairRequested(snapshot), source.includes(pair), source);
      assert.equal(isDeferrablePersonal(criterion), false, source);
      // New PLAN keeps literal criterion text. Only the historical verifier
      // interprets the service markers and must still reject an unproved PASS.
      const sourceText = 'Other;\n' + source;
      assert.equal(readDefinition({ acceptance_criteria: sourceText }).acceptance_criteria, sourceText);
      assert.equal(reviewSnapshot('r',sourceText).criteria[1].text, source);

      const claim = { id: criterion.id, verdict: 'PASS', evidence: 'Model claim' };
      const result = JSON.stringify({ version: 1, job: 'job', revision: 'r', snapshot: snapshot.hash,
        summary: 'Synthetic', findings: [], criteria: [claim] });
      const stored = { snapshot, result, git_operation_id: proof.id, assigned_agent_id: proof.agent_id, review_base: 'base',
        binding: { id: row.id, attempt: 1, candidate: row.candidate_head + ':' + row.candidate_tree } };
      const checked = await verifiedReview({ query: async () => ({ rows: [stored] }) }, 'job', snapshot, proof, row, 1);
      assert.equal(checked.criteria[0].verdict, 'BLOCKED', source);
      assert.ok(checked.criteria[0].evidence.startsWith(source.includes(pair) ? 'M60.290' : 'M60.250'), source);
      assert.equal(JSON.parse(stored.result).criteria[0].verdict, 'PASS');
      assert.deepEqual(snapshot, reviewSnapshot('r', source));
      const report = { ...stored, id: 'job', cache_key: snapshot.hash, criteria: source, audited_verdicts: [],
        result_sha256: require('node:crypto').createHash('sha256').update(result).digest('hex') };
      const count = await reviewPassCounts({ query: async statement => ({ rows: [statement.includes('AS audited_verdicts') ? report :
        { ...row, ...stored, job_id: 'job', last_attempt: 1, cache_key: snapshot.hash }] }) }, 'project', 'r', null, snapshot, true);
      assert.equal(count.get('job').pass.passed, 0, source);
      assert.equal(count.get('job').outcome.blocked, 1, source);

      // Reproduce an already sealed PASS from the old verifier. Even matching
      // criterion_state, scope and snapshot cannot replace a service receipt.
      const receipt = { review: { job: 'job', attempt: 1 }, attempt: 2, hash: snapshot.hash, criteria: [{ ...criterion, ...claim }] };
      const entry = { operation: 'git', revision: 'r', position: 0, base: 'base', commit: 'commit',
        acceptance_state: 'provisional', attempt: 2, receipt };
      const previous = { operation_id: 'git', snapshot, acceptance_criteria: source,
        criterion_state: { verified: 1, verdicts: { [criterion.id]: 'PASS' } } };
      for (const complete of [false, true]) {
        await assert.rejects(requireBatchEvidence({ query: async () => ({ rows: [previous] }) },
          'run', [entry], scope, 'base', complete), /Private checkpoint evidence/, source);
      }
    }
  }
  const valid = [single + ' Candidate', pair + ' Comparison', '1. ' + personal + ' Judge spacing',
    'Mention ' + pair + ' in the guide', 'Visual check'];
  assert.doesNotThrow(() => readDefinition({ acceptance_criteria: valid.join(';') }));
  const { criteria } = reviewSnapshot('r', valid.join('\n'));
  assert.deepEqual(criteria.map(isDeferrablePersonal), [false, false, true, false, false]);
  assert.deepEqual(criteria.map(item => strictRequested({ criteria: [item] })), [true, true, false, false, false]);
});

test('M150.100 derived core plan: carried REVIEW checks stay bound, proposals never change verdicts, green CODE claims are no evidence', () => {
  const { reviewPrompt } = require('../dist/review.js');
  const { deriveCorePlan } = require('../dist/self-check.js');
  const definition = { id: 'revision', acceptance_criteria: 'Footer shows the version\nFooter text is escaped',
    practical_test: 'Open the dashboard and read the footer.' };
  const snapshot = reviewSnapshot('revision', definition.acceptance_criteria);
  const plan = deriveCorePlan(definition, snapshot);
  const [first, second] = snapshot.criteria.map(item => item.id);
  const carried = { id: 'X-quote', criterion_id: second, reason: 'Quotes broke escaping', preconditions: 'Version with quotes',
    action: 'Render the footer', expected_result: 'Quotes are escaped', source_review: 'review-1' };
  const assignment = { package_ids: [], regressions: [], core_plan: { plan_hash: plan.plan_hash, core_tests: plan.core_tests }, carried_tests: [carried] };
  const prompt = reviewPrompt('job', undefined, false, assignment);
  assert.match(prompt, /Independently execute every released core test/);
  assert.match(prompt, /Re-execute every carried_tests entry/);
  assert.match(prompt, /green CODE report is a claim, not evidence/);
  assert.match(prompt, /change_proposals.*never add criteria/s);
  assert.doesNotMatch(prompt, /include an optional regression object/, 'no package regressions without packages');
  const report = { version: 1, job: 'job', revision: 'revision', snapshot: snapshot.hash, summary: 'CODE reported all checks green.',
    criteria: snapshot.criteria.map((item, i) => ({ id: item.id, verdict: 'PASS', evidence: 'Own check ' + i })), findings: [], regressions: [],
    core_tests: plan.core_tests.map(test => ({ id: test.id, status: 'pass', evidence: 'Observed ' + test.id })),
    additional_tests: [{ ...carried, source_review: undefined, status: 'fail', evidence: 'Quote rendered raw' }],
    change_proposals: [{ title: 'Kiosk mode', reason: 'Not part of the released definition.' }] };
  delete report.additional_tests[0].source_review;
  const validate = data => validateReview(JSON.stringify(data), 'job', snapshot, assignment);
  const result = applyStrictReview(validate(report).data, undefined, null, assignment);
  assert.deepEqual(result.criteria.map(item => item.verdict), ['PASS', 'FAIL'], 'a carried failing check disproves its criterion');
  assert.equal(result.criteria.length, 2, 'a change proposal adds no criterion');
  const dropped = structuredClone(report); dropped.additional_tests = [];
  assert.match(validate(dropped).error, /Missing carried REVIEW check X-quote/);
  const moved = structuredClone(report); moved.additional_tests[0].criterion_id = first;
  assert.match(validate(moved).error, /Missing carried REVIEW check/);
  const silent = structuredClone(report); silent.criteria.push({ id: 'AC-kiosk', verdict: 'PASS', evidence: 'New requirement' });
  assert.match(validate(silent).error, /Unknown or duplicate criterion/);
  const missing = structuredClone(report); missing.core_tests.pop();
  assert.match(validate(missing).error, /core test results/);
  const failed = structuredClone(report); failed.core_tests[0].status = 'fail';
  assert.equal(applyStrictReview(validate(failed).data, undefined, null, assignment).criteria[0].verdict, 'FAIL');
});

test('M150.100 derived plan keeps MANUAL_REQUIRED for an unavailable case and still records it', () => {
  const snapshot = reviewSnapshot('revision', 'The operator approves the wording');
  const id = snapshot.criteria[0].id;
  const assignment = { package_ids: [], regressions: [], core_plan: { plan_hash: 'h', source: 'released_definition',
    core_tests: [{ id: 'CT-' + id, criterion_id: id }] } };
  const report = { version: 1, job: 'job', revision: 'revision', snapshot: snapshot.hash, summary: 'S',
    criteria: [{ id, verdict: 'MANUAL_REQUIRED', evidence: 'Needs the operator' }], findings: [],
    core_tests: [{ id: 'CT-' + id, status: 'unavailable', evidence: 'Human judgment' }] };
  const data = validateReview(JSON.stringify(report), 'job', snapshot, assignment).data;
  assert.equal(data.criteria[0].verdict, 'MANUAL_REQUIRED');
  assert.match(data.criteria[0].evidence, /CT-.* · Human judgment/);
  const released = { ...assignment, core_plan: { ...assignment.core_plan, source: undefined } };
  assert.equal(validateReview(JSON.stringify(report), 'job', snapshot, released).data.criteria[0].verdict, 'BLOCKED',
    'released M170 plans keep their existing rule');
  const failed = structuredClone(report); failed.core_tests[0].status = 'fail';
  assert.equal(validateReview(JSON.stringify(failed), 'job', snapshot, assignment).data.criteria[0].verdict, 'FAIL');
});
