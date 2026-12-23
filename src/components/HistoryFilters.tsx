import type { ClipboardHistoryFilters as ClipboardHistoryFilterValues } from '../main/clipboard/clipboard-types';

interface HistoryFiltersProps {
  filters: ClipboardHistoryFilterValues;
  onChange: (filters: ClipboardHistoryFilterValues) => void;
}

function HistoryFilters({ filters, onChange }: HistoryFiltersProps) {
  const update = <Key extends keyof ClipboardHistoryFilterValues>(
    key: Key,
    value: ClipboardHistoryFilterValues[Key],
  ) => {
    onChange({ ...filters, [key]: value });
  };

  return (
    <section className="history-filters" aria-label="Clipboard history filters">
      <label className="search-field">
        <span>Search text</span>
        <input
          type="search"
          maxLength={500}
          placeholder="Find copied text"
          value={filters.query}
          onChange={(event) => update('query', event.currentTarget.value)}
        />
      </label>
      <label>
        <span>Type</span>
        <select
          value={filters.type}
          onChange={(event) => {
            const { value } = event.currentTarget;
            if (value === 'all' || value === 'text' || value === 'image') {
              update('type', value);
            }
          }}
        >
          <option value="all">All items</option>
          <option value="text">Text</option>
          <option value="image">Images</option>
        </select>
      </label>
      <label>
        <span>From</span>
        <input
          type="date"
          value={filters.fromDate}
          onChange={(event) => update('fromDate', event.currentTarget.value)}
        />
      </label>
      <label>
        <span>To</span>
        <input
          type="date"
          value={filters.toDate}
          onChange={(event) => update('toDate', event.currentTarget.value)}
        />
      </label>
    </section>
  );
}

export default HistoryFilters;
