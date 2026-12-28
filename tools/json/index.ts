import { createTextTool, MAX_OUTPUT } from '../shared/textTools';
import { action, reverse } from './panel.json';

// Validate the grammar but keep the original tokens. Re-serializing the parsed
// object would round numeric IDs, reorder integer keys and collapse duplicate keys.
function formatJson(text: string, pretty: boolean): string {
  try {
    JSON.parse(text);
  } catch (err) {
    const at = /line (\d+) column (\d+)/i.exec(String(err));
    const location = at ? '，位置在第 ' + at[1] + ' 行第 ' + at[2] + ' 列附近' : '';
    throw new Error('JSON 格式无效' + location + '。请检查引号、逗号和括号。');
  }

  const tokenPattern = /"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^{}\[\],:"\s]+/g;
  let depth = 0;
  let previous = '';
  let output = '';
  for (const [token] of text.matchAll(tokenPattern)) {
    if (pretty) {
      const closing = token === '}' || token === ']';
      const opened = previous === '{' || previous === '[';
      if (closing) depth--;
      if (closing ? !opened : opened || previous === ',') output += '\n' + '  '.repeat(depth);
      if (token === '{' || token === '[') depth++;
      if (previous === ':') output += ' ';
    }
    output += token;
    previous = token;
    if (output.length > MAX_OUTPUT) throw new Error('格式化结果过大，请缩小输入范围或使用压缩。');
  }
  return output;
}

export const run = createTextTool(formatJson, action, reverse);
