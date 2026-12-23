import { requireThat } from './errors.mjs';

export function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function csvRows(rows) {
  return rows.map(row => row.map(csvCell).join(',')).join('\n') + '\n';
}

export function parseCsv(text) {
  if (!text.length) return [];
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  function endCell() {
    row.push(cell);
    cell = '';
    closed = false;
  }
  function endRow() {
    endCell();
    rows.push(row);
    row = [];
  }
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character !== '"') cell += character;
      else if (text[index + 1] === '"') {
        cell += '"';
        index++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (character === ',') endCell();
    else if (character === '\n' || character === '\r') {
      endRow();
      if (character === '\r' && text[index + 1] === '\n') index++;
    } else if (character === '"' && !cell && !closed) quoted = true;
    else {
      requireThat(!closed && character !== '"', 'invalid-csv', 'Unexpected CSV character');
      cell += character;
    }
  }
  requireThat(!quoted, 'invalid-csv', 'Unterminated quoted field');
  if (row.length || cell || closed || !/[\r\n]$/.test(text)) endRow();
  return rows;
}
