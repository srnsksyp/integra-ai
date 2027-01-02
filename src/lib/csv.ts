export interface CsvColumn<T extends Record<string, unknown>> {
  readonly key: keyof T & string;
  readonly header: string;
}

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;

/**
 * RFC 4180 cell escaping with spreadsheet formula-injection neutralization
 * for string cells starting with `=`, `+`, `-`, `@`, tab, or carriage return.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '""';
  }

  if (value instanceof Date) {
    const iso = Number.isNaN(value.getTime()) ? "" : value.toISOString();
    return `"${iso.replace(/"/g, '""')}"`;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return '""';
    }
    const text = String(value);
    const neutralized = FORMULA_INJECTION_PREFIX.test(text) ? `'${text}` : text;
    return `"${neutralized}"`;
  }

  if (typeof value === "boolean") {
    return `"${value ? "true" : "false"}"`;
  }

  const raw = String(value);
  const neutralized = FORMULA_INJECTION_PREFIX.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

/**
 * Serializes rows into deterministic CRLF-delimited CSV output.
 * Produces header-only CSV when `rows` is empty.
 */
export function serializeCsv<T extends Record<string, unknown>>(
  columns: ReadonlyArray<CsvColumn<T>>,
  rows: ReadonlyArray<T>
): string {
  const header = columns.map((col) => escapeCsvCell(col.header)).join(",");
  const lines = rows.map((row) =>
    columns.map((col) => escapeCsvCell(row[col.key])).join(",")
  );
  return [header, ...lines].join("\r\n");
}
