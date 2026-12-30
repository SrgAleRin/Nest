/** The first `maxRows` rows, and whether the input had more. A negative or fractional limit is 0. */
export function sliceRows<T>(rows: T[], maxRows: number): { rows: T[]; truncated: boolean } {
  const limit = Number.isInteger(maxRows) && maxRows > 0 ? maxRows : 0;
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}
