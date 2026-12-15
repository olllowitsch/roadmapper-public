'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const { promisify } = require('node:util');

const execute = promisify(execFile);
const [mode, browser, ...hostNamespaces] = process.argv.slice(2);
const pgBin = '/usr/lib/postgresql/16/bin/';
const pgPort = 55432;
const sockets = '/scratch/socket';
const unixPath = sockets + '/fixture.sock';
const project = '/scratch/project';
const pgData = '/scratch/postgres';

function run(file, args, options = {}) {
  return execute(file, args, { timeout: 90_000, maxBuffer: 8 * 1024 * 1024, ...options });
}

function npm(args, cwd, options = {}) {
  return run('/usr/bin/npm', [...args, '--ignore-scripts', '--no-audit', '--no-fund',
    '--userconfig=/scratch/npm-user', '--globalconfig=/scratch/npm-global', '--cache=/scratch/cache'], { cwd, ...options });
}

function listen(server, options) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options, resolve);
  });
}

function exchange(options) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(options);
    socket.setEncoding('utf8');
    socket.setTimeout(3000, () => socket.destroy(new Error('socket timed out')));
    socket.once('data', data => { socket.destroy(); resolve(data); });
    socket.once('error', reject);
  });
}

async function selfTestNpm(url, requestCount) {
  await fs.writeFile(project + '/package.json', JSON.stringify({ name: 'profile-test', version: '1.0.0' }));
  const dep = url + '/fixture-dependency-1.0.0.tgz';
  await npm(['install', '--package-lock-only', '--save-exact', dep], project);
  await fs.rm('/scratch/cache/_cacache', { recursive: true, force: true });
  const count = requestCount();
  await npm(['ci', '--prefer-online'], project);
  assert.ok(requestCount() > count, 'npm ci must fetch from the private HTTP fixture');
  await npm(['ci', '--offline'], project);
  const pkg = JSON.parse(await fs.readFile(project + '/node_modules/fixture-dependency/package.json', 'utf8'));
  assert.equal(pkg.version, '1.0.0');
  console.log('npm lockfile, HTTP package fetch and offline npm ci verified');
}

async function browserTest(url) {
  const { chromium } = require('/browser/playwright-core');
  const instance = await chromium.launch({ executablePath: '/browser/chromium', chromiumSandbox: true });
  try {
    const page = await instance.newPage();
    await page.goto(url);
    assert.equal(await page.locator('#result').textContent(), 'JavaScript executed');
    console.log('Sandboxed Chromium verified private HTTP and JavaScript');
  } finally {
    await instance.close();
  }
}

async function writableCopy(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const path = directory + '/' + entry.name;
    if (entry.isDirectory()) await writableCopy(path);
    else await fs.chmod(path, 0o600);
  }
}

let managedFailure = 1;

