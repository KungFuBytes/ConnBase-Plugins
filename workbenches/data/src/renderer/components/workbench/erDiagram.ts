import type { DatabaseTree, TableStructure, ColumnMeta, ForeignKeyMeta, TableMeta } from '@host/src/shared/types/database';
import { formatError } from '@host/src/shared/utils/formatters';

export const ER_BATCH = 100;
export interface ErTable {
  id: string;
  schema?: string;
  table: string;
  label: string;
}

interface Loaded {
  columns: ColumnMeta[];
  foreignKeys: ForeignKeyMeta[];
}
export type ErResult = Loaded | { error: string };
export type ErResults = Map<string, ErResult>;
export type ErNode = ErTable & Loaded & { columnIndex: Map<string, number> };
export interface ErLink {
  from: ErNode;
  to: ErNode;
  fk: ForeignKeyMeta;
  fromRow: number;
  toRow: number;
}

const idOf = (schema: string | undefined, table: string) => JSON.stringify([schema, table]);
const displayName = (name: string) => /[."]/.test(name) ? '"' + name.replaceAll('"', '""') + '"' : name;
const qualify = (schema: string | undefined, table: string) => schema ? displayName(schema) + '.' + displayName(table) : displayName(table);

export function erCatalog(tree: DatabaseTree, database: string): ErTable[] {
  const db = tree.databases.find(item => item.name === database);
  if (!db) throw new Error('找不到指定数据库，请刷新对象树后重新打开。');
  const catalog = new Map<string, ErTable>();
  const add = (entry: TableMeta, schema = entry.schema) => {
    if (entry.type !== 'table') return;
    if (entry.schema && schema !== entry.schema) throw new Error('表与所属 Schema 不一致，请刷新对象树。');
    const id = idOf(schema, entry.name);
    if (catalog.has(id)) throw new Error('对象树中存在重复表标识，请刷新对象树。');
    catalog.set(id, { id, schema, table: entry.name, label: qualify(schema, entry.name) });
  };
  db.tables?.forEach(entry => add(entry));
  db.schemas?.forEach(group => group.tables.forEach(entry => add(entry, group.name)));
  return Array.from(catalog.values());
}

/** Stop scheduling work when the view changes. Already running reads are allowed to finish. */
export async function readErTables(database: string, tables: ErTable[], read: (table: ErTable) => Promise<TableStructure>,
  signal: AbortSignal, progress: (done: number) => void): Promise<ErResults> {
  const results: ErResults = new Map();
  let index = 0;
  async function worker() {
    while (index < tables.length && !signal.aborted) {
      const entry = tables[index++];
      try {
        const structure = await read(entry);
        if (structure.database !== database || structure.table !== entry.table ||
          (structure.schema !== undefined && structure.schema !== entry.schema))
          throw new Error('返回的表结构与请求目标不一致。');
        if (!structure.columns.length || new Set(structure.columns.map(c => c.name)).size !== structure.columns.length ||
          !Array.isArray(structure.foreignKeys)) throw new Error('列或外键元数据不完整。');
        results.set(entry.id, { columns: structure.columns, foreignKeys: structure.foreignKeys });
      } catch (error) {
        results.set(entry.id, { error: formatError(error) });
      }
      if (!signal.aborted) progress(results.size);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, tables.length) }, worker));
  return results;
}

