const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isolatedTestStatus } = require('../dist/codex-profiles.js');
const { enqueueJob } = require('../dist/jobs.js');

test('only an isolated CODE or REVIEW snapshot reports the unsupported stage', () => {
  for (const job_type of ['CODE', 'REVIEW']) {
    const saved = Object.freeze({ job_type, executor: 'codex', codex_profile: 'isolated-tests' });
    for (const status of ['queued', 'running', 'completed', 'failed', 'cancelled']) {
      const row = { ...saved, status, result: 'isolated tests passed' };
      assert.equal(isolatedTestStatus(row), 'blocked_unsupported');
      assert.equal(row.status, status);
    }
    assert.equal(isolatedTestStatus({ ...saved, codex_profile: 'restricted' }), null);
    assert.equal(isolatedTestStatus({ ...saved, codex_profile: null }), null);
    assert.equal(isolatedTestStatus({ ...saved, executor: 'shell' }), null);
    assert.equal(isolatedTestStatus({ ...saved, job_type: 'HELPER' }), null);
  }
});

test('job submissions cannot override the profile or request a test executor', () => {
  const id = '00000000-0000-0000-0000-000000000001';
  const base = { workspace_id: id, title: 'fixture', prompt: 'fixture', job_type: 'CODE', executor: 'codex' };
  for (const fields of [
    { codex_profile: 'isolated-tests' },
    { isolated_test_status: 'passed' },
    { test_plan: 'fixture-plan' },
    { job_type: 'TEST', executor: 'shell' },
    { job_type: 'HELPER', executor: 'isolated-tests' },
  ]) {
    assert.throws(() => enqueueJob(id, id, { ...base, ...fields }), { status: 400 });
  }
});

const { applyTestReport } = require('../dist/isolated-tests.js');

test('test reports bind approval, execution and digests before accepting a result', async () => {
  const agent = '00000000-0000-0000-0000-000000000001';
  const base = { agent_id: agent, job_id: agent, execution_id: agent, plan_version: 2 };
  const ready = { ...base, event: 'test_ready', export_digest: 'a'.repeat(64), cache_digest: 'b'.repeat(64) };
  const finished = { ...base, event: 'test_finished', reason: 'passed' };
  const makeClient = ({ owner = true, approved = true, cache = ready.cache_digest,
    cancelled = false, status = 'queued', result, exported = ready.export_digest } = {}) => {
    const updates = [];
    let locked = false;
    return {
      updates,
      async query(query, parameters) {
        if (query.includes('FOR UPDATE OF j')) {
          assert.deepEqual(parameters.slice(0, 3), [base.job_id, agent, base.execution_id]);
          return { rows: owner ? [{ status: 'running', writable: true, cancel_requested_at: cancelled, codex_time_matches: true }] : [] };
        }
        if (query.includes('schema_migrations')) return { rows: [{}] };
        if (query.includes('FROM public.isolated_test_jobs')) {
          assert.deepEqual(parameters, [base.job_id, base.plan_version]);
          return { rows: [{ status, workspace_id: agent, plan: {}, export_digest: exported, cache_digest: cache, result }] };
        }
        if (query.includes('lock_isolated_test_configuration')) {
          locked = true;
          return { rows: [{}] };
        }
        if (query.includes('FROM public.isolated_test_plans')) {
          assert.ok(locked, 'approval read must take a fresh snapshot after locking');
          assert.match(query, /newer.version > p.version/);
          assert.match(query, /w.working_directory = p.workspace_directory/);
          return { rows: approved ? [{ cache_digest: cache }] : [] };
        }
        assert.match(query, /UPDATE public\.(isolated_test_jobs|jobs)/);
        updates.push(parameters);
      },
    };
  };
  for (const [options, report, status] of [
    [{ owner: false }, ready, 404], [{ approved: false }, ready, 409],
    [{ cache: 'c'.repeat(64) }, ready, 409], [{ cancelled: true }, ready, 410],
    [{ status: 'running', exported: 'c'.repeat(64) }, ready, 409],
    [{}, finished, 409], [{}, { ...ready, command: 'arbitrary text' }, 400],
  ]) {
    const client = makeClient(options);
    await assert.rejects(applyTestReport(client, agent, report), { status });
    assert.equal(client.updates.length, 0);
  }
  const queued = makeClient();
  await applyTestReport(queued, agent, ready);
  assert.deepEqual(queued.updates, [[base.job_id, ready.export_digest, ready.cache_digest]]);
  const readyWithTiming = makeClient();
  const codexFinished = '2026-12-12T19:19:54.053Z';
  await applyTestReport(readyWithTiming, agent, { ...ready, codex_finished_at: codexFinished });
  assert.deepEqual(readyWithTiming.updates[1], [base.job_id, codexFinished]);
  const running = makeClient({ status: 'running', approved: false });
  await applyTestReport(running, agent, ready);
  assert.equal(running.updates.length, 0);
  for (const [reason, status] of Object.entries({
    passed: 'passed', cancelled: 'cancelled', timeout: 'timed_out', execution_interrupted: 'interrupted',
    isolation_unavailable: 'blocked', browser_unavailable: 'blocked', test_failed: 'failed',
  })) {
    const pending = makeClient({ status: 'running' });
    await applyTestReport(pending, agent, { ...finished, reason });
    assert.deepEqual(pending.updates, [[base.job_id, status, reason]]);
    const replay = makeClient({ status, result: { reason } });
    await applyTestReport(replay, agent, { ...finished, reason });
    assert.equal(replay.updates.length, 0);
  }
});

