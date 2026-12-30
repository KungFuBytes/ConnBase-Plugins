import type { RowMutation, TableDataResponse } from '@host/src/shared/types/database';

type Row = Record<string, unknown>;

export interface GridDraft {
  editedCells: Record<number, Row>;
  newRows: Row[];
  deletedRowIdxs: Set<number>;
}

export function emptyGridDraft(): GridDraft {
  return { editedCells: {}, newRows: [], deletedRowIdxs: new Set() };
}

export interface DraftHistory {
  past: GridDraft[];
  current: GridDraft;
  future: GridDraft[];
}

export function emptyDraftHistory(): DraftHistory {
  return { past: [], current: emptyGridDraft(), future: [] };
}

export function editDraft(history: DraftHistory, update: (draft: GridDraft) => GridDraft): DraftHistory {
  const current = update(history.current);
  if (current === history.current) return history;
  return { past: [...history.past.slice(-99), history.current], current, future: [] };
}

export function undoDraft(history: DraftHistory): DraftHistory {
  const current = history.past.at(-1);
  if (!current) return history;
  return { past: history.past.slice(0, -1), current, future: [history.current, ...history.future] };
}

export function redoDraft(history: DraftHistory): DraftHistory {
  const [current, ...future] = history.future;
  if (!current) return history;
  return { past: [...history.past, history.current], current, future };
}

export interface CellEditor {
  isNew: boolean;
  rowIdx: number;
  colName: string;
  draft: string;
  initialText: string | null;
  touched?: boolean;
}

export function hasCellEdit(editor: CellEditor) {
  // An untouched SQL NULL and an explicitly cleared text field both render as a blank input.
  return editor.initialText === null ? !!editor.touched || editor.draft !== '' : editor.draft !== editor.initialText;
}

export function applyCellEdit(
  data: TableDataResponse, current: GridDraft, editor: CellEditor, setNull = false
): GridDraft {
  const { colName, rowIdx, isNew, draft } = editor;
  const column = data.columns.find(c => c.name === colName);
  if (!column || (column.primaryKey && !isNew) || (setNull && !column.nullable)) return current;
  if (!setNull && !hasCellEdit(editor)) return current;

  const original = (isNew ? current.newRows : data.rows)[rowIdx][colName];
  // Preserve decimal precision, leading zeros and large integers when sending typed text.
  const value = setNull ? null : typeof original === 'number' && String(original) === draft ? original : draft;
  if (isNew) {
    const newRows = current.newRows.map((row, i) => i === rowIdx ? { ...row, [colName]: value } : row);
    return { ...current, newRows };
  }
  const changes = { ...current.editedCells[rowIdx], [colName]: value };
  if (value === original) delete changes[colName];
  return { ...current, editedCells: { ...current.editedCells, [rowIdx]: changes } };
}

function pick(row: Row, names: string[]): Row {
  return Object.fromEntries(names.map(name => [name, row[name]]));
}

/** Draft indices refer only to this page. Navigation resolves the draft before replacing the page. */
export function gridChanges(data: TableDataResponse, draft: GridDraft): GridChange[] {
  const keys = data.columns.filter(c => c.primaryKey).map(c => c.name);
  if (!keys.length || data.mutationReadOnlyReason) return [];
  const other = data.columns.filter(c => !c.primaryKey).map(c => c.name);
  const changesByRow: GridChange[] = [];
  for (const i of draft.deletedRowIdxs) {
    const row = data.rows[i];
    changesByRow.push({ rowIdx: i,
      mutation: { type: 'delete', primaryKeys: pick(row, keys), originalValues: pick(row, other) } });
  }
  for (const [index, changes] of Object.entries(draft.editedCells)) {
    const row = data.rows[Number(index)];
    const names = Object.keys(changes);
    if (draft.deletedRowIdxs.has(Number(index)) || !names.length) continue;
    changesByRow.push({ rowIdx: Number(index), mutation: {
      type: 'update', primaryKeys: pick(row, keys), originalValues: pick(row, names), changes,
    } });
  }
  draft.newRows.forEach((values, rowIdx) => changesByRow.push({ rowIdx, mutation: { type: 'insert', values } }));
  return changesByRow;
}

export interface GridChange {
  rowIdx: number;
  mutation: RowMutation;
}

export function revertChange(draft: GridDraft, { rowIdx, mutation }: GridChange, column?: string): GridDraft {
  if (mutation.type === 'insert') {
    return { ...draft, newRows: draft.newRows.filter((_, i) => i !== rowIdx) };
  }
  if (mutation.type === 'delete') {
    const deletedRowIdxs = new Set(draft.deletedRowIdxs);
    deletedRowIdxs.delete(rowIdx);
    return { ...draft, deletedRowIdxs };
  }
  const editedCells = { ...draft.editedCells };
  if (column === undefined) delete editedCells[rowIdx];
  else {
    editedCells[rowIdx] = { ...editedCells[rowIdx] };
    delete editedCells[rowIdx][column];
  }
  return { ...draft, editedCells };
}
