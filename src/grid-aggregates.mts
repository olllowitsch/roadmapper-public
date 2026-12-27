import { DataGrid as BrosoftGrid, type DataGridOptions, type GridResult } from '@brosoft/ui/grid';
import { readPreference, writePreference } from './ui-storage.mjs';

export const operations = ['SUM', 'AVG', 'MIN', 'MAX', 'COUNT'] as const;
type Operation = typeof operations[number];
type Measurement = { value: bigint | null; partial?: boolean; live?: boolean; notApplicable?: boolean };
type Ratio = { numerator: bigint; denominator: bigint };

export interface AggregateColumn<Row> {
  initial: Operation;
  choices?: readonly Operation[];
  read: (row: Row, now: number) => Measurement;
  format?: (value: Ratio, locale?: string) => string;
  unit?: string;
  missingText?: string;
}

export function aggregate<Row>(rows: readonly Row[], column: AggregateColumn<Row>, op: Operation, now: number) {
  let known = 0, partial = 0, live = 0, notApplicable = 0;
  let sum = 0n, min: bigint | null = null, max: bigint | null = null;
  for (const row of rows) {
    const sample = column.read(row, now);
    if (sample.notApplicable) { notApplicable++; continue; }
    if (sample.partial) partial++;
    if (sample.value === null) continue;
    const value = sample.value;
    known++;
    if (sample.live) live++;
    sum += value;
    if (min === null || value < min) min = value;
    if (max === null || value > max) max = value;
  }
  const numerator = op === 'COUNT' ? BigInt(known) : !known ? null : op === 'MIN' ? min : op === 'MAX' ? max : sum;
  const value = numerator === null ? null : { numerator, denominator: op === 'AVG' ? BigInt(known) : 1n };
  return { value, known, partial, live, notApplicable, unknown: rows.length - known - notApplicable };
}

// Half-up rounding on the exact ratio, including scaled units and averages above 2^53.
export function formatRatio(value: Ratio, locale?: string, scale = 1n, digits = 2, minimumDigits = 0) {
  const magnitude = value.numerator < 0n ? -value.numerator : value.numerator;
  const divisor = value.denominator * scale;
  const rounded = (2n * magnitude * 10n ** BigInt(digits) + divisor) / (2n * divisor);
  const decimal = (value.numerator < 0n ? '-' : '') + rounded + 'e-' + digits;
  return new Intl.NumberFormat(locale, { minimumFractionDigits: minimumDigits, maximumFractionDigits: digits }).format(decimal as `${number}`);
}

type Options<Row, Meta> = DataGridOptions<Row, Meta> & {
  target: HTMLElement;
  aggregates?: Readonly<Record<string, AggregateColumn<Row>>>;
  aggregatePreference?: string;
  compactSums?: boolean;
};

// Extend the shared Grid at its public result/render hooks. A native tfoot uses its colgroup
// and scroll container, including support columns, resizing and column reordering.
export class DataGrid<Row, Meta = undefined> extends BrosoftGrid<Row, Meta> {
  private snapshot?: GridResult<Row, Meta>;
  private readonly config: Options<Row, Meta>;
  private readonly choices = new Map<string, Operation>();
  private readonly liveColumns = new Set<string>();

  constructor(options: Options<Row, Meta>) {
    super({ ...options,
      onLoad: result => { this.snapshot = result; options.onLoad?.(result); },
      onRender: () => { this.paintFooter(); options.onRender?.(); },
    });
    this.config = options;
    if (options.compactSums) return;
    for (const [key, column] of Object.entries(options.aggregates ?? {})) {
      const saved = options.aggregatePreference && readPreference(this.preferenceKey(key));
      const available = column.choices ?? operations;
      this.choices.set(key, available.find(op => op === saved) ?? column.initial);
    }
  }

  private preferenceKey(key: string) { return 'grid-aggregate:v1:' + this.config.aggregatePreference + ':' + key; }

