import { parseGridFilter, type DataGridColumn, type GridQuery, type GridSort } from '@brosoft/ui/grid';

export function readPreference(key: string): string | null {
  try {
    return localStorage.getItem('roadmapper:' + key);
  } catch {
    return null;
  }
}

export function writePreference(key: string, value: string): void {
  try {
    localStorage.setItem('roadmapper:' + key, value);
  } catch {
    // Keep the current view usable when browser storage is unavailable.
  }
}

function readGridData(key: string) {
  const raw = readPreference(key);
  if (raw && raw.length <= 65536) {
    try { return JSON.parse(raw); } catch { /* Ignore malformed browser data. */ }
  }
}

// Clean both grids at authenticated startup, even if their tabs stay closed.
export function cleanSharedGridFilters(): void {
  for (const name of ['jobs', 'sample']) {
    const key = 'grid:' + name + ':v1';
    const saved = readGridData(key);
    if (Array.isArray(saved?.sort)) {
      if (Object.hasOwn(saved, 'filters')) writePreference(key, JSON.stringify({ sort: saved.sort }));
    } else {
      try { localStorage.removeItem('roadmapper:' + key); } catch { /* Storage unavailable. */ }
    }
  }
}

type GridScope = { name: 'sample' } | { name: 'jobs'; projectId: string };

// Both grids use text filters. Validate the raw input without invoking the Jobs
// title parser, which deliberately accepts invalid drafts during live updates.
export function gridPreferences<Row>(scope: GridScope, columns: DataGridColumn<Row>[],
  inputs: () => Readonly<Record<string, string>>) {
  const { name } = scope;
  const sortKey = 'grid:' + name + ':v1';
  // Every authenticated session belongs to operator_credentials(singleton = true).
  const filterKey = 'grid-filters:v1:operator:singleton:' +
    (scope.name === 'jobs' ? 'project:' + scope.projectId : 'global') + ':' + name;
  const initialSort: GridSort[] = [];
  const initialFilters: Record<string, string> = {};
  const filterColumns = columns.filter(column => column.filterable !== false);
  function valid(column: DataGridColumn<Row>, value: unknown): value is string {
    return typeof value === 'string' && value.length <= 2048 &&
      parseGridFilter({ key: column.key, caption: column.caption }, value).ok;
  }
  const saved = readGridData(sortKey);
  if (Array.isArray(saved?.sort)) {
    for (const item of saved.sort) {
      if (columns.some(column => column.key === item?.key && column.sortable !== false) &&
          (item.direction === 'asc' || item.direction === 'desc') &&
          !initialSort.some(sort => sort.key === item.key)) {
        initialSort.push({ key: item.key, direction: item.direction });
      }
    }
  }
  const savedFilters = readGridData(filterKey);
  for (const column of filterColumns) {
    const value = savedFilters?.[column.key];
    if (value && valid(column, value)) initialFilters[column.key] = value;
  }
  const filters = { ...initialFilters };
  let previousSort = JSON.stringify(initialSort);
  let previousFilters = JSON.stringify(filters);
  return {
    columnWidthStorageKey: 'roadmapper:' + name,
    initialSort, initialFilters,
    onQueryChange({ sort }: GridQuery) {
      const current = inputs();
      for (const column of filterColumns) {
        const value = current[column.key];
        if (!value?.trim() || value.length > 2048) delete filters[column.key];
        else if (valid(column, value)) filters[column.key] = value;
      }
      const nextSort = JSON.stringify(sort);
      const nextFilters = JSON.stringify(filters);
      if (nextSort !== previousSort) writePreference(sortKey, JSON.stringify({ sort }));
      if (nextFilters !== previousFilters) writePreference(filterKey, nextFilters);
      previousSort = nextSort;
      previousFilters = nextFilters;
    },
  };
}
