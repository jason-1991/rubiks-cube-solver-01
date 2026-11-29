// rubiks-cube-solver-01 entry: a two-phase (Kociemba) Rubik's Cube solver,
// written from the published description of the algorithm. All move tables
// and pruning tables are computed at start-up from the six face turns of
// the cube itself; nothing is loaded from disk or the network.
//
// v2: after a first two-phase solution is in hand, a branch-and-bound pass
// over total solution length (min2phase-style) enumerates phase-1 prefixes
// by increasing length cap; at every prefix that reaches the phase-2
// subgroup it reads the exact phase-2 lower bound off the pruning tables
// and, when the prefix can still beat the incumbent, runs a depth-limited
// optimal phase-2 search. Searches are bounded by deterministic node
// budgets, never by the clock, so two runs write the same bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Cubie model. Corners URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB (0..7) and
// edges UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR (0..11). A move
// number is face * 3 + power, faces U, R, F, D, L, B (0..5), power 0 a
// clockwise quarter turn, 1 a half turn, 2 a counter-clockwise quarter turn.
// ---------------------------------------------------------------------------

const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// The six clockwise quarter turns as cubie permutations / orientation deltas.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// MOVES[m] is the cubie effect of move number m (quarter turn applied
// power + 1 times).
const MOVES = [];
for (let face = 0; face < 6; face++) {
  let cur = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
  for (let power = 0; power < 3; power++) {
    cur = multiply(cur, BASIC[face]);
    MOVES.push(cur);
  }
}

function multiply(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { const f = b.cp[i]; cp[i] = a.cp[f]; co[i] = (a.co[f] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { const f = b.ep[i]; ep[i] = a.ep[f]; eo[i] = (a.eo[f] + b.eo[i]) % 2; }
  return { cp, co, ep, eo };
}

function fromFacelets(s) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    const c1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const c2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    cp[i] = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === c1 && cc[2] === c2);
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------------
// Coordinates. Phase 1: twist (corner orientation, 2187), flip (edge
// orientation, 2048), slice (which positions hold the four middle-slice
// edges FR, FL, BL, BR, 495). Phase 2: corner permutation (40320), the
// permutation of the eight U/D edges (40320) and of the four slice edges
// (24).
// ---------------------------------------------------------------------------

const Cnk = [];
for (let n = 0; n <= 12; n++) { Cnk.push([]); for (let k = 0; k <= 12; k++) Cnk[n].push(k === 0 ? 1 : n === 0 ? 0 : Cnk[n - 1][k - 1] + Cnk[n - 1][k]); }

function twistOf(co) { let t = 0; for (let i = 0; i < 7; i++) t = t * 3 + co[i]; return t; }
function flipOf(eo) { let f = 0; for (let i = 0; i < 11; i++) f = f * 2 + eo[i]; return f; }
function sliceOf(ep) {
  let s = 0;
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  for (let j = 0; j < 4; j++) s += Cnk[pos[j]][j + 1];
  return s;
}
function permRank(p) {
  let r = 0;
  for (let i = 0; i < p.length; i++) {
    let c = 0;
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) c++;
    r = r * (p.length - i) + c;
  }
  return r;
}
function permUnrank(r, n) {
  const p = [], avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = n - 1; i >= 0; i--) {
    const f = fact(i), idx = Math.floor(r / f); r -= idx * f;
    p.push(avail.splice(idx, 1)[0]);
  }
  return p;
}
function fact(n) { let f = 1; for (let i = 2; i <= n; i++) f *= i; return f; }

