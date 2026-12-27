#!/usr/bin/env node
const { createHash } = require('node:crypto');
const { readFileSync, statSync } = require('node:fs');
const { request } = require('node:https');

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const path = '/api/import/readonly';
const packetLimit = 2 * 1024 * 1024;
const statuses = { Concept: 'concept', 'In Progress': 'in_progress', Accepted: 'accepted' };
const validRoadmapNumber = number => Number.isInteger(number) && number > 0 && number <= 2147483647;

function stableId(projectId, key) {
  // UUID v8: project-scoped SHA-256, with RFC variant and version bits set.
  const hash = createHash('sha256').update('brosoft-roadmapper:v1:' + projectId + ':' + key).digest();
  hash[6] = (hash[6] & 15) | 128;
  hash[8] = (hash[8] & 63) | 128;
  const hex = hash.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function labelFields(body) {
  const matches = [...body.matchAll(/^- \*\*([^*\n]+):\*\*[ \t]*/gm)];
  const fields = new Map();
  for (const [index, match] of matches.entries()) {
    if (fields.has(match[1])) throw new Error('Doppelte Feldbezeichnung in einem Checkpoint.');
    fields.set(match[1], body.slice(match.index + match[0].length, matches[index + 1]?.index).trim());
  }
  return fields;
}

function exportRoadmap(markdown, sourceId, projectId, packetNumber) {
  if (!uuid.test(sourceId) || !uuid.test(projectId)) throw new Error('Quelle und Projekt benötigen kanonische UUIDs.');
  if (!Number.isSafeInteger(packetNumber) || packetNumber < 1) throw new Error('Ungültige Paketnummer.');
  const document = markdown.replaceAll('\r\n', '\n');
  const title = /^# ([^\n]+)\n/.exec(document);
  const headings = [...document.matchAll(/^(#{2,3}) ([^\n]+)$/gm)];
  if (!title || !headings.length) throw new Error('Unbekanntes ROADMAP.md-Format.');

  const packet = {
    schema_version: 1, source_id: sourceId, packet_number: packetNumber,
    project: { id: projectId, name: title[1].trim(), description: document.slice(title[0].length, headings[0].index).trim(), archived: false },
    contexts: [], product_versions: [], milestones: [], checkpoints: [], checkpoint_versions: [], revisions: [],
  };
  const id = key => stableId(projectId, key);
  const seen = new Set();
  const versions = new Set();
  let milestone;
  for (const [index, heading] of headings.entries()) {
    const [, level, headingText] = heading;
    const body = document.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim();
    if (level === '##') {
      const match = /^M(\d+) – (.+)$/.exec(headingText);
      milestone = undefined;
      if (!match) {
        if (/^M[+-]?\d/.test(headingText)) throw new Error('Ungültige Meilenstein-Überschrift.');
        continue;
      }
      const number = Number(match[1]);
      if (!validRoadmapNumber(number) || seen.has('M' + number)) throw new Error('Ungültige Meilenstein-Nummer.');
      seen.add('M' + number);
      milestone = { id: id('milestone/' + number), number, title: match[2].trim(), description: body };
      packet.milestones.push(milestone);
      continue;
    }

    const match = /^M(\d+)\.(\d+) – (.+)$/.exec(headingText);
    if (!match || !milestone || Number(match[1]) !== milestone.number) throw new Error('Ungültige Checkpoint-Überschrift.');
    const number = Number(match[2]);
    const key = milestone.number + '/' + number;
    if (!validRoadmapNumber(number) || seen.has(key)) throw new Error('Ungültige Checkpoint-Nummer.');
    seen.add(key);
    const fields = labelFields(body);
    const status = /^(Concept|In Progress|Accepted) · Version (\d+\.\d+) · Revision 1$/.exec(fields.get('Status') ?? '');
    if (!status) throw new Error('Der Export benötigt expliziten Status, Produktversion und Revision 1.');
    const [, statusLabel, version] = status;
    versions.add(version);
    const checkpointId = id('checkpoint/' + key);
    const assignmentId = id('assignment/' + key + '/' + version);
    packet.checkpoints.push({ id: checkpointId, milestone_id: milestone.id, number, title: match[3].trim() });
    packet.checkpoint_versions.push({
      id: assignmentId, checkpoint_id: checkpointId, project_version_id: id('product/' + version), status: statuses[statusLabel],
    });
    packet.revisions.push({
      id: id('revision/' + key + '/' + version + '/1'), checkpoint_version_id: assignmentId, revision_number: 1,
      goal: fields.get('Ziel') ?? fields.get('Ziel und Umfang') ?? '',
      initial_situation: fields.get('Ausgangssituation') ?? '', scope: fields.get('Umfang') ?? fields.get('Ziel und Umfang') ?? '',
      out_of_scope: fields.get('Abgrenzung') ?? '', expected_result: fields.get('Erwartetes Ergebnis') ?? '',
      acceptance_criteria: fields.get('Abnahmekriterien') ?? '', practical_test: fields.get('Persönlicher Praxistest') ?? '',
      review_instructions: fields.get('Review-Stichpunkte') ?? fields.get('Optionale Review-Punkte') ?? null, revision_reason: null,
    });
  }
  if (!packet.checkpoints.length) throw new Error('Keine Checkpoints in ROADMAP.md gefunden.');
  const ordered = [...versions].sort((a, b) => {
    const [majorA, minorA] = a.split('.').map(Number);
    const [majorB, minorB] = b.split('.').map(Number);
    return majorA - majorB || minorA - minorB;
  });
  packet.product_versions = ordered.map((version, index) => ({
    id: id('product/' + version), version, sequence_number: index + 1, description: '', released_at: null,
  }));
  return packet;
}

function submit(origin, payload, token, ca) {
  return new Promise((resolve, reject) => {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || origin !== url.origin) {
      reject(new Error('Der Import benötigt einen kanonischen HTTPS-Origin.'));
      return;
    }
    const req = request(new URL(path, url), {
      method: 'POST', ca, rejectUnauthorized: true,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': payload.length },
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 1024) response.destroy(new Error('Antwort überschreitet das Limit.'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error('Import abgewiesen, HTTP ' + response.statusCode + '.'));
          return;
        }
        try {
          const { result, packet_number } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!['applied', 'replayed'].includes(result) || !Number.isSafeInteger(packet_number) || packet_number < 1) throw new Error();
          resolve({ result, packet_number });
        } catch {
          reject(new Error('Ungültige Importantwort.'));
        }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('Zeitlimit für den Import erreicht.')), 20_000);
    req.once('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(payload);
  });
}

async function main(args) {
  const [command, ...options] = args;
  if (command === 'export' && options.length === 4 && /^[1-9]\d*$/.test(options[3])) {
    const [file, source, project, sequence] = options;
    if (statSync(file).size > packetLimit) throw new Error('ROADMAP.md überschreitet das Limit.');
    const markdown = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
    const payload = JSON.stringify(exportRoadmap(markdown, source, project, Number(sequence))) + '\n';
    if (Buffer.byteLength(payload) > packetLimit) throw new Error('Exportiertes Paket überschreitet 2 MiB.');
    process.stdout.write(payload);
    return;
  }
  if (command === 'send' && (options.length === 3 || options.length === 4)) {
    const [origin, file, tokenFile, caFile] = options;
    const secret = statSync(tokenFile);
    if (!secret.isFile() || secret.size > 64 || (secret.mode & 0o077) !== 0) {
      throw new Error('Token-Datei muss privat sein.');
    }
    const token = readFileSync(tokenFile, 'utf8').trim();
    if (!/^[\w-]{43}$/.test(token)) throw new Error('Ungültiges Token-Format.');
    if (statSync(file).size > packetLimit) throw new Error('Paket überschreitet 2 MiB.');
    const result = await submit(origin, readFileSync(file), token, caFile ? readFileSync(caFile) : undefined);
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  throw new Error('Aufruf\n  export ROADMAP.md QUELLE_UUID PROJEKT_UUID PAKETNUMMER\n  send HTTPS_ORIGIN PAKETDATEI TOKEN_DATEI [CA_DATEI]');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    // OS errors can include local paths. Never emit request headers or payloads.
    console.error(error.code ? 'Datei- oder Verbindungsfehler.' : error.message);
    process.exitCode = 1;
  });
}

module.exports = { exportRoadmap };
