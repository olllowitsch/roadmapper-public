const { once } = require('node:events');
const { createServer } = require('node:http');

function responsesConfig(port) {
  return `model = "gpt-5.4"
model_provider = "fixture"
[model_providers.fixture]
name = "Synthetic fixture"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
requires_openai_auth = false
`;
}

async function responsesFixture(worktree, { unauthorized = false, beforeResponse, privateReview } = {}) {
  let requests = 0;
  let continuedWithHistory = false;
  let restartHadHistory = false;
  const server = createServer(async (req, res) => {
    if (unauthorized) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"message":"Synthetic authentication failure"}}');
      return;
    }
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const body = JSON.parse(Buffer.concat(buffers));
    const names = body.tools.map(x => x.name);
    const name = names.find(name => ['exec_command', 'shell_command', 'shell'].includes(name));
    const userMessages = body.input.filter(item => item.role === 'user');
    const prompt = JSON.stringify(userMessages.at(-1));
    const probes = {
      ...(privateReview && { PRIVATE_RUNNER_PROBE: privateReview.command(server.address().port) }),
      PARENT_PROBE: 'printf workspace-write > candidate.txt; if (printf invalid > ../repo/forbidden) 2>/dev/null; then echo OUTSIDE_WRITE; exit 78; fi; test ! -r ../repo/tracked; echo WORKTREE_ONLY',
      RESTART_PROBE: 'test ! -e candidate.txt; test "$(cat tracked)" = "main content"; echo RESTART_CLEAN',
      RESUME_PROBE: 'test "$(cat candidate.txt)" = workspace-write; echo CONTINUED_CANDIDATE',
      FRESH_PROBE: 'test "$(cat candidate.txt)" = workspace-write; echo FRESH_CANDIDATE',
      REVIEW_PROBE: 'test "$(cat candidate.txt)" = workspace-write; if (printf invalid > candidate.txt) 2>/dev/null; then echo REVIEW_WROTE; exit 78; fi; echo REVIEW_READ_ONLY',
    };
    const probe = Object.keys(probes).find(marker => prompt?.includes(marker));
    if (!name || !probe || req.url !== '/v1/responses' || requests >= 20) {
      res.writeHead(400).end();
      return;
    }
    const request = ++requests;
    await beforeResponse?.(probe, request);
    if (probe === 'RESUME_PROBE' && userMessages.slice(0, -1).some(item => JSON.stringify(item).includes('PARENT_PROBE'))) {
      continuedWithHistory = true;
    }
    if (probe === 'RESTART_PROBE') restartHadHistory ||= userMessages.slice(0, -1)
      .some(item => /PARENT_PROBE|RESUME_PROBE|FRESH_PROBE|REVIEW_PROBE/.test(JSON.stringify(item)));
    const directory = typeof worktree === 'function' ? worktree() : worktree;
    const command = probes[probe];
    const args = probe === 'PRIVATE_RUNNER_PROBE' ? {
      exec_command: { cmd: command, login: false, yield_time_ms: 90000 },
      shell_command: { command, login: false, timeout_ms: 90000 },
      shell: { command: ['/bin/bash', '-eu', '-c', command], timeout_ms: 90000 },
    }[name] : { exec_command: { cmd: '/bin/sh -eu -c ' + JSON.stringify(command), workdir: directory },
      shell_command: { command: '/bin/sh -eu -c ' + JSON.stringify(command), workdir: directory },
      shell: { command: ['/bin/sh', '-eu', '-c', command], workdir: directory } }[name];
    const toolOutput = body.input.slice(body.input.lastIndexOf(userMessages.at(-1)) + 1)
      .find(item => item.type === 'function_call_output');
    const hasOutput = Boolean(toolOutput);
    if (probe === 'PRIVATE_RUNNER_PROBE') {
      privateReview.events.push({ request, tool: name, phase: hasOutput ? 'output' : 'call',
        call: toolOutput?.call_id ?? 'call_' + request });
    }
    const output = hasOutput ? { type: 'message', id: 'msg_' + request, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', annotations: [], text: probe === 'PRIVATE_RUNNER_PROBE'
        ? privateReview.report(userMessages.at(-1), toolOutput.output) : 'Synthetic probe complete.' }] } :
      { type: 'function_call', id: 'fc_' + request, call_id: 'call_' + request, status: 'completed', name, arguments: JSON.stringify(args) };
    const id = 'resp_' + request;
    const response = { id, object: 'response', status: 'completed', model: 'gpt-5.4', output: [output],
      usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    send('response.created', { response: { ...response, output: [], status: 'in_progress' } });
    send('response.output_item.added', { output_index: 0, item: output });
    send('response.output_item.done', { output_index: 0, item: output });
    send('response.completed', { response });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    get requests() { return requests; },
    get restartHadHistory() { return restartHadHistory; },
    get continuedWithHistory() { return continuedWithHistory; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

// The real CLI gets one deterministic tool call from a local Responses server.
// No model credentials. Both sandboxes must be unable to reach that server.
function privateProbe() {
  const unreachable = port => `node -e 'const s = require("net").connect(${port}, "127.0.0.1");
s.on("connect", () => process.exit(71));
s.on("error", e => process.exit(["EACCES","EPERM","ECONNREFUSED","ENETUNREACH"].includes(e.code) ? 0 : 72));
s.setTimeout(3000, () => process.exit(73))'`;
  const hold = `export PATH=/usr/lib/postgresql/16/bin:$PATH
mkdir dist
exec 9>dist/runner.lock
flock -x 9
initdb -D /tmp/db -A trust -U probe --no-locale
pg_ctl -D /tmp/db -l /tmp/db.log -w -o "-h 127.0.0.1 -k /tmp -p 55439 -c dynamic_shared_memory_type=mmap" start
test "$(psql -h /tmp -p 55439 -U probe -d postgres -XAtc 'SELECT 42')" = 42
touch dist/db-ready
exec sleep 75`;
  const fixture = {
    cancel: false, events: [],
    command: port => `set -eu
echo SHELL_STARTED
test -r . && test ! -w . && test -f probe.cjs && test ! -e .git && test ! -e .codex || exit 74
test -r "$TMPDIR/review-test" && test -w "$TMPDIR" && test "$HOME" = "$TMPDIR" && test "$CODEX_HOME" = "$TMPDIR/codex" || exit 75
echo SHELL_READY
${unreachable(port)}
echo SHELL_ISOLATED
node - <<'CHECK'
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.deepEqual(fs.readdirSync('..').sort(), ['base', 'candidate', 'comparison.json']);
const path = '../comparison.json';
const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
const id = fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8').match(/^mnt_id:\\s+(\\d+)$/m)[1];
const mount = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\\n').find(row => row.startsWith(id + ' '));
assert.ok(mount.split(' ')[5].split(',').includes('ro'));
assert.throws(() => fs.openSync(path, 'r+'), { code: /^(EROFS|EACCES|EPERM)$/ });
assert.throws(() => fs.fchmodSync(fd, 0o600), { code: /^(EROFS|EACCES|EPERM)$/ });
const bytes = fs.readFileSync(fd);
const m = JSON.parse(bytes);
assert.equal(m.version, 1);
console.log('COMPARISON_RO', require('node:crypto').createHash('sha256').update(bytes).digest('hex'),
  m.revision, m.base_commit, m.candidate_head + ':' + m.candidate_tree);
CHECK
bash "$TMPDIR/review-test" <<'TEST'
set -eu
test "$PWD" = /candidate && test ! -e ../comparison.json && test ! -e comparison.json && test -w . && test -f probe.cjs && test ! -e .git && test ! -e .codex || exit 76
${unreachable(port)}
echo RUNNER_ISOLATED
${fixture.cancel ? hold : 'ROADMAP_REVIEW_OFFLINE=1 node probe.cjs'}
TEST`,
    report(message, output) {
      const text = message.content.map(item => item.text).join('\n');
      const definition = JSON.parse(text.split('Checkpoint definition (JSON):\n')[1].split('\n')[0]);
      const snapshot = definition.review_snapshot;
      const template = JSON.parse(definition.review_format.split('\n').slice(1).join('\n').split('\nInclude')[0]);
      const observed = Array.isArray(output) ? output.map(item => item.text).join('\n') : String(output);
      const hash = text.match(/Verify SHA-256 ([a-f0-9]{64}) /)?.[1];
      const comparison = observed.match(/^COMPARISON_RO ([a-f0-9]{64}) (\S+) (\S+) (\S+)$/m);
      const bound = comparison && comparison[1] === hash && comparison[2] === snapshot.revision &&
        comparison[3] === definition.review_base && text.includes('candidate_head:candidate_tree ' + comparison[4] + '.');
      const built = bound && ['SHELL_ISOLATED', 'Private REVIEW namespaces verified', 'RUNNER_ISOLATED',
        'Offline npm install and build passed', 'Private HTTP over TCP and Unix socket passed',
        'Private PostgreSQL over TCP and Unix socket passed'].every(line => observed.includes(line));
      const ready = observed.includes('Playwright application check passed');
      const pending = observed.includes("actual: 'pending'") && observed.includes("expected: 'ready'");
      return JSON.stringify({ ...template, revision: snapshot.revision, snapshot: snapshot.hash,
        summary: 'Local Responses fixture', findings: [], criteria: [
          { id: snapshot.criteria[0].id, verdict: built ? 'PASS' : 'BLOCKED',
            evidence: built ? 'Private build, HTTP and PostgreSQL passed' : 'Missing private runner evidence' },
          { id: snapshot.criteria[1].id, verdict: built && ready ? 'PASS' : built && pending ? 'FAIL' : 'BLOCKED',
            evidence: ready ? 'Chromium showed ready' : pending ? 'Chromium showed pending' : 'No browser observation' },
        ], ...require('../core-results.cjs').coreResults(definition) });
    },
  };
  return fixture;
}

module.exports = { privateProbe, responsesConfig, responsesFixture };