const GOAL_SLICE = sliceOf([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

// Move tables per coordinate, computed from representative cubie cubes.
function buildMoveTables() {
  const twistMove = new Int16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = new Array(8); let x = t, sum = 0;
    for (let i = 6; i >= 0; i--) { co[i] = x % 3; x = (x / 3) | 0; sum += co[i]; }
    co[7] = (3 - (sum % 3)) % 3;
    const cube = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co, ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: new Array(12).fill(0) };
    for (let m = 0; m < 18; m++) twistMove[t * 18 + m] = twistOf(multiply(cube, MOVES[m]).co);
  }
  const flipMove = new Int16Array(2048 * 18);
  for (let f = 0; f < 2048; f++) {
    const eo = new Array(12); let sum = 0;
    for (let i = 10; i >= 0; i--) { eo[i] = (f >> (10 - i)) & 1; sum += eo[i]; }
    eo[11] = sum % 2;
    const cube = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: new Array(8).fill(0), ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo };
    for (let m = 0; m < 18; m++) flipMove[f * 18 + m] = flipOf(multiply(cube, MOVES[m]).eo);
  }
  const sliceMove = new Int16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    // Unrank the position set of the four slice edges.
    const pos = []; let rem = s;
    for (let j = 3; j >= 0; j--) {
      let p = j;
      while (Cnk[p + 1][j + 1] <= rem) p++;
      pos.push(p); rem -= Cnk[p][j + 1];
    }
    pos.reverse();
    const ep = new Array(12).fill(-1);
    pos.forEach((p, j) => { ep[p] = 8 + j; });
    let nxt = 0;
    for (let i = 0; i < 12; i++) if (ep[i] < 0) ep[i] = nxt++;
    const cube = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: new Array(8).fill(0), ep, eo: new Array(12).fill(0) };
    for (let m = 0; m < 18; m++) sliceMove[s * 18 + m] = sliceOf(multiply(cube, MOVES[m]).ep);
  }
  const cornerPermMove = new Int32Array(40320 * 18);
  for (let c = 0; c < 40320; c++) {
    const cube = { cp: permUnrank(c, 8), co: new Array(8).fill(0), ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: new Array(12).fill(0) };
    for (let m = 0; m < 18; m++) cornerPermMove[c * 18 + m] = permRank(multiply(cube, MOVES[m]).cp);
  }
  const udEdgePermMove = new Int32Array(40320 * 18);
  for (let c = 0; c < 40320; c++) {
    const p = permUnrank(c, 8);
    const cube = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: new Array(8).fill(0), ep: [...p, 8, 9, 10, 11], eo: new Array(12).fill(0) };
    for (let m = 0; m < 18; m++) udEdgePermMove[c * 18 + m] = permRank(multiply(cube, MOVES[m]).ep.slice(0, 8));
  }
  const slicePermMove = new Int16Array(24 * 18);
  for (let c = 0; c < 24; c++) {
    const p = permUnrank(c, 4).map((v) => v + 8);
    const cube = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: new Array(8).fill(0), ep: [0, 1, 2, 3, 4, 5, 6, 7, ...p], eo: new Array(12).fill(0) };
    for (let m = 0; m < 18; m++) slicePermMove[c * 18 + m] = permRank(multiply(cube, MOVES[m]).ep.slice(8).map((v) => v - 8));
  }
  return { twistMove, flipMove, sliceMove, cornerPermMove, udEdgePermMove, slicePermMove };
}

// Breadth-first distance table over a single coordinate.
function buildPruneSingle(moveT, size, goal, moves) {
  const table = new Int8Array(size).fill(-1);
  table[goal] = 0;
  let frontier = [goal];
  let depth = 0;
  while (frontier.length > 0) {
    depth++;
    const next = [];
    for (const state of frontier) {
      for (const m of moves) {
        const ns = moveT[state * 18 + m];
        if (table[ns] === -1) { table[ns] = depth; next.push(ns); }
      }
    }
    frontier = next;
  }
  return table;
}

// Breadth-first pruning table over a pair of coordinates, with typed
// array frontiers (much faster than list-based BFS for million-state
// tables).
function buildPruneFast(moveA, sizeA, moveB, sizeB, goalA, goalB, moves) {
  const table = new Int8Array(sizeA * sizeB).fill(-1);
  const start = goalA * sizeB + goalB;
  table[start] = 0;
  let frontier = new Int32Array(sizeA * sizeB);
  let next = new Int32Array(sizeA * sizeB);
  frontier[0] = start;
  let fsize = 1;
  let depth = 0;
  while (fsize > 0) {
    depth++;
    let nsize = 0;
    for (let i = 0; i < fsize; i++) {
      const st = frontier[i];
      const a = (st / sizeB) | 0, b = st % sizeB;
      const aBase = a * 18, bBase = b * 18;
      for (const m of moves) {
        const ns = moveA[aBase + m] * sizeB + moveB[bBase + m];
        if (table[ns] === -1) { table[ns] = depth; next[nsize++] = ns; }
      }
    }
    const tmp = frontier; frontier = next; next = tmp;
    fsize = nsize;
  }
  return table;
}

