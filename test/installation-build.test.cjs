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
