// Nested JSON -> dotted-column CSV, tuned for least CPU.
//
// Shape of the run:
//   1. JSON.parse the whole input (the native parser beats any scanner).
//   2. Walk every row once, following a trie of key paths. Each trie node
//      remembers the column index for its dotted name, so repeated shapes
//      never rebuild or re-hash a dotted string; only a first-seen path
//      pays for building its name and registering the column. A dotted key
//      ("a.b") and the nested path a->b land on the same column because
//      registration goes through one name->index table.
//   3. Leaves are converted to their final CSV cell text during the walk
//      (quoting included), and stored per row as parallel index/cell
//      lists, in walk order.
//   4. Column names sort with JavaScript's default string order; each
//      provisional index gets its final rank. Rows are then emitted either
//      dense (fill a cells array, join) when the table is narrow, or by
//      sorting packed (rank, position) integers and filling the gaps with
//      prebuilt comma runs when the table is wide and rows are sparse.
//      Output accumulates as pieces and is joined once at the end.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const inDir = process.env.MAKEFUN_INPUT_DIR || process.env.INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || process.env.OUTPUT_DIR || '/output';

let inputName = '';
for (const name of readdirSync(inDir)) {
  if (name.endsWith('.in')) { inputName = name; break; }
  if (inputName === '') inputName = name;
}
const stem = inputName.endsWith('.in') ? inputName.slice(0, -3) : inputName;

const rows = JSON.parse(readFileSync(inDir + '/' + inputName, 'utf8'));

// Quote exactly when a field holds a comma, a double quote, LF or CR;
// double any inner quotes. One regex scan decides.
const NEEDS_QUOTES = /[,"\n\r]/;
function csvField(text) {
  return NEEDS_QUOTES.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

// Column registry: dotted name -> provisional index, first-seen order.
const columnNames = [];
const columnIndex = Object.create(null);

// Per-row leaf storage: parallel lists of provisional column index and
// finished cell text.
const rowCells = new Array(rows.length);
const rowColumns = new Array(rows.length);
let cellsHere = null;
let columnsHere = null;

// Trie node: { kids: null-prototype map key -> node, col: index or -1,
//              path: dotted name of this node }
const root = { kids: null, col: -1, path: '' };

function flatten(object, node) {
  let kids = node.kids;
  if (kids === null) kids = node.kids = Object.create(null);
  const keys = Object.keys(object);
  for (let k = 0; k < keys.length; k++) {
    const key = keys[k];
    let child = kids[key];
    if (child === undefined) {
      child = { kids: null, col: -1, path: node.path === '' ? key : node.path + '.' + key };
      kids[key] = child;
    }
    const value = object[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flatten(value, child); // plain object: its fields become columns
      continue;
    }
    if (child.col < 0) {
      let index = columnIndex[child.path];
      if (index === undefined) {
        index = columnNames.length;
        columnIndex[child.path] = index;
        columnNames.push(child.path);
      }
      child.col = index;
    }
    const kind = typeof value;
    let cell;
    if (kind === 'string') cell = value === '' ? '' : csvField(value);
    else if (kind === 'number') cell = String(value); // same text as JSON.stringify
    else if (kind === 'boolean') cell = value ? 'true' : 'false';
    else if (value === null) cell = '';
    else if (value.length === 0) cell = '[]'; // empty array: no quoting scan
    else cell = csvField(JSON.stringify(value)); // array: compact JSON text
    columnsHere.push(child.col);
    cellsHere.push(cell);
  }
}

for (let r = 0; r < rows.length; r++) {
  cellsHere = [];
  columnsHere = [];
  rowCells[r] = cellsHere;
  rowColumns[r] = columnsHere;
  flatten(rows[r], root);
}

// Final column order: default string sort (UTF-16 code units).
const sortedNames = [...columnNames].sort();
const width = sortedNames.length;
const rankOf = new Int32Array(width);
for (let i = 0; i < width; i++) rankOf[columnIndex[sortedNames[i]]] = i;

const pieces = [sortedNames.map(csvField).join(','), '\n'];

if (width > 64 && width < 20000) {
  // Wide/sparse: sort each row's present columns by rank. Packing
  // (rank, position) into one integer lets the native typed-array sort
  // do the ordering; gaps between present columns are comma runs.
  const commas = new Array(width + 1);
  commas[0] = '';
  for (let i = 1; i <= width; i++) commas[i] = commas[i - 1] + ',';
  for (let r = 0; r < rows.length; r++) {
    const columns = rowColumns[r];
    const cells = rowCells[r];
    const count = columns.length;
    if (count === 0) {
      pieces.push(commas[width > 0 ? width - 1 : 0], '\n');
      continue;
    }
    let shift = 0;
    while ((1 << shift) <= count) shift++;
    const mask = (1 << shift) - 1;
    const packed = new Int32Array(count);
    for (let j = 0; j < count; j++) packed[j] = (rankOf[columns[j]] << shift) | j;
    packed.sort();
    let previous = -1;
    for (let j = 0; j < count; j++) {
      const key = packed[j];
      const rank = key >> shift;
      pieces.push(commas[previous < 0 ? rank : rank - previous], cells[key & mask]);
      previous = rank;
    }
    pieces.push(commas[width - 1 - previous], '\n');
  }
} else {
  // Narrow table: place cells at their ranks and join the whole row.
  const line = new Array(width);
  for (let r = 0; r < rows.length; r++) {
    line.fill('');
    const columns = rowColumns[r];
    const cells = rowCells[r];
    for (let j = 0; j < columns.length; j++) line[rankOf[columns[j]]] = cells[j];
    pieces.push(line.join(','), '\n');
  }
}

writeFileSync(outDir + '/' + stem + '.out', pieces.join(''));