// Breadth-first pruning table over a pair of coordinates.
function buildPrune(moveA, sizeA, moveB, sizeB, goalA, goalB, moves) {
  const table = new Int8Array(sizeA * sizeB).fill(-1);
  const start = goalA * sizeB + goalB;
  table[start] = 0;
  let frontier = [start];
  let depth = 0;
  while (frontier.length > 0) {
    depth++;
    const next = [];
    for (const state of frontier) {
      const a = (state / sizeB) | 0, b = state % sizeB;
      for (const m of moves) {
        const ns = moveA[a * 18 + m] * sizeB + moveB[b * 18 + m];
        if (table[ns] === -1) { table[ns] = depth; next.push(ns); }
      }
    }
    frontier = next;
  }
  return table;
}

const ALL_MOVES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
const PHASE2_MOVES = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];

let T = null; // tables
function initTables() {
  const mv = buildMoveTables();
  const pruneTwistSlice = buildPrune(mv.twistMove, 2187, mv.sliceMove, 495, 0, GOAL_SLICE, ALL_MOVES);
  const pruneFlipSlice = buildPrune(mv.flipMove, 2048, mv.sliceMove, 495, 0, GOAL_SLICE, ALL_MOVES);
  const pruneCornerSlice = buildPrune(mv.cornerPermMove, 40320, mv.slicePermMove, 24, 0, 0, PHASE2_MOVES);
  const pruneEdgeSlice = buildPrune(mv.udEdgePermMove, 40320, mv.slicePermMove, 24, 0, 0, PHASE2_MOVES);
  // Exact half-turn distance of the corner permutation alone (all 18
  // moves). Admissible for the whole remaining search from any node: the
  // rest of phase 1 plus phase 2 is an 18-move sequence that must restore
  // the corners, and each move lowers this distance by at most one, so
  // total >= depth + pruneCornerFull[cpRank] at every node.
  const pruneCornerFull = buildPruneSingle(mv.cornerPermMove, 40320, 0, ALL_MOVES);
  // Third phase-1 pair table (twist x flip): independent of the slice
  // tables, so the max of the three is a strictly stronger phase-1 bound;
  // it also bounds the whole remaining search from any node, since the
  // rest of phase 1 plus phase 2 must zero both orientations.
  const pruneTwistFlip = buildPruneFast(mv.twistMove, 2187, mv.flipMove, 2048, 0, 0, ALL_MOVES);
  // cornerPhase2Min[cp] = min over slice perms of the phase-2 distance of
  // (cp, sp): a lower bound on the phase-2 length of any subgroup state
  // with this corner permutation. cornerLip is its Lipschitz constant
  // under single moves (max over moves of the bound of the move's own
  // corner permutation). improve() combines them into a bound on the
  // total length of any completion through the current node.
  const cornerPhase2Min = new Int8Array(40320);
  for (let cp = 0; cp < 40320; cp++) {
    let mn = 127;
    for (let sp = 0; sp < 24; sp++) { const v = pruneCornerSlice[cp * 24 + sp]; if (v < mn) mn = v; }
    cornerPhase2Min[cp] = mn;
  }
  let cornerLip = 0;
  for (let m = 0; m < 18; m++) {
    const v = cornerPhase2Min[permRank(MOVES[m].cp)];
    if (v > cornerLip) cornerLip = v;
  }
  T = { ...mv, pruneTwistSlice, pruneFlipSlice, pruneCornerSlice, pruneEdgeSlice, pruneCornerFull, pruneTwistFlip, cornerPhase2Min, cornerLip };
}

// ---------------------------------------------------------------------------
// Search. Phase 1: IDA* on (twist, flip, slice). Phase 2: IDA* on
// (cornerPerm, udEdgePerm, slicePerm) with the phase-2 move subset.
// ---------------------------------------------------------------------------

function faceOf(m) { return (m / 3) | 0; }
// Moves worth trying after `last` (a move number, or -1): never the same
// face twice in a row; after a face, its opposite face may follow only if
// the face before that was not the opposite one (keeps one of each pair of
// commuting orders).
const OPPOSITE = [3, 4, 5, 0, 1, 2];
function allowedAfter(last, beforeLast, list) {
  const out = [];
  for (const m of list) {
    const f = faceOf(m);
    if (last >= 0) {
      if (f === faceOf(last)) continue;
      if (beforeLast >= 0 && f === OPPOSITE[faceOf(last)] && faceOf(beforeLast) === OPPOSITE[faceOf(last)]) continue;
    }
    out.push(m);
  }
  return out;
}