export function erGraph(database: string, catalog: ErTable[], selected: ErTable[], results: ErResults) {
  const byName = new Map<string, ErTable | null>();
  for (const entry of catalog) byName.set(entry.table, byName.has(entry.table) ? null : entry);
  const nodes = new Map<string, ErNode>();
  const failed: { entry: ErTable; error: string }[] = [];
  const pending: ErTable[] = [];
  for (const entry of selected) {
    const result = results.get(entry.id);
    if (!result) pending.push(entry);
    else if ('error' in result) failed.push({ entry, error: result.error });
    else nodes.set(entry.id, {
      ...entry, ...result, columnIndex: new Map(result.columns.map((c, i) => [c.name, i])),
    });
  }

  const links: ErLink[] = [];
  const unresolved: string[] = [];
  const flat = catalog.every(entry => entry.schema === undefined);
  for (const from of nodes.values()) {
    for (const fk of from.foreignKeys) {
      const schema = fk.referencedSchema;
      const qualified = qualify(schema, fk.referencedTable);
      const label = from.label + '.' + fk.column + ' → ' + qualified + '.' + fk.referencedColumn;
      let target: string;
      if (schema !== undefined) {
        target = idOf(flat && schema === database ? undefined : schema, fk.referencedTable);
      } else {
        // An unqualified reference must be unambiguous across the whole database, even when filtered.
        const match = byName.get(fk.referencedTable);
        if (!match) {
          unresolved.push(label + (match === null ? '（同名表，缺少目标 Schema）' : '（找不到目标表）'));
          continue;
        }
        target = match.id;
      }
      const to = nodes.get(target);
      if (!to) {
        unresolved.push(label + '（目标在当前图外或未读取）');
        continue;
      }
      const fromRow = from.columnIndex.get(fk.column);
      const toRow = to.columnIndex.get(fk.referencedColumn);
      if (fromRow === undefined || toRow === undefined) {
        unresolved.push(label + '（找不到对应列）');
        continue;
      }
      links.push({ from, to, fk, fromRow, toRow });
    }
  }
  return { database, nodes, pending, failed, total: selected.length, links, unresolved };
}

export type ErGraph = ReturnType<typeof erGraph>;
export type Point = { x: number; y: number };
export const CARD_WIDTH = 264;
export const HEADER_HEIGHT = 34;
export const ROW_HEIGHT = 24;
export const cardHeight = (node: ErNode) => HEADER_HEIGHT + node.columns.length * ROW_HEIGHT + 2;

export function erLayout(graph: ErGraph, moved: Map<string, Point>) {
  const positions = new Map<string, Point>();
  const columns = Math.ceil(Math.sqrt(graph.nodes.size));
  const heights = Array<number>(columns).fill(52);
  let width = 0, height = 0;
  for (const node of graph.nodes.values()) {
    const col = positions.size % columns;
    const position = moved.get(node.id) ?? { x: 48 + col * (CARD_WIDTH + 96), y: heights[col] };
    positions.set(node.id, position);
    heights[col] += cardHeight(node) + 52;
    width = Math.max(width, position.x + CARD_WIDTH + 96);
    height = Math.max(height, position.y + cardHeight(node) + 48);
  }
  return { positions, width, height };
}

export type ErLayout = ReturnType<typeof erLayout>;

export function erLine(link: ErLink, layout: ErLayout) {
  const from = layout.positions.get(link.from.id)!;
  const to = layout.positions.get(link.to.id)!;
  const y1 = from.y + HEADER_HEIGHT + ROW_HEIGHT * (link.fromRow + 0.5);
  const y2 = to.y + HEADER_HEIGHT + ROW_HEIGHT * (link.toRow + 0.5);
  const sameSide = Math.abs(from.x - to.x) < CARD_WIDTH + 16;
  const direction = sameSide || to.x > from.x ? 1 : -1;
  const x1 = from.x + (direction === 1 ? CARD_WIDTH : 0);
  const x2 = to.x + (sameSide || direction === -1 ? CARD_WIDTH : 0);
  const dx = sameSide ? Math.max(x1, x2) + 60 : (x1 + x2) / 2;
  const loop = link.from === link.to && y1 === y2 ? 28 : 0;
  return {
    x1, y1, x2, y2, dx,
    path: `M ${x1} ${y1} C ${dx} ${y1 - loop}, ${dx} ${y2 + loop}, ${x2} ${y2}`,
    title: link.fk.name + ' · ' + link.from.label + '.' + link.fk.column + ' → ' + link.to.label + '.' + link.fk.referencedColumn,
  };
}
