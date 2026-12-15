const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const {
  canonicalWorkspacePath, nextWorkspacePathCheck, reportWorkspacePathCheck, waitForWorkspacePathCheck,
} = require('../dist/workspace-path-checks.js');

const paths = { working_directory: '/managed/project', repository_path: '/managed/project/repo' };
const agent = randomUUID();
const verifier = Buffer.alloc(32, 1);
const rotated = Buffer.alloc(32, 2);

test('require absolute canonical POSIX path spelling at the workspace API boundary', () => {
  for (const path of ['relative', '../relative', 'C:\\work']) {
    assert.throws(() => canonicalWorkspacePath(path, 'working directory'), /absolute path/);
  }
  for (const path of ['/managed//project', '/managed/./project', '/managed/project/../workspace', '/managed/project/']) {
    assert.throws(() => canonicalWorkspacePath(path, 'working directory'), /canonical path/);
  }
  assert.throws(() => canonicalWorkspacePath('/', 'working directory'), /filesystem root/);
  assert.throws(() => canonicalWorkspacePath('/managed/\0bad', 'repository path'), /Invalid repository path/);
  assert.equal(canonicalWorkspacePath('/managed/dir ä', 'working directory'), '/managed/dir ä');
});

test('use one fresh authenticated proof for the exact workspace paths and operation', async () => {
  const saving = waitForWorkspacePathCheck(paths, 'create', agent, verifier);
  assert.equal(nextWorkspacePathCheck(randomUUID(), verifier), undefined);
  assert.equal(nextWorkspacePathCheck(agent, rotated), undefined);
  const order = nextWorkspacePathCheck(agent, verifier);
  assert.equal(order.operation, 'create');
  assert.equal(order.working_directory, paths.working_directory);
  assert.equal(order.repository_path, paths.repository_path);
  const report = { ...order, status: 'ok' };
  assert.throws(() => reportWorkspacePathCheck(agent, verifier, { ...report, check_id: randomUUID() }), { status: 409 });
  assert.throws(() => reportWorkspacePathCheck(randomUUID(), verifier, report), { status: 409 });
  assert.throws(() => reportWorkspacePathCheck(agent, rotated, report), { status: 409 });
  reportWorkspacePathCheck(agent, verifier, report);
  assert.ok(await saving > performance.now());
  assert.throws(() => reportWorkspacePathCheck(agent, verifier, report), { status: 409 });
  assert.equal(nextWorkspacePathCheck(agent, verifier), undefined);

  for (const fields of [
    { operation: 'create' }, { working_directory: '/managed/other' },
    { repository_path: undefined }, { repository_path: paths.repository_path }, { status: 'unrecognized' },
  ]) {
    const saving = waitForWorkspacePathCheck({ ...paths, repository_path: null }, 'update', agent, verifier);
    const order = nextWorkspacePathCheck(agent, verifier);
    assert.throws(() => reportWorkspacePathCheck(agent, verifier, { ...order, status: 'ok', ...fields }), { status: 400 });
    await assert.rejects(saving, { status: 503, message: /invalid workspace path check result/ });
  }
});

test('expire missing proofs and remove cancelled checks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const undelivered = waitForWorkspacePathCheck(paths, 'update', agent, verifier);
  t.mock.timers.tick(15_000);
  await assert.rejects(undelivered, { status: 503, message: /did not take the workspace path check/ });

  const unanswered = waitForWorkspacePathCheck(paths, 'update', agent, verifier);
  const order = nextWorkspacePathCheck(agent, verifier);
  t.mock.timers.tick(15_000);
  await assert.rejects(unanswered, { status: 503, message: /No workspace path check result arrived/ });
  assert.throws(() => reportWorkspacePathCheck(agent, verifier, { ...order, status: 'ok' }), { status: 409 });

  const cancellation = new AbortController();
  const cancelled = waitForWorkspacePathCheck(paths, 'create', agent, verifier, cancellation.signal);
  cancellation.abort();
  await assert.rejects(cancelled, { status: 409, message: /cancelled/ });
  assert.equal(nextWorkspacePathCheck(agent, verifier), undefined);
});

test('explain unsupported Git metadata without allowing a save', async () => {
  const saving = waitForWorkspacePathCheck(paths, 'update', agent, verifier);
  const order = nextWorkspacePathCheck(agent, verifier);
  reportWorkspacePathCheck(agent, verifier, { ...order, status: 'repository_path_not_git' });
  await assert.rejects(saving, { status: 400, message: /supported standalone local Git checkout/ });
  assert.equal(nextWorkspacePathCheck(agent, verifier), undefined);
});