// Precomputed allowed-move lists indexed by (last+1) * 19 + (beforeLast+1)
// for the two move sets, so the DFS inner loops do no allocation.
function buildAllowed(list) {
  const table = [];
  for (let last = -1; last < 18; last++) {
    for (let before = -1; before < 18; before++) table.push(allowedAfter(last, before, list));
  }
  return table;
}
const ALLOWED1 = buildAllowed(ALL_MOVES);
const ALLOWED2 = buildAllowed(PHASE2_MOVES);
function allowedList(table, last, beforeLast) { return table[(last + 1) * 19 + (beforeLast + 1)]; }

function phase1Heuristic(twist, flip, slice) {
  const a = T.pruneTwistSlice[twist * 495 + slice];
  const b = T.pruneFlipSlice[flip * 495 + slice];
  const c = T.pruneTwistFlip[twist * 2048 + flip];
  return a > b ? (a > c ? a : c) : (b > c ? b : c);
}

function phase2Heuristic(cp, ep, sp) {
  const a = T.pruneCornerSlice[cp * 24 + sp];
  const b = T.pruneEdgeSlice[ep * 24 + sp];
  return a > b ? a : b;
}

// Merge adjacent same-face moves (R R2 -> R', R R' -> nothing, ...). The
// checker counts the written string, so every length below is the length
// after this reduction.
function simplify(moves) {
  const stack = []; // entries [face, quarterTurns mod 4 in 1..3]
  for (const m of moves) {
    const f = faceOf(m);
    const q = (m % 3) + 1 === 3 ? 3 : (m % 3) + 1; // 1=CW, 2=half, 3=CCW(as +3)
    const top = stack[stack.length - 1];
    if (top && top[0] === f) {
      const sum = (top[1] + q) % 4;
      if (sum === 0) stack.pop();
      else top[1] = sum;
    } else stack.push([f, q]);
  }
  return stack.map(([f, q]) => f * 3 + (q - 1));
}

// ---------------------------------------------------------------------------
// Phase 2 solver over coordinates, depth-limited IDA*: returns the shortest
// phase-2 move list of length <= limit, or null. Node spending is charged
// to the shared budget object {n} (decremented per node); when it runs out
// the search unwinds and null is returned.
// ---------------------------------------------------------------------------

function dfsPhase2(cp, ep, sp, depth, path, budget) {
  if (budget.n-- <= 0) return false;
  if (depth === 0) return cp === 0 && ep === 0 && sp === 0;
  const last = path.length > 0 ? path[path.length - 1] : -1;
  const beforeLast = path.length > 1 ? path[path.length - 2] : -1;
  for (const m of allowedList(ALLOWED2, last, beforeLast)) {
    const ncp = T.cornerPermMove[cp * 18 + m];
    const nep = T.udEdgePermMove[ep * 18 + m];
    const nsp = T.slicePermMove[sp * 18 + m];
    if (phase2Heuristic(ncp, nep, nsp) > depth - 1) continue;
    path.push(m);
    if (dfsPhase2(ncp, nep, nsp, depth - 1, path, budget)) return true;
    path.pop();
  }
  return false;
}

function solvePhase2Coords(cp, ep, sp, limit, budget) {
  let bound = phase2Heuristic(cp, ep, sp);
  for (; bound <= limit; bound++) {
    const path = [];
    if (dfsPhase2(cp, ep, sp, bound, path, budget)) return path;
    if (budget.n <= 0) return null;
  }
  return null;
}

function phase2CoordsOf(cube) {
  return [
    permRank(cube.cp),
    permRank(cube.ep.slice(0, 8)),
    permRank(cube.ep.slice(8).map((v) => v - 8)),
  ];
}

// ---------------------------------------------------------------------------
// First solution: plain two-phase (phase-1 IDA* by increasing depth; at the
// first subgroup states, an unbounded optimal phase 2). This is the v1
// strategy and guarantees an answer for every cube.
// ---------------------------------------------------------------------------

function dfsPhase1First(twist, flip, slice, depth, path, onGoal) {
  if (depth === 0) {
    return twist === 0 && flip === 0 && slice === GOAL_SLICE ? onGoal(path) : false;
  }
  const last = path.length > 0 ? path[path.length - 1] : -1;
  const beforeLast = path.length > 1 ? path[path.length - 2] : -1;
  for (const m of allowedList(ALLOWED1, last, beforeLast)) {
    const nt = T.twistMove[twist * 18 + m];
    const nf = T.flipMove[flip * 18 + m];
    const ns = T.sliceMove[slice * 18 + m];
    if (phase1Heuristic(nt, nf, ns) > depth - 1) continue;
    path.push(m);
    if (dfsPhase1First(nt, nf, ns, depth - 1, path, onGoal)) return true;
    path.pop();
  }
  return false;
}