  tickAggregates() { if (this.liveColumns.size) this.paintFooter(true); }

  private paintFooter(tick = false) {
    const { aggregates, target, locale, compactSums } = this.config;
    if (!aggregates) return;
    const table = target.querySelector<HTMLTableElement>(':scope > .dg > .dg-scroll > table');
    const headers = table?.tHead?.rows[0];
    if (!table || !headers) return;
    const keys = Array.from(headers.cells, cell => cell.dataset.key ?? '');
    if (!tick) this.liveColumns.clear();
    if (!this.snapshot || !keys.some(key => Object.hasOwn(aggregates, key))) {
      table.deleteTFoot();
      return;
    }
    const foot = table.createTFoot();
    foot.className = 'grid-aggregates';
    let row = foot.rows[0];
    if (!row || row.cells.length !== keys.length || keys.some((key, i) => row.cells[i].dataset.key !== key)) {
      foot.replaceChildren();
      row = foot.insertRow();
      for (const key of keys) {
        const cell = row.insertCell();
        cell.dataset.key = key;
        const column = aggregates[key];
        if (!column) continue;
        if (compactSums) {
          cell.append(document.createElement('div'));
          continue;
        }
        const select = document.createElement('select');
        select.setAttribute('aria-label', this.config.columns.find(c => c.key === key)!.caption + ' aggregate');
        for (const op of column.choices ?? operations) select.add(new Option(op, op));
        select.value = this.choices.get(key)!;
        select.addEventListener('change', () => {
          this.choices.set(key, select.value as Operation);
          if (this.config.aggregatePreference) writePreference(this.preferenceKey(key), select.value);
          this.paintFooter();
        });
        cell.append(select, document.createElement('div'), document.createElement('small'));
      }
    }
    const { matchingRows, rows, totalRows, cursorPage } = this.snapshot;
    const population = matchingRows ?? rows;
    const limited = !matchingRows && (Boolean(cursorPage) || rows.length < totalRows);
    const now = Date.now();
    const number = new Intl.NumberFormat(locale);
    for (const cell of row.cells) {
      const key = cell.dataset.key!;
      const column = aggregates[key];
      if (!column || (tick && !this.liveColumns.has(key))) continue;
      const op = compactSums ? 'SUM' : this.choices.get(key)!;
      const { value, known, partial, live, unknown, notApplicable } = aggregate(population, column, op, now);
      if (live) this.liveColumns.add(key);
      const text = !value ? column.missingText ?? '–' : op === 'COUNT' ? number.format(value.numerator)
        : column.format ? column.format(value, locale) : formatRatio(value, locale);
      const scope = !limited ? 'matching rows' : cursorPage ? 'current page'
        : 'current page of ' + number.format(totalRows) + ' matching rows';
      const coverage = number.format(known) + '/' + number.format(population.length);
      const note = [limited && 'page', partial && 'partial', live && 'live'].filter(Boolean).join(' ');
      const detail = [op + ' · ' + coverage + ' measured (' + scope + ')',
        value && op !== 'COUNT' && number.format(value.numerator) +
          (value.denominator > 1n ? ' / ' + number.format(value.denominator) : '') + ' ' + (column.unit ?? ''),
        partial && number.format(partial) + ' partial', live && number.format(live) + ' running', unknown && number.format(unknown) + ' unknown',
        notApplicable && number.format(notApplicable) + ' N/A'].filter(Boolean).join(' · ');
      cell.title = detail;
      if (compactSums) {
        const output = cell.firstElementChild!;
        const sum = 'Σ: ' + text;
        if (output.textContent !== sum) output.textContent = sum;
        continue;
      }
      const summary = coverage + (note ? ' ' + note : '');
      const [select, output, count] = cell.children;
      if (count.textContent !== summary) count.textContent = summary;
      if (output.textContent !== text) output.textContent = text;
      select.setAttribute('aria-description', text + ' · ' + detail);
    }
  }
}
