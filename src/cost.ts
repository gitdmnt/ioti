export function sumCosts(values: readonly (number | null | undefined)[]) {
  let known = 0;
  let knownCount = 0;
  let unknown = 0;
  for (const value of values) {
    if (value == null) unknown++;
    else { known += value; knownCount++; }
  }
  return { known, knownCount, unknown };
}

export function formatCosts(values: readonly (number | null | undefined)[], format: (amount: number) => string, unknown: string, partial: (amount: string) => string) {
  const sum = sumCosts(values);
  return sum.unknown ? (sum.knownCount ? partial(format(sum.known)) : unknown) : format(sum.known);
}
