import { ProjectError } from './projects.js';

export const packetLimit = 2 * 1024 * 1024;
export const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

type Value = string | number | boolean | null;
type Rule = { sql: string; accepts: (value: unknown) => boolean };
type Row = Record<string, Value> & { id: string };

export function invalid(message: string): never {
  throw new ProjectError(400, message);
}

export function exactObject(input: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))) {
    invalid('Invalid fields in ' + label + '.');
  }
  return input as Record<string, unknown>;
}

export function parseJson(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    invalid('Invalid JSON.');
  }
  // JSON.parse accepts duplicate members. Check keys in each object before using the result.
  const scopes: Set<string>[] = [];
  for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/gs)) {
    if (token === '{') scopes.push(new Set());
    else if (token === '}') scopes.pop();
    else if (colon) {
      const key: string = JSON.parse(quoted);
      const scope = scopes.at(-1)!;
      if (scope.has(key)) invalid('Duplicate JSON member.');
      scope.add(key);
    }
  }
  return parsed;
}

const uuid: Rule = { sql: 'uuid', accepts: value => typeof value === 'string' && uuidPattern.test(value) };
const integer: Rule = {
  sql: 'integer', accepts: value => typeof value === 'number' && Number.isInteger(value) &&
    value > 0 && value <= 2147483647,
};
const number: Rule = { ...integer, accepts: value => integer.accepts(value) && Number(value) % 10 === 0 };
const bool: Rule = { sql: 'boolean', accepts: value => typeof value === 'boolean' };
const text = (max: number, accepts: (value: string) => boolean = () => true): Rule => ({
  sql: 'text', accepts: value => typeof value === 'string' && value.isWellFormed() &&
    !value.includes('\0') && Buffer.byteLength(value) <= max && accepts(value),
});
const line = text(200, value => value !== '' && value === value.trim() && !/[\r\n]/.test(value));
const markdown = text(32 * 1024);
const optional = (rule: Rule): Rule => ({ ...rule, accepts: value => value === null || rule.accepts(value) });
const releasedAt = optional({
  sql: 'timestamptz',
  accepts: value => {
    if (typeof value !== 'string' || !/^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value;
  },
});

type Table = { table: string; rules: Record<string, Rule>; identity: string[]; timestamps?: boolean };

export const tables = {
  contexts: {
    table: 'project_contexts', rules: { id: uuid, name: line, content: text(256 * 1024) },
    identity: ['project_id'], timestamps: true,
  },
  product_versions: {
    table: 'project_versions',
    rules: { id: uuid, version: line, sequence_number: integer, description: markdown, released_at: releasedAt },
    identity: ['project_id', 'version', 'sequence_number'],
  },
  milestones: {
    table: 'milestones', rules: { id: uuid, number, title: line, description: markdown },
    identity: ['project_id'], timestamps: true,
  },
  checkpoints: {
    table: 'checkpoints', rules: { id: uuid, milestone_id: uuid, number, title: line },
    identity: ['milestone_id'], timestamps: true,
  },
  checkpoint_versions: {
    table: 'checkpoint_versions',
    rules: {
      id: uuid, checkpoint_id: uuid, project_version_id: uuid,
      status: text(11, value => ['concept', 'in_progress', 'accepted'].includes(value)),
    },
    identity: ['checkpoint_id', 'project_version_id'], timestamps: true,
  },
  revisions: {
    table: 'checkpoint_revisions',
    rules: {
      id: uuid, checkpoint_version_id: uuid, revision_number: integer, goal: markdown, initial_situation: markdown,
      scope: markdown, out_of_scope: markdown, expected_result: markdown, acceptance_criteria: markdown,
      practical_test: markdown, review_instructions: optional(markdown), revision_reason: optional(markdown),
    },
    identity: ['checkpoint_version_id', 'revision_number'], timestamps: true,
  },
} satisfies Record<string, Table>;

type Collection = keyof typeof tables;
const collections = Object.keys(tables) as Collection[];
const projectRules = { id: uuid, name: line, description: markdown, archived: bool };
const envelopeFields = ['schema_version', 'source_id', 'packet_number', 'project', ...collections];

export type ImportPacket = Record<Collection, Row[]> & {
  source_id: string;
  packet_number: number;
  project: { id: string; name: string; description: string; archived: boolean };
};

function row(input: unknown, rules: Record<string, Rule>, label: string): Row {
  const values = exactObject(input, Object.keys(rules), label);
  if (Object.entries(rules).some(([key, rule]) => !rule.accepts(values[key]))) {
    invalid('Invalid value in ' + label + '.');
  }
  return values as Row;
}

export function scopeOf(input: unknown): { sourceId: string; projectId: string } {
  const envelope = exactObject(input, envelopeFields, 'import packet');
  const project = exactObject(envelope.project, Object.keys(projectRules), 'project');
  if (!uuid.accepts(envelope.source_id) || !uuid.accepts(project.id)) invalid('Invalid import identity.');
  return { sourceId: envelope.source_id as string, projectId: project.id as string };
}

export function validatePacket(input: unknown): ImportPacket {
  const envelope = exactObject(input, envelopeFields, 'import packet');
  if (envelope.schema_version !== 1 || typeof envelope.packet_number !== 'number' ||
      !Number.isSafeInteger(envelope.packet_number) || envelope.packet_number < 1) {
    invalid('Invalid schema version or packet number.');
  }
  const ids = new Map<Collection, Set<string>>();
  const groups = {} as Record<Collection, Row[]>;
  for (const key of collections) {
    const records = envelope[key];
    if (!Array.isArray(records) || records.length > 2000) invalid('Invalid collection size.');
    groups[key] = records.map(record => row(record, tables[key].rules, key));
    const unique = new Set(groups[key].map(record => record.id));
    if (unique.size !== records.length) invalid('Duplicate ID in a collection.');
    ids.set(key, unique);
  }
  const references = [
    ['checkpoints', 'milestone_id', 'milestones'],
    ['checkpoint_versions', 'checkpoint_id', 'checkpoints'],
    ['checkpoint_versions', 'project_version_id', 'product_versions'],
    ['revisions', 'checkpoint_version_id', 'checkpoint_versions'],
  ] as const;
  for (const [child, field, parent] of references) {
    if (groups[child].some(record => !ids.get(parent)!.has(record[field] as string))) {
      invalid('Missing ancestor in the import packet.');
    }
  }
  return {
    ...groups, project: row(envelope.project, projectRules, 'project') as ImportPacket['project'],
    source_id: envelope.source_id as string, packet_number: envelope.packet_number,
  };
}

export function recordset(table: Table): string {
  return 'jsonb_to_recordset($1::jsonb) AS incoming (' +
    Object.entries(table.rules).map(([field, rule]) => field + ' ' + rule.sql).join(', ') + ')';
}