function cubeIsValid(c) {
  const seen = new Set(c.cp);
  if (seen.size !== 8 || c.ep.length !== 12 || new Set(c.ep).size !== 12) return false;
  if (c.co.reduce((a, b) => a + b, 0) % 3 !== 0) return false;
  if (c.eo.reduce((a, b) => a + b, 0) % 2 !== 0) return false;
  const par = (p) => { let inv = 0; for (let i = 0; i < p.length; i++) for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) inv++; return inv % 2; };
  return par(c.cp) === par(c.ep);
}

function solveFirst(cube, maxDepth1 = 40) {
  const twist = twistOf(cube.co), flip = flipOf(cube.eo), slice = sliceOf(cube.ep);
  let depth1 = phase1Heuristic(twist, flip, slice);
  for (; depth1 <= maxDepth1; depth1++) {
    let answer = null;
    const path = [];
    dfsPhase1First(twist, flip, slice, depth1, path, (p1) => {
      let c = cube;
      for (const m of p1) c = multiply(c, MOVES[m]);
      const [cp, ep, sp] = phase2CoordsOf(c);
      const budget = { n: 2000000 };
      const p2 = solvePhase2Coords(cp, ep, sp, 30, budget);
      if (p2 !== null) { answer = [...p1, ...p2]; return true; }
      return false;
    });
    if (answer !== null) return simplify(answer);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Branch and bound over total length. For a phase-1 length cap from the
// phase-1 lower bound upward, enumerate every phase-1 path up to the cap
// (pruned by the phase-1 heuristic against the cap and by the incumbent:
// a completion must satisfy depth + h1 < best). At each path that reaches
// the subgroup, the exact phase-2 lower bound comes off the phase-2
// pruning tables; when depth + lb2 can beat the incumbent, a depth-limited
// optimal phase-2 search runs with limit best-1-depth. The cubie corner /
// edge permutations are carried along the DFS (applied / undone in place)
// so subgroup states give their phase-2 coordinates directly.
// ---------------------------------------------------------------------------

const INV_MOVE = [];
for (let f = 0; f < 6; f++) { INV_MOVE.push(f * 3 + 2, f * 3 + 1, f * 3 + 0); }

function applyPermInPlace(arr, perm) {
  const tmp = arr.slice();
  for (let i = 0; i < arr.length; i++) arr[i] = tmp[perm[i]];
}

const USE_CORNER_BOUND = process.env.RUBIKS_CB !== '0';
const USE_ORDER = process.env.RUBIKS_ORDER !== '0';

// Per-depth pools of candidate rows [h, move, twist, flip, slice] for the
// ordered phase-1 DFS; reused across all nodes at the same depth.
const ordPool = [];
for (let d = 0; d < 40; d++) {
  const arr = [];
  for (let k = 0; k < 18; k++) arr.push([0, 0, 0, 0, 0]);
  ordPool.push(arr);
}

// Phase-2 result cache, shared across caps, frames and cubes: the same
// subgroup state recurs constantly. An entry is either the exact optimal
// phase-2 move list, or a proof that no solution of length <= limit
// exists (stored as a negative limit). Contents depend only on
// deterministic searches, so runs stay byte-identical.
const phase2Cache = new Map();
function phase2CacheKey(cp, ep, sp) { return (cp * 40320 + ep) * 24 + sp; }

const P2_ATTEMPT_CAP = Number(process.env.RUBIKS_P2CAP ?? 250000);

function completePhase2(cp, ep, sp, limit, budget) {
  const key = phase2CacheKey(cp, ep, sp);
  const hit = phase2Cache.get(key);
  if (hit !== undefined) {
    if (Array.isArray(hit)) return hit.length <= limit ? hit : null;
    if (hit <= -1 && -hit - 1 >= limit) return null; // proven infeasible here
  }
  // One attempt gets its own node allowance so a single hard subgroup
  // state cannot eat the whole search budget proving a negative.
  const sub = { n: Math.min(budget.n, P2_ATTEMPT_CAP) };
  const before = sub.n;
  const p2 = solvePhase2Coords(cp, ep, sp, limit, sub);
  budget.n -= before - sub.n;
  if (p2 !== null) {
    if (phase2Cache.size > 500000) phase2Cache.clear();
    phase2Cache.set(key, p2);
    return p2;
  }
  // A null with allowance left over is a proof of infeasibility <= limit.
  if (sub.n > 0) phase2Cache.set(key, -limit - 1);
  return null;
}

// `target` is a global incumbent length from other perspectives: the
// search only accepts completions strictly shorter than both the local
// first solution and the target.
function improve(cube, best, budget, target) {
  const twist0 = twistOf(cube.co), flip0 = flipOf(cube.eo), slice0 = sliceOf(cube.ep);
  const h1root = phase1Heuristic(twist0, flip0, slice0);
  const cpRank0 = permRank(cube.cp);
  const path = [];
  let bestMoves = best;
  let bestLen = Math.min(best.length, target);

  // Edge permutation at the current path, rebuilt by replay (subgroup
  // nodes are rare next to the node count, so carrying the permutation
  // through every node is not worth its cost).
  function epAtPath() {
    const ep = cube.ep.slice();
    for (const m of path) {
      const P = MOVES[m].ep;
      const tmp = ep.slice();
      for (let i = 0; i < 12; i++) ep[i] = tmp[P[i]];
    }
    return ep;
  }

  function dfs(twist, flip, slice, cpRank, depth, cap) {
    if (budget.n <= 0) return;
    // Whole-remaining-search bounds (all admissible from any node).
    if (USE_CORNER_BOUND && depth + T.pruneCornerFull[cpRank] >= bestLen) return;
    if (depth + T.pruneTwistFlip[twist * 2048 + flip] >= bestLen) return;
    // Phase-2 corner bound: a completion reaches the subgroup at some
    // depth d' <= cap with phase-2 length >= cornerPhase2Min at that
    // point, which is at most cornerLip per move away from here, so
    // total >= cornerPhase2Min[cp] + cornerLip*depth - (cornerLip-1)*cap.
    if (T.cornerPhase2Min[cpRank] + T.cornerLip * depth - (T.cornerLip - 1) * cap >= bestLen) return;
    // Subgroup reached: try to complete within the incumbent.
    if (twist === 0 && flip === 0 && slice === GOAL_SLICE) {
      const epFull = epAtPath();
      const ep = permRank(epFull.slice(0, 8));
      const sp = permRank(epFull.slice(8).map((v) => v - 8));
      const lb2 = phase2Heuristic(cpRank, ep, sp);
      if (depth + lb2 < bestLen) {
        const p2 = completePhase2(cpRank, ep, sp, bestLen - 1 - depth, budget);
        if (p2 !== null) {
          const total = simplify([...path, ...p2]);
          if (total.length < bestLen) { bestMoves = total; bestLen = total.length; }
        }
      }
      // A phase-1 path may pass through the subgroup and leave again; the
      // enumeration continues below (longer prefixes can complete shorter).
    }
    if (depth >= cap) return;
    if (depth + phase1Heuristic(twist, flip, slice) >= bestLen) return;
    const last = path.length > 0 ? path[path.length - 1] : -1;
    const beforeLast = path.length > 1 ? path[path.length - 2] : -1;
    const cand = allowedList(ALLOWED1, last, beforeLast);
    if (USE_ORDER) {
      // Visit children in increasing phase-1 heuristic: promising
      // prefixes complete first, tightening the incumbent sooner. The
      // candidate rows live in a per-depth pool (see ordPool) so the
      // inner loop allocates nothing.
      const pool = ordPool[depth];
      let cnt = 0;
      for (const m of cand) {
        budget.n--; // the budget unit is one candidate evaluation
        const nt = T.twistMove[twist * 18 + m];
        const nf = T.flipMove[flip * 18 + m];
        const ns = T.sliceMove[slice * 18 + m];
        const h = phase1Heuristic(nt, nf, ns);
        if (h > cap - depth - 1) continue;
        const row = pool[cnt++];
        row[0] = h; row[1] = m; row[2] = nt; row[3] = nf; row[4] = ns;
      }
      // Insertion sort of pool[0..cnt) by heuristic (cnt <= 18).
      for (let i = 1; i < cnt; i++) {
        const r = pool[i];
        let j = i - 1;
        while (j >= 0 && pool[j][0] > r[0]) { pool[j + 1] = pool[j]; j--; }
        pool[j + 1] = r;
      }
      for (let i = 0; i < cnt; i++) {
        const row = pool[i];
        const ncp = T.cornerPermMove[cpRank * 18 + row[1]];
        path.push(row[1]);
        dfs(row[2], row[3], row[4], ncp, depth + 1, cap);
        path.pop();
        if (budget.n <= 0) return;
      }
    } else {
      for (const m of cand) {
        budget.n--;
        const nt = T.twistMove[twist * 18 + m];
        const nf = T.flipMove[flip * 18 + m];
        const ns = T.sliceMove[slice * 18 + m];
        if (phase1Heuristic(nt, nf, ns) > cap - depth - 1) continue;
        const ncp = T.cornerPermMove[cpRank * 18 + m];
        path.push(m);
        dfs(nt, nf, ns, ncp, depth + 1, cap);
        path.pop();
        if (budget.n <= 0) return;
      }
    }
  }

  if (process.env.RUBIKS_CAPS === '0') {
    // Single branch-and-bound pass: no re-enumeration per cap; the
    // incumbent-driven prunes do the tightening.
    dfs(twist0, flip0, slice0, cpRank0, 0, bestLen - 1);
  } else {
    for (let cap = h1root; cap < bestLen && budget.n > 0; cap++) {
      dfs(twist0, flip0, slice0, cpRank0, 0, cap);
    }
  }
  return bestMoves;
}

// ---------------------------------------------------------------------------
// Perspectives (min2phase-style): the two-phase decomposition favours the
// U/D axis; the same cube is also solved with the R/L and F/B axes as the
// phase-1 axis (whole-cube rotations of the facelet string), and each axis
// is tried on the inverse cube as well (a solution of the inverse, read
// backwards with each move inverted, solves the original). Six frames,
// one shared node budget per cube, the shortest mapped-back solution wins.
// ---------------------------------------------------------------------------

// Facelet index -> ([x,y,z] position, [x,y,z] normal), axes x=R, y=U, z=F,
// following the net layout that CORNER_FACELET / EDGE_FACELET encode.
function faceletCoords(i) {
  const f = (i / 9) | 0, r = ((i % 9) / 3) | 0, c = i % 3;
  switch (f) {
    case 0: return [[c - 1, 1, r - 1], [0, 1, 0]];        // U
    case 1: return [[1, 1 - r, 1 - c], [1, 0, 0]];        // R
    case 2: return [[c - 1, 1 - r, 1], [0, 0, 1]];        // F
    case 3: return [[c - 1, -1, 1 - r], [0, -1, 0]];      // D
    case 4: return [[-1, 1 - r, c - 1], [-1, 0, 0]];      // L
    default: return [[1 - c, 1 - r, -1], [0, 0, -1]];     // B
  }
}

// Build the facelet permutation of a whole-cube rotation given as a
// function on [x,y,z]. PERM[j] is the source index whose sticker lands at
// position j; FACEPERM[x] is the original face that lands on face x.
function buildRotation(rotFn) {
  const byKey = new Map();
  for (let i = 0; i < 54; i++) {
    const [p, n] = faceletCoords(i);
    byKey.set(p.join(',') + '|' + n.join(','), i);
  }
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    const [p, n] = faceletCoords(i);
    const rp = rotFn(p), rn = rotFn(n);
    perm[byKey.get(rp.join(',') + '|' + rn.join(','))] = i;
  }
  const facePerm = [];
  for (let x = 0; x < 6; x++) facePerm.push((perm[x * 9 + 4] / 9) | 0);
  // Rotating the stickers alone composes the state with the rotation on
  // one side, which flips edge parity and leaves an unsolvable cube. The
  // frame change is a conjugation: after rotating, rename every colour by
  // where its centre landed, so the centres are home again. ren[f] is the
  // face whose slot the centre of face f landed in.
  const ren = new Array(6);
  for (let j = 0; j < 54; j++) {
    if (perm[j] % 9 === 4) ren[(perm[j] / 9) | 0] = (j / 9) | 0;
  }
  return { perm, facePerm, ren };
}

const ROTATIONS = [
  buildRotation(([x, y, z]) => [x, y, z]),          // U/D axis
  buildRotation(([x, y, z]) => [y, -x, z]),         // R/L axis (U -> R)
  buildRotation(([x, y, z]) => [x, -z, y]),         // F/B axis (U -> F)
];

function rotateFacelets(s, perm, ren) {
  const FACE_LETTERS = 'URFDLB';
  const out = new Array(54);
  for (let j = 0; j < 54; j++) out[j] = FACE_LETTERS[ren[FACE_LETTERS.indexOf(s[perm[j]])]];
  return out.join('');
}

function invertCubie(c) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[c.cp[i]] = i; co[c.cp[i]] = (3 - c.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[c.ep[i]] = i; eo[c.ep[i]] = c.eo[i]; }
  return { cp, co, ep, eo };
}

