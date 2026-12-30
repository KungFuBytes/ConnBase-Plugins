import { CARD_WIDTH, HEADER_HEIGHT, ROW_HEIGHT, cardHeight, erLine, type ErGraph, type ErLayout } from './erDiagram';

export function graphSummary(graph: ErGraph, scope: string) {
  return `${scope} · 已读取 ${graph.nodes.size}/${graph.total} 张表 · 失败 ${graph.failed.length} · 外键列映射 ${graph.links.length} · 未解析 ${graph.unresolved.length}`;
}

function xml(value: string) {
  return value.replace(/[\p{Cc}\uFFFE\uFFFF]/gu, ' ').replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

// Names are display text only. Entity and attribute IDs are separate to prevent collisions after escaping.
function quote(value: string) {
  return '"' + value.replace(/[^\p{L}\p{N} .,():_@/-]/gu, c => '_u' + c.codePointAt(0)!.toString(16) + '_') + '"';
}

export function mermaidEr(graph: ErGraph, scope: string) {
  const ids = new Map<string, string>();
  const lines = ['erDiagram', '  %% ' + quote(graphSummary(graph, scope)), '  %% 关系按外键列映射绘制，未推断唯一性。'];
  for (const node of graph.nodes.values()) {
    const id = 'T' + (ids.size + 1);
    ids.set(node.id, id);
    const foreign = new Set(node.foreignKeys.map(fk => fk.column));
    lines.push(`  ${id}[${quote(node.label)}] {`);
    node.columns.forEach((col, i) => {
      const type = col.type.replace(/[^a-zA-Z0-9_]/g, '_');
      const name = 'c' + (i + 1) + '_' + col.name.replace(/[^a-zA-Z0-9_]/g, '_');
      const keys = [col.primaryKey && 'PK', foreign.has(col.name) && 'FK'].filter(Boolean).join(', ');
      lines.push('    ' + [/^[a-zA-Z]/.test(type) ? type : 'TEXT', name, keys, quote(col.name)].filter(Boolean).join(' '));
    });
    lines.push('  }');
  }
  for (const { to, from, fk, fromRow } of graph.links) {
    const parent = from.columns[fromRow].nullable ? '|o' : '||';
    lines.push(`  ${ids.get(to.id)} ${parent}..o{ ${ids.get(from.id)} : ${quote(fk.name + ' ' + fk.column + ' to ' + fk.referencedColumn)}`);
  }
  for (const item of graph.unresolved) lines.push('  %% ' + quote(item));
  return lines.join('\n');
}

export interface ErPalette {
  canvas: string; panel: string; heading: string; text: string; secondary: string; border: string; accent: string;
}

/** Build from all loaded nodes, independent of viewport culling and zoom. */
export function svgEr(graph: ErGraph, scope: string, layout: ErLayout, color: ErPalette) {
  const { width, height } = layout;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="sans-serif" font-size="12">`,
    `<rect width="100%" height="100%" fill="${color.canvas}"/>`,
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0 L10 5 L0 10Z" fill="${color.accent}"/></marker></defs>`,
    `<desc>${xml(graph.unresolved.join(' | '))}</desc>`,
  ];
  function text(label: string, x: number, y: number, max: number, fill: string) {
    const len = label.replace(/[^\x20-\x7E]/g, 'xx').length;
    const fit = len * 8 > max ? ` textLength="${max}" lengthAdjust="spacingAndGlyphs"` : '';
    parts.push(`<text x="${x}" y="${y}" fill="${fill}"${fit}>${xml(label)}</text>`);
  }
  text(graphSummary(graph, scope), 16, 24, width - 32, color.text);
  for (const link of graph.links) {
    const { path, title } = erLine(link, layout);
    parts.push(`<path d="${path}" fill="none" stroke="${color.accent}" stroke-width="1.6" marker-end="url(#arrow)"><title>${xml(title)}</title></path>`);
  }
  for (const node of graph.nodes.values()) {
    const { x, y } = layout.positions.get(node.id)!;
    const foreign = new Set(node.foreignKeys.map(fk => fk.column));
    parts.push(`<g transform="translate(${x},${y})">`,
      `<rect width="${CARD_WIDTH}" height="${cardHeight(node)}" rx="6" fill="${color.panel}" stroke="${color.border}"/>`,
      `<rect width="${CARD_WIDTH}" height="${HEADER_HEIGHT}" rx="6" fill="${color.heading}"/>`);
    text(node.label, 10, 22, CARD_WIDTH - 20, color.text);
    node.columns.forEach((col, i) => {
      const baseline = HEADER_HEIGHT + i * ROW_HEIGHT + 16;
      const badge = (col.primaryKey ? 'PK ' : '') + (foreign.has(col.name) ? 'FK ' : '');
      text(badge + col.name, 10, baseline, 144, badge ? color.accent : color.text);
      text(col.type, 162, baseline, CARD_WIDTH - 172, color.secondary);
    });
    parts.push('</g>');
  }
  return parts.concat('</svg>').join('\n');
}
