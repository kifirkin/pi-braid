/**
 * dead-code-census state: the single mutable container the census stages
 * fill. `createState` builds one instance at the entry; every stage receives
 * that object and mutates it through `addEdge` and `recordInto`, so the edge
 * graph, the unresolved-edge list, the recovery counters, the import maps
 * and the symbol findings have exactly one home.
 */

export function createState() {
  return {
    edges: new Map(), // file -> Set<file>
    unresolvedDynamic: [], // { from, snippet, recoveredAs }
    recovery: {
      import: 0,
      dynamicLiteral: 0,
      distPathRun: 0,
      pathLiteral: 0,
    },
    prodImports: new Map(), // file -> Set(name | "*")
    harnessImports: new Map(),
    deadExports: [], // export keyword sits on a symbol nothing imports, used in-file
    deadSymbols: [], // symbol referenced nowhere at all
    publicUncalled: [], // declared package API with no internal caller
    testHooks: [], // exported, imported only by a test/script harness
  };
}

export function addEdge(state, from, to) {
  if (!from || !to || from === to) return;
  if (!state.edges.has(from)) state.edges.set(from, new Set());
  state.edges.get(from).add(to);
}

export const recordInto = (map, file, name) => {
  if (!file) return;
  if (!map.has(file)) map.set(file, new Set());
  map.get(file).add(name);
};