const { applyReport, parseReport } = require('../dist/jobs.js');
const { requireIdleDevelopment } = require('../dist/acceptance.js');
const { reviewDiagnosticsForDisplay, reviewDiagnosticsWithholdEvidence } = require('../dist/review-diagnostics.js');

test('REVIEW CLI preflight diagnostics preserve process status and export findings', () => {
  const id = '00000000-0000-0000-0000-000000000001';
  const base = {
    agent_id: id, job_id: id, execution_id: id, event: 'finished', exit_code: null,
    final_sequence: 0, stdout_truncated: false, stderr_truncated: false, failure: 'sandbox_start_failed',
    finished_at: '2026-12-12T19:19:55.688Z',
  };
  for (const [reason, status, detail] of [
    ['cli_sandbox_exit', { process_exit: 17 }, 'CLI sandbox preflight returned a nonzero exit code'],
    ['cli_sandbox_signal', { signal: 15 }, 'CLI sandbox preflight process ended on a signal'],
  ]) {
    const infrastructure = { source: 'exports', kind: 'infrastructure', reason, exit: 125, ...status };
    const integrity = { source: 'exports', kind: 'integrity', reason: 'source_event', exit: 125,
      path: 'candidate/transient.py', event: 'IN_CREATE', ...status };
    for (const entries of [[infrastructure], [integrity, infrastructure]]) {
      const { reviewDiagnostics, exitCode, failure, observation } = parseReport({ ...base, review_diagnostics: entries });
      assert.deepEqual(reviewDiagnostics, entries);
      assert.equal(exitCode, null);
      assert.equal(failure, 'sandbox_start_failed');
      assert.equal(observation, null);
      assert.equal(reviewDiagnosticsWithholdEvidence(reviewDiagnostics), entries.length === 2);
      assert.deepEqual(reviewDiagnosticsForDisplay(reviewDiagnostics).at(-1), { ...infrastructure, detail });
    }
    assert.throws(() => parseReport({ ...base, review_diagnostics: [{ ...infrastructure, stderr: 'synthetic private output' }] }),
      { status: 400, message: 'Invalid private REVIEW test diagnostics.' });
  }
});

