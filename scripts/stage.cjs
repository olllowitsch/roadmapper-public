const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { basename, dirname, join, resolve } = require('node:path');
const { version } = require('../package.json');
const dist = process.env.ROADMAP_INSTALL_DIST ?? join(__dirname, '..', 'dist');
const { agentArchiveName } = require(join(dist, 'agent-download.js'));
const { checkReleaseFiles, freshInstallationOnly, releaseSchema } = require(join(dist, 'installation-build.js'));
const installBuild = process.env.ROADMAP_INSTALL_BUILD === '1';

if (process.argv.length !== 3) {
  console.error('Usage: npm run stage -- <existing release parent directory>');
  process.exit(1);
}

if (installBuild && !freshInstallationOnly(join(__dirname, '..'))) {
  throw new Error('Installation packages require the public source export.');
}
const release = resolve(process.argv[2], version);
mkdirSync(release, { mode: 0o700 });
try {
  cpSync(dist, join(release, 'dist'), { recursive: true });
  for (const entry of ['config', 'public', 'vendor', 'migrations', 'package.json', 'package-lock.json', 'README.md', 'LICENSE', 'THIRD-PARTY.md', 'NPM-NOTICES.txt', 'agent/NOTICES.txt']) {
    cpSync(join(__dirname, '..', entry), join(release, entry), { recursive: true });
  }
  for (const entry of require('./stage-files.json')) {
    mkdirSync(join(release, dirname(entry)), { recursive: true });
    cpSync(join(__dirname, '..', entry), join(release, entry));
  }
  cpSync(join(__dirname, '..', 'ansible'), join(release, 'ansible'), {
    recursive: true,
    filter: path => !/^(?:__pycache__|.*\.pyc|.*\.retry|recovery\.py|recovery\.yml|recovery-local\.sh)$/.test(basename(path)),
  });
  checkReleaseFiles(release);
  mkdirSync(join(release, 'bin'));
  const source = join(__dirname, '..');
  const go = { cwd: join(source, 'agent'), env: { ...process.env, CGO_ENABLED: '0' } };
  const buildAgent = (output, env) => execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags', '-X main.version=' + version, '-o', output, '.'],
    { ...go, env, stdio: 'inherit' });
  const localAgent = join(release, 'bin', 'roadmapper-agent');
  buildAgent(localAgent, go.env);

  const downloads = join(release, 'downloads');
  mkdirSync(downloads);
  const target = execFileSync('go', ['env', 'GOOS', 'GOARCH', 'GOAMD64'], go).toString().trim().split(/\s+/);
  const packageBuild = join(release, 'agent-package-build');
  let agentDirectory = dirname(localAgent);
  if (target.join('/') !== 'linux/amd64/v1') {
    mkdirSync(packageBuild);
    buildAgent(join(packageBuild, 'roadmapper-agent'), { ...go.env, GOOS: 'linux', GOARCH: 'amd64', GOAMD64: 'v1' });
    agentDirectory = packageBuild;
  }
  const archiveName = agentArchiveName(version);
  const archive = join(downloads, archiveName);
  execFileSync('tar', ['--format=ustar', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
    '--mode=u=rwX,go=rX', '-czf', archive,
    '-C', agentDirectory, 'roadmapper-agent',
    '-C', join(source, 'config'), 'roadmapper-agent.service',
    '-C', join(source, 'scripts'), 'install-agent.sh']);
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  writeFileSync(archive + '.sha256', `${digest}  ${archiveName}\n`);
  if (agentDirectory === packageBuild) rmSync(packageBuild, { recursive: true });
  execFileSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: release,
    stdio: 'inherit',
  });
  let identity;
  if (installBuild) {
    cpSync(process.execPath, join(release, 'bin', 'node'), { dereference: true });
    cpSync(process.env.ROADMAP_NODE_LICENSE, join(release, 'docs', 'NODE-LICENSE.txt'), { dereference: true });
    const hash = createHash('sha256');
    const hashFiles = (directory, prefix = '') => {
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : Number(a.name > b.name))) {
        const path = join(directory, entry.name);
        const relative = prefix + entry.name;
        if (entry.isDirectory()) hashFiles(path, relative + '/');
        else if (entry.isFile()) hash.update(relative + '\0').update(createHash('sha256').update(readFileSync(path)).digest());
      }
    };
    hashFiles(release);
    identity = hash.digest('hex').slice(0, 16);
  }
  // Keep the build identity in the staged tree so it travels with the verified archive.
  writeFileSync(join(release, 'release-build.json'), JSON.stringify({
    version,
    schema: releaseSchema,
    buildId: identity ?? randomBytes(8).toString('hex'),
    ...(!installBuild && { builtAt: new Date().toISOString() }),
  }, null, 2) + '\n', { flag: 'wx' });
} catch (error) {
  rmSync(release, { recursive: true, force: true });
  throw error;
}
console.log(release);