async function main() {
  process.umask(0o077);
  for (const dir of [process.env.HOME, process.env.TMPDIR, sockets, project]) await fs.mkdir(dir, { mode: 0o700 });
  await fs.writeFile('/scratch/npm-user', '');
  await fs.writeFile('/scratch/npm-global', '');
  // The host-side runner exposes only the inputs, runtime and private scratch.
  for (const path of ['/srv', '/home', '/run/credentials', '/var/lib/roadmapper-agent', '/etc/shadow']) {
    await assert.rejects(fs.access(path), { code: 'ENOENT' });
  }
  const mounts = (await fs.readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n')
    .map(line => line.split(' '));
  const readOnly = ['/', '/usr/bin', '/usr/lib', '/usr/share'];
  if (mode !== 'self-test') readOnly.push('/input/source', '/input/cache');
  if (browser === 'yes') readOnly.push('/browser/chromium', '/browser/locales', '/browser/playwright-core');
  for (const mount of readOnly) {
    assert.ok(mounts.some(fields => fields[4] === mount && fields[5].split(',').includes('ro')),
      'Expected read-only mount ' + mount);
  }
  assert.ok(mounts.some(fields => fields[4] === '/scratch' && fields[fields.indexOf('-') + 1] === 'tmpfs'));
  assert.equal(process.getuid() === 0, false);
  const status = await fs.readFile('/proc/self/status', 'utf8');
  const namespaces = ['user', 'pid', 'mnt', 'net', 'ipc', 'uts'];
  assert.equal(hostNamespaces.length, namespaces.length);
  for (const [index, namespace] of namespaces.entries()) {
    assert.match(hostNamespaces[index], /^[a-z]+:\[\d+\]$/);
    assert.notEqual(await fs.readlink('/proc/self/ns/' + namespace), hostNamespaces[index]);
  }
  assert.match(status, /^CapEff:\s+0+$/m);
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  assert.ok(!process.env.CREDENTIALS_DIRECTORY && !process.env.OPENAI_API_KEY);
  await assert.rejects(exchange({ host: '192.0.2.1', port: 80 }), { code: 'ENETUNREACH' });
  console.log('Private network, no host workspace or credential mounts, and no effective capabilities verified');

  let tarball;
  if (mode === 'self-test') {
    await fs.mkdir('/scratch/dependency');
    await fs.writeFile('/scratch/dependency/package.json', JSON.stringify({ name: 'fixture-dependency', version: '1.0.0' }));
    await npm(['pack', '--pack-destination=/scratch'], '/scratch/dependency');
    tarball = await fs.readFile('/scratch/fixture-dependency-1.0.0.tgz');
  } else {
    await fs.cp('/input/source', project, { recursive: true });
    await fs.cp('/input/cache', '/scratch/cache/_cacache', { recursive: true });
    if (mode === 'managed') {
      await writableCopy(project);
      await writableCopy('/scratch/cache/_cacache');
    }
  }

  let requests = 0;
  const web = http.createServer((request, response) => {
    if (tarball && request.url === '/fixture-dependency-1.0.0.tgz') {
      requests++;
      response.end(tarball);
    } else if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end('<p id="result">Initial</p><script>document.getElementById("result").textContent="JavaScript executed"</script>');
    } else {
      response.writeHead(404).end();
    }
  });
  const unix = net.createServer(socket => socket.end('private Unix socket'));
  let pgStarted = false;
  try {
    await listen(web, { host: '127.0.0.1', port: 0 });
    await listen(unix, { path: unixPath });
    const url = 'http://127.0.0.1:' + web.address().port;
    assert.ok((await (await fetch(url)).text()).includes('id="result"'));
    assert.equal(await exchange({ path: unixPath }), 'private Unix socket');
    console.log('Private HTTP over TCP and Unix socket verified');
    if (mode === 'self-test') await selfTestNpm(url, () => requests);

    await run(pgBin + 'initdb', ['-D', pgData, '--no-locale', '--encoding=UTF8', '--auth=trust', '-U', 'profile_test']);
    await run(pgBin + 'pg_ctl', ['-D', pgData, '-l', '/scratch/postgres.log', '-w', '-t', '15', 'start',
      '-o', `-h 127.0.0.1 -k ${sockets} -p ${pgPort} -c unix_socket_permissions=0700`]);
    pgStarted = true;
    const pgEnv = { ...process.env, PGHOST: sockets, PGPORT: String(pgPort), PGUSER: 'profile_test', PGDATABASE: 'postgres' };
    for (const host of [sockets, '127.0.0.1']) {
      const result = await run(pgBin + 'psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', 'SELECT 42'],
        { env: { ...pgEnv, PGHOST: host } });
      assert.equal(result.stdout.trim(), '42');
    }
    console.log('Private PostgreSQL verified over Unix socket and TCP');
    if (browser === 'yes') {
      managedFailure = 44;
      await browserTest(url);
    }
    else console.log('Browser omitted by operator');

    if (mode === 'project' || mode === 'managed') {
      managedFailure = 45;
      const env = { ...pgEnv, ROADMAP_TEST_HTTP_URL: url, ROADMAP_TEST_UNIX_SOCKET: unixPath };
      if (browser === 'yes') env.ROADMAP_TEST_CHROMIUM = '/browser/chromium';
      await npm(['ci', '--offline'], project, { env });
      managedFailure = 43;
      // npm test explicitly runs the exported test script. ignore-scripts skips
      // implicit lifecycle hooks and still permits this named invocation.
      const result = mode === 'managed'
        ? await run('/usr/bin/node', ['roadmapper-test.cjs'], { cwd: project, env })
        : await npm(['test'], project, { env });
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
    }
  } finally {
    unix.close();
    web.close();
    if (pgStarted) await run(pgBin + 'pg_ctl', ['-D', pgData, '-w', '-t', '10', 'stop', '-m', 'fast']);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = mode === 'managed' ? managedFailure : 1;
});
