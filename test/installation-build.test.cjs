const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { readInstallationBuild } = require('../src/installation-build.ts');
const { escapeHtml, installationVersionMarkup } = require('../src/html.ts');

test('use packaged metadata without falling back to package.json or inventing a build date', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'roadmapper-build-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  writeFileSync(join(directory, 'package.json'), '{"version":"1.0.0"}');
  const metadata = join(directory, 'release-build.json');

  assert.equal(readInstallationBuild(directory), undefined);
  writeFileSync(metadata, '{invalid JSON');
  assert.equal(readInstallationBuild(directory), undefined);
  writeFileSync(metadata, '{"version":"<script>","buildId":"0123456789abcdef"}');
  assert.equal(readInstallationBuild(directory), undefined);

  const first = { version: '1.0.0-rc.1', buildId: '0123456789abcdef' };
  const builtAt = '2026-12-12T12:00:00.000Z';
  writeFileSync(metadata, JSON.stringify({ ...first, builtAt }));
  assert.deepEqual(readInstallationBuild(directory), { label: '1.0.0-rc.1 · 0123456789abcdef', buildId: first.buildId, builtAt });

  writeFileSync(metadata, JSON.stringify({ ...first, buildId: '9876543210abcdef', builtAt: 'fake' }));
  assert.deepEqual(readInstallationBuild(directory), { label: '1.0.0-rc.1 · 9876543210abcdef', buildId: '9876543210abcdef' });

  const base = { label: first.version + ' · ' + first.buildId, buildId: first.buildId };
  const optional = { commit: 'abcde'.repeat(8), builtAt, installedCheckpoint: 'M60.90' };
  for (const [extra, expected] of [
    [{}, {}], [optional, optional],
    [{ ...optional, tree: 'f'.repeat(40) }, { ...optional, tree: 'f'.repeat(40) }],
    [{ tree: 'f'.repeat(40) }, {}], [{ ...optional, tree:'not-an-oid' }, optional],
    [{ commit: 'abc1234', installedCheckpoint: '<img>', builtAt: '2026' }, {}],
    [{ commit: optional.commit, unrelated: 'ignored' }, { commit: optional.commit }],
  ]) {
    writeFileSync(metadata, JSON.stringify({ ...first, ...extra }));
    assert.deepEqual(readInstallationBuild(directory), { ...base, ...expected });
  }
});

test('escape instance names for text and double-quoted attributes', () => {
  assert.equal(escapeHtml(`<script>&"'`), '&lt;script&gt;&amp;&quot;&#39;');
});

test('render the shared header version with escaped text and optional metadata', () => {
  assert.equal(installationVersionMarkup(), '<span id="installation-version">Version unavailable</span>');
  assert.equal(installationVersionMarkup({ label: '1.0.0 & <build>', builtAt: '2026-12-12T12:00:00.000Z' }),
    '<span id="installation-version" title="Built 2026-12-12T12:00:00.000Z">1.0.0 &amp; &lt;build&gt;</span>');
});

test('reject a mismatched release, partial schema or modified V4 installation', t => {
  const { cpSync, mkdirSync, symlinkSync, readdirSync } = require('node:fs');
  const { checkReleaseFiles, checkInstalledRelease, freshInstallationOnly } = require('../src/installation-build.ts');
  const root = mkdtempSync(join(tmpdir(), 'roadmapper-release-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const files = 'ansible/roles/roadmapper_install/files';
  mkdirSync(join(root, files), { recursive: true });
  for (const name of ['package.json', 'package-lock.json', 'migrations', files + '/schema-076.sha256'])
    cpSync(join(__dirname, '..', name), join(root, name), { recursive: true });
  checkReleaseFiles(root);
  assert.equal(freshInstallationOnly(root), false);
  mkdirSync(join(root, 'config'));
  const profile = join(root, 'config/installation.json');
  const fresh = { version: '4.0.0', schema: 76, mode: 'fresh' };
  for (const change of [{ mode: 'existing' }, { schema: 75 }, { version: '4.0.1' }, { extra: true }]) {
    writeFileSync(profile, JSON.stringify({ ...fresh, ...change }));
    assert.throws(() => checkInstalledRelease(root), /profile/);
  }
  writeFileSync(profile, JSON.stringify(fresh));
  assert.equal(freshInstallationOnly(root), true);
  rmSync(profile);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/node'), '');
  assert.throws(() => checkInstalledRelease(root), /profile/);
  writeFileSync(profile, JSON.stringify(fresh));
  const metadata = (version, schema) => writeFileSync(join(root, 'release-build.json'),
    JSON.stringify({ version, schema, buildId: '0123456789abcdef' }));
  for (const [version, schema] of [['4.0.0', 75], ['4.0.0', 77], ['4.0.0', '076'], ['4.0.0', undefined]]) {
    metadata(version, schema);
    assert.equal(readInstallationBuild(root), undefined);
    assert.throws(() => checkInstalledRelease(root), /metadata/);
  }
  metadata('4.0.1', 76);
  assert.throws(() => checkInstalledRelease(root), /metadata/);
  metadata('4.0.0', 76);
  checkInstalledRelease(root);
  writeFileSync(join(root, 'package.json'), '{"version":"4.0.1"}');
  assert.throws(() => checkInstalledRelease(root), /version/);
  cpSync(join(__dirname, '..', 'package.json'), join(root, 'package.json'));
  const name = readdirSync(join(root, 'migrations')).find(n => n.startsWith('076_'));
  const last = join(root, 'migrations', name);
  writeFileSync(last, '-- modified');
  assert.throws(() => checkInstalledRelease(root), /integrity/);
  rmSync(last);
  assert.throws(() => checkInstalledRelease(root), /complete/);
  symlinkSync(join(__dirname, '..', 'migrations', name), last);
  assert.throws(() => checkInstalledRelease(root), /regular SQL/);
});
