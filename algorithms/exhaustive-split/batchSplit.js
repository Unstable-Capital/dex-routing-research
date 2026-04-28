export function* batchSplit(total, slots) {
  if (slots === 1) {
    yield [total];
    return;
  }
  for (let units = 0; units <= total; units++) {
    for (const suffix of batchSplit(total - units, slots - 1)) {
      yield [units, ...suffix];
    }
  }
}
