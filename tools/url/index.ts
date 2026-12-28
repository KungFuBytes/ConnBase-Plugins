import { createTextTool, MAX_OUTPUT } from '../shared/textTools';
import { action, reverse } from './panel.json';

function url(text: string, encode: boolean): string {
  try {
    const output = encode ? encodeURIComponent(text) : decodeURIComponent(text);
    if (output.length > MAX_OUTPUT) throw new Error('编码结果过大，请分段处理。');
    return output;
  } catch (err) {
    if (!(err instanceof URIError)) throw err;
    throw new Error('URL 编解码失败，请检查百分号转义和 Unicode 字符。');
  }
}

export const run = createTextTool(url, action, reverse);