test('parent timing covers test failure and active test blocks parent completion and acceptance', async () => {
  const agent = '00000000-0000-0000-0000-000000000001';
  const base = {
    agent_id: agent, job_id: agent, execution_id: agent, event: 'finished', exit_code: 0,
    final_sequence: 0, stdout_truncated: false, stderr_truncated: false, failure: null,
    session_id: agent, result: 'Codex completed',
    codex_finished_at: '2026-12-12T19:19:54.053Z', finished_at: '2026-12-12T19:19:55.688Z',
  };
  assert.throws(() => parseReport({ ...base, codex_finished_at: '2026-12-12T19:19:56.000Z' }), { status: 400 });
  const report = parseReport(base);
  const started = '2026-12-12T19:19:53.400Z';
  const testFinished = '2026-12-12T19:19:55.688999Z';
  const job = {
    executor: 'codex', status: 'running', started_at: new Date(started), finished_at: null,
    codex_profile: 'isolated-tests', managed_execution: true, launch_id: 'launch', live_output: true,
    output_sequence: 0, resume_session_id: null, finish_after_start: true, codex_time_valid: true,
  };
  const makeClient = testStatus => ({
    writes: [],
    async query(sql, params) {
      if (sql === 'SELECT pg_advisory_xact_lock_shared(118986014, 47)') return { rowCount: 1 };
      if (sql.includes('schema_migrations')) return { rows: params ? [{}] : [], rowCount: params ? 1 : 0 };
      if (sql.includes('FOR UPDATE')) return { rows: [job] };
      if (sql.startsWith('SELECT status, finished_at IS NOT NULL AS finished')) {
        return { rows: [{ status: testStatus, finished: testStatus !== 'running' }] };
      }
      if (sql.includes('UNION ALL')) {
        assert.match(sql, /status IN \('queued', 'running'\)/);
        return { rowCount: job.status === 'running' ? 1 : 0 };
      }
      assert.match(sql, /UPDATE public.jobs/);
      assert.match(sql, /GREATEST\(\$3::timestamptz, \(SELECT finished_at FROM public.isolated_test_jobs WHERE job_id = \$1\)\)/);
      this.writes.push(params);
      return { rowCount: 1 };
    },
  });
  const active = makeClient('running');
  await assert.rejects(applyReport(active, agent, report), { status: 409 });
  await assert.rejects(requireIdleDevelopment(active, agent), { status: 409 });
  assert.equal(active.writes.length, 0);
  const failed = makeClient('failed');
  await applyReport(failed, agent, report);
  const [[, status, reported, exit]] = failed.writes;
  assert.deepEqual([status, reported, exit], ['completed', base.finished_at, 0]);
  assert.deepEqual(failed.writes[0].slice(12), [base.codex_finished_at]);
  const finished = testFinished;
  Object.assign(job, {
    status, finish_matches: true, codex_time_matches: true, exit_code: 0, failure: null, session_id: agent,
    result: base.result, stdout_truncated: false, stderr_truncated: false,
  });
  await applyReport(failed, agent, report);
  assert.equal(failed.writes.length, 1, 'replayed parent report must be idempotent');
  await requireIdleDevelopment(failed, agent);
  const { jobDuration, jobStatusLabel } = await import('../dist/job-grid.mjs');
  assert.equal(jobStatusLabel(job, true), 'Completed · Codex succeeded');
  assert.equal(jobDuration({ started_at: started, finished_at: finished, status }), '00m 02s');
});

