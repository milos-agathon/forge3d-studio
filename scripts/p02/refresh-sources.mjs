// Match the whole multiset before changing any recorded source or digest.
export function refreshSources(previous, found) {
  const remaining = [...found.modules];
  if (remaining.length !== previous.modules.length) {
    throw Error(`Expected ${previous.modules.length} modules, captured ${remaining.length}`);
  }
  const normalize = code => code.replace(/\r\n/g, "\n");
  const matches = previous.modules.map((module, index) => {
    const source = normalize(module.code);
    const slot = remaining.findIndex(entry => normalize(entry.code) === source);
    if (slot < 0) throw Error(`Unmatched shader module ${index} (${module.label})`);
    return remaining.splice(slot, 1)[0];
  });
  const updated = [];
  for (const [index, module] of previous.modules.entries()) {
    if (matches[index].code !== module.code) {
      module.code = matches[index].code;
      updated.push([index, module.label]);
    }
  }
  return updated;
}