function invertSequence(moves) {
  const out = new Array(moves.length);
  for (let i = 0; i < moves.length; i++) out[i] = INV_MOVE[moves[moves.length - 1 - i]];
  return out;
}

function mapFaces(moves, facePerm) {
  return moves.map((m) => facePerm[faceOf(m)] * 3 + (m % 3));
}

const USE_PERSP = process.env.RUBIKS_PERSP !== '0';

function solve(facelets, budgetPerCube, initialBest = null) {
  const budget = { n: budgetPerCube };
  let best = initialBest;
  const frames = [];
  for (let r = 0; r < ROTATIONS.length; r++) {
    frames.push({ rot: r, inv: false });
    frames.push({ rot: r, inv: true });
  }
  let active = USE_PERSP ? frames : [frames[0]];
  if (process.env.RUBIKS_FRAME !== undefined) active = [frames[Number(process.env.RUBIKS_FRAME)]];
  for (const frame of active) {
    const { perm, facePerm, ren } = ROTATIONS[frame.rot];
    let cubeT = fromFacelets(rotateFacelets(facelets, perm, ren));
    if (frame.inv) cubeT = invertCubie(cubeT);
    if (!cubeIsValid(cubeT)) continue; // defensive: never search a broken frame
    const first = solveFirst(cubeT, frame.rot === 0 && !frame.inv ? 1000 : 40);
    if (first === null) continue;
    // Each frame may spend up to twice its equal share of what remains.
    const framesLeft = active.length - active.indexOf(frame);
    const share = { n: Math.min(budget.n, Math.ceil((budgetPerCube / active.length) * 2)) };
    const before = share.n;
    const improved = improve(cubeT, first, share, best ? best.length : Infinity);
    budget.n -= before - share.n;
    let moves = improved;
    if (frame.inv) moves = invertSequence(moves);
    moves = simplify(mapFaces(moves, facePerm));
    if (!best || moves.length < best.length) best = moves;
    if (budget.n <= 0 && framesLeft > 1) {
      // Budget spent: still owe every later frame its (cheap) first
      // solution so no frame's candidate is ever missed entirely.
      continue;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------

const MOVE_NAMES = [];
for (let f = 0; f < 6; f++) for (let p = 0; p < 3; p++) MOVE_NAMES.push('URFDLB'[f] + ['', '2', "'"][p]);

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// Tuned on the practice set (official scorer, Node 22, single core):
// 55M candidate evaluations per cube ~= 32 s wall for the 10-cube set,
// peak RSS ~171 MB — inside the 60 s / 512 MB sandbox with margin.
// Scores converged at this level (43M and 55M give identical results).
const NODE_BUDGET_PER_CUBE = Number(process.env.RUBIKS_NODE_BUDGET ?? 55000000);
const DEBUG = process.env.RUBIKS_DEBUG === '1';

initTables();
if (DEBUG) console.error('cornerLip', T.cornerLip);
const ids = readdirSync(INPUT_DIR).sort();
const faceletSets = ids.map((id) => readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim());
// Pass 1: every cube gets the same budget. Pass 2: an extra pool goes to
// the cubes still far from the scramble bound, weighted by bestLen - 16
// (a cube at 16 cannot be far from optimal; one at 20 may be 4 away).
const B1 = Number(process.env.RUBIKS_B1 ?? NODE_BUDGET_PER_CUBE);
const EXTRA = Number(process.env.RUBIKS_EXTRA ?? 0);
const bests = faceletSets.map((f) => solve(f, B1, null));
if (EXTRA > 0) {
  const weights = bests.map((b) => Math.max(0, b.length - 16));
  const sumW = weights.reduce((a, b) => a + b, 0);
  if (sumW > 0) {
    const order = ids.map((_, i) => i).sort((a, b) => weights[b] - weights[a]);
    for (const i of order) {
      if (weights[i] === 0) continue;
      const extra = Math.floor((EXTRA * weights[i]) / sumW);
      bests[i] = solve(faceletSets[i], extra, bests[i]);
    }
  }
}
for (let i = 0; i < ids.length; i++) {
  const solution = bests[i];
  if (DEBUG) console.error(ids[i], 'len', solution.length);
  mkdirSync(join(OUTPUT_DIR, ids[i]), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, ids[i], 'solution.txt'), solution.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
}
