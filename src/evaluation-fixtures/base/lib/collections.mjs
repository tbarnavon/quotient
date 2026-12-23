export function indexBy(items, key) {
  return new Map(items.map(item => [key(item), item]));
}

export function groupBy(items, key) {
  const groups = new Map();
  for (const item of items) {
    const id = key(item);
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}

export function compareText(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function unique(items) {
  const result = [];
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item)) continue;
    result.push(item);
    seen.add(item);
  }
  return result;
}

export function sortBy(items, ...comparators) {
  return [...items].sort((a, b) => {
    for (const compare of comparators) {
      const result = compare(a, b);
      if (result !== 0) return result;
    }
    return 0;
  });
}
