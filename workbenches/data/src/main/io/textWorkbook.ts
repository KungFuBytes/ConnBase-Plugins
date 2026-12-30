import { strToU8, zipSync } from 'fflate';

const ns = 'http://schemas.openxmlformats.org';
const office = ns + '/officeDocument/2006/relationships';
const sheet = ns + '/spreadsheetml/2006/main';
const rel = ns + '/package/2006/relationships';

export class WorkbookError extends Error {}
const limit = 32 * 1024 * 1024;
const tooLarge = '差异报告超过 32 MiB，请分批核对。';

// Every cell is an explicit inline string, never a formula, numeric guess or hyperlink.
// Protect literal OOXML escape sequences before encoding control characters.
function inlineText(text: string) {
  if (text.length > 32767) throw new WorkbookError('差异值超过 Excel 单元格长度限制，未生成报告。');
  if (/[\ud800-\udfff]/u.test(text)) throw new WorkbookError('差异值含无效字符，未生成报告。');
  return text.replace(/_(?=x[0-9a-f]{4}_)/gi, '_x005F_')
    .replace(/[\x00-\x08\x0b-\x0d\x0e-\x1f\ufffe\uffff]/g, c => '_x' + c.charCodeAt(0).toString(16).padStart(4, '0') + '_')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function textWorkbook() {
  const pages: { name: string; render: () => Uint8Array }[] = [];
  let size = 0;
  let closed = false;
  function encode(text: string) {
    const bytes = strToU8(text);
    size += bytes.length;
    if (size > limit) throw new WorkbookError(tooLarge);
    return bytes;
  }

  function worksheet(name: '差异报告' | '对比范围', widths: number[]) {
    const cols = widths.map((width, i) =>
      `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join('');
    const lines = [encode(`<worksheet xmlns="${sheet}">
      <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
      <cols>${cols}</cols><sheetData>`)];
    pages.push({ name, render() {
      const end = String.fromCharCode(64 + widths.length) + (lines.length - 1);
      const filter = name === '差异报告' ? `<autoFilter ref="A1:${end}"/>` : '';
      lines.push(encode(`</sheetData>${filter}</worksheet>`));
      const data = Buffer.concat(lines);
      lines.length = 0;
      return data;
    } });
    return (values: string[]) => {
      if (closed || values.length !== widths.length || widths.length > 26) throw new WorkbookError('差异报告列数无效。');
      const position = lines.length;
      const cells = values.map((v, i) => {
        const ref = String.fromCharCode(65 + i) + position;
        return `<c r="${ref}" t="inlineStr" s="${position === 1 ? 1 : 0}"><is><t xml:space="preserve">${inlineText(v)}</t></is></c>`;
      });
      lines.push(encode(`<row r="${position}">${cells.join('')}</row>`));
    };
  }

  function finish() {
    if (closed) throw new WorkbookError('差异报告已结束。');
    closed = true;
    const each = (render: (n: number, name: string) => string) =>
      pages.map((page, i) => render(i + 1, page.name)).join('');
    const files: Record<string, Uint8Array> = {
      '[Content_Types].xml': encode(`<Types xmlns="${ns}/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
        ${each(n => `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)}
        <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
      </Types>`),
      '_rels/.rels': encode(`<Relationships xmlns="${rel}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
      'xl/workbook.xml': encode(`<workbook xmlns="${sheet}" xmlns:r="${office}"><sheets>
        ${each((n, title) => `<sheet name="${title}" sheetId="${n}" r:id="rId${n}"/>`)}
      </sheets></workbook>`),
      'xl/_rels/workbook.xml.rels': encode(`<Relationships xmlns="${rel}">
        ${each(n => `<Relationship Id="rId${n}" Type="${office}/worksheet" Target="worksheets/sheet${n}.xml"/>`)}
        <Relationship Id="rId${pages.length + 1}" Type="${office}/styles" Target="styles.xml"/>
      </Relationships>`),
      'xl/styles.xml': encode(`<styleSheet xmlns="${sheet}">
      <fonts count="2"><font><sz val="11"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/></font></fonts>
      <fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
        <fill><patternFill patternType="solid"><fgColor rgb="FF204568"/><bgColor indexed="64"/></patternFill></fill></fills>
      <borders count="1"><border/></borders>
      <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
      <cellXfs count="2"><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
        <xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyFill="1" applyFont="1"/></cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
    </styleSheet>`),
    };
    pages.forEach((page, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = page.render(); });
    const data = zipSync(files, { level: 3 });
    if (data.length > limit) throw new WorkbookError(tooLarge);
    return data;
  }

  return { worksheet, finish };
}
