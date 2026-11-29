# rubiks-cube-solver-01

A self-developed Rubik's Cube solver for the make.fun `rubiks-cube-solver-01`
harness (program/v1). Plain TypeScript, zero dependencies, runs on the
Node.js 22 type-stripping runtime exactly as the harness invokes it:

```
node /bot/main.ts
```

It reads every instance from `MAKEFUN_INPUT_DIR` (default `/input`):
`<id>/cube.txt` holds the 54 facelets in URFDLB order, and writes
`<id>/solution.txt` under `MAKEFUN_OUTPUT_DIR` (default `/output`) with the
solution as space-separated half-turn-metric move tokens.

## Algorithm (all code written from scratch for this entry)

A Kociemba-style **two-phase solver** with a bounded total-length search,
extended well beyond the textbook version:

1. **Runtime-generated tables.** All coordinate move tables (corner
   permutation, twist, flip, slice), the phase-1 pair pruning tables
   (twist×slice, flip×slice, corner×slice, edge×slice, twist×flip), the
   phase-2 tables (corner×slicePerm, edge×slicePerm) and an exact
   corner-permutation distance table are computed at startup by BFS.
   Nothing is shipped as data — the repository stays tiny and every table
   is reproducible from the move definitions.
2. **Total-length branch and bound.** Instead of "first phase-1 solution,
   then optimize", the search enumerates phase-1 prefixes by increasing
   total-length cap; for every prefix reaching G1 it runs an optimal
   phase-2 IDA\*, and keeps the shortest complete solution found within a
   deterministic candidate-evaluation budget (no wall-clock reads, so
   repeated runs are byte-identical).
3. **Six viewpoints.** Each cube is attacked from three axis orientations
   and as its own inverse (solutions mapped back through the frame),
   sharing one budget; the shortest result wins.
4. **Stronger pruning.**
   - Phase 1 is guided by the max of five pair/exact tables, with
     children visited in ascending-heuristic order from a preallocated
     per-depth pool (zero per-node allocation).
   - At each G1 state, an admissible phase-2 lower bound is formed from
     the exact corner-permutation distance combined with the twist/flip
     coordinates through precomputed Lipschitz-style maxima, so hopeless
     prefixes are cut before paying for a phase-2 search.
   - Phase-2 results (both exact solutions and proven infeasibility
     limits) are memoized across the whole run.

## Sandbox behaviour

- Deterministic: budgets are counted in candidate evaluations, never in
  time; two runs on the same input produce byte-identical output.
- Practice set (10 cubes, official scorer, Node 22, single core):
  **720,752 points**, 10/10 solved, mean solution length 18.4 moves,
  ≈32 s wall, ≈171 MB peak RSS — inside the 60 s / 1 CPU / 512 MB limits.

## License

MIT — see `LICENSE`.