test('publication winning the configuration lock invalidates the queued plan, while authorized replay survives', async () => {
  const agent = '00000000-0000-0000-0000-000000000001';
  const binding = { export_digest: 'a'.repeat(64), cache_digest: 'b'.repeat(64) };
  const ready = { ...binding, agent_id: agent, job_id: agent, execution_id: agent, event: 'test_ready', plan_version: 1 };
  let releasePublication;
  let enteredLock;
  const publication = new Promise(resolve => { releasePublication = resolve; });
  const waiting = new Promise(resolve => { enteredLock = resolve; });
  let latest = 1;
  let status = 'queued';
  let reads = 0;
  const client = {
    async query(sql) {
      if (sql.includes('FOR UPDATE OF j')) return { rows: [{ status: 'running', writable: true }] };
      if (sql.includes('schema_migrations')) return { rows: [{}] };
      if (sql.includes('FROM public.isolated_test_jobs')) return { rows: [{ ...binding, status, workspace_id: agent, plan: {} }] };
      if (sql.includes('lock_isolated_test_configuration')) {
        enteredLock();
        await publication;
        return { rows: [{ id: agent }] };
      }
      assert.match(sql, /NOT EXISTS \(SELECT 1 FROM public.isolated_test_plans newer/);
      reads++;
      return { rows: latest === 1 ? [{ cache_digest: binding.cache_digest }] : [] };
    },
  };
  const result = assert.rejects(applyTestReport(client, agent, ready), { status: 409 });
  await waiting;
  assert.equal(reads, 0);
  latest = 2;
  releasePublication();
  await result;
  assert.equal(reads, 1);
  status = 'running';
  await applyTestReport(client, agent, ready);
  assert.equal(reads, 1, 'a persisted authorization must survive a later publication');
});

test('both dispatch directions apply same-agent path exclusions without filtering unrelated work', async () => {
  const { reserveJob } = require('../dist/jobs.js');
  const agent = '00000000-0000-0000-0000-000000000001';
  const tree = '/workspace/roadmapper-revision';
  const development = {
    job_type: 'CODE', definition_snapshot: { code_base: 'a'.repeat(40), code_revision: 'revision',milestone_plan:{id:'run'} },
    executor: 'codex', id: 'development', project_id: 'p1', checkpoint_revision_id: 'revision', workspace_id: 'workspace',
    git_operation_id: 'proof', working_directory: tree, codex_profile: 'restricted',
  };
  const helper = { id: 'helper', executor: 'codex', project_id: 'p2' };
  const makeClient = ({ activeDevelopment = false, activeHelper, pendingHelper, pendingDevelopment, profile = 'restricted', onUnsupported }) => ({
    async query(sql, params) {
      if (sql === 'SELECT pg_advisory_xact_lock_shared(118986014, 47)') return { rowCount: 1 };
      if (sql.includes('schema_migrations')) return { rows: [], rowCount: sql.includes('version = 16') ? 1 : 0 };
      const conflicts = locator => locator && (locator.executor === 'shell' ||
        locator.working_directory === tree || tree.startsWith(locator.working_directory + '/') ||
        locator.working_directory.startsWith(tree + '/'));
      if (sql.includes('JOIN public.git_operations g') && sql.includes('FOR UPDATE OF p,j') && !sql.includes('WITH candidate')) {
        assert.match(sql, /helper.assigned_agent_id = j.assigned_agent_id/);
        assert.match(sql, /restart_helper_conflicts\(helper.executor, helper.working_directory, j.working_directory, j.working_directory\)/);
        return { rows: pendingDevelopment && !conflicts(activeHelper) ? [{ ...development, job_id:development.id, codex_profile: profile }] : [] };
      }
      if (sql.includes('SELECT executor, assigned_agent_id AS agent_id')) return { rows: [] };
      if (sql.includes('UPDATE public.jobs SET execution_id=coalesce')) return { rows:[{...development,codex_profile:profile}] };
      if (sql.includes('WITH candidate')) {
        assert.match(sql, /development.assigned_agent_id = j.assigned_agent_id/);
        assert.match(sql, /development.status IN \('queued', 'running'\)/);
        assert.match(sql, /restart_helper_conflicts\(j.executor, j.working_directory,\s*development.working_directory, development.working_directory\)/);
        assert.equal(params[0], agent);
        return { rows: pendingHelper && !(activeDevelopment && conflicts(pendingHelper)) ? [pendingHelper] : [] };
      }
      assert.fail('Unexpected SQL: '+sql);
    },
  });
  const dispatch = async options => {
    const gate = { supported: true };
    const call = () => reserveJob(makeClient(options),agent,true,true,true,false,undefined,false,gate,true);
    const first = await call();
    if (!gate.request) return first;
    const { binding, executor, job_type, codex_profile: profile } = gate.request;
    gate.sample = { binding, executor, job_type, profile, code: 'no_profile', age_ms: 0 };
    delete gate.request;
    return call();
  };
  for (const working_directory of [tree, '/workspace', tree + '/src', '/different']) {
    const activeHelper = { ...helper, working_directory, executor: working_directory === '/different' ? 'shell' : 'codex' };
    assert.equal(await dispatch({ activeHelper, pendingDevelopment: true }), undefined);
    assert.equal(await dispatch({ activeDevelopment: true, pendingHelper: activeHelper }), undefined);
  }
  const independent = { ...helper, working_directory: tree + '-sibling' };
  assert.equal((await dispatch({ activeHelper: independent, pendingDevelopment: true })).id, development.id);
  assert.equal((await dispatch({ activeDevelopment: true, pendingHelper: independent })).id, helper.id);
  // Profile support now comes from the advertised executor matrix.
  const { matchingCapability }=require('../dist/executors.js');
  const matrix=[{executor:'codex',provider:null,roles:['CODE'],profiles:['restricted'],features:['live','fresh','cancel']}];
  const needs={job_type:'CODE',profile:'development'};
  const route={executor:'codex',provider:null};
  assert.equal(matchingCapability(matrix,route,needs),undefined);
  matrix[0].profiles.push('development');
  assert.ok(matchingCapability(matrix,route,needs));
  assert.equal((await dispatch({pendingDevelopment:true,profile:'development'})).codex_profile,'development');
});
