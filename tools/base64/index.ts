import { createTextTool } from '../shared/textTools';
import { action, reverse } from './panel.json';

// QuickJS provides URI conversion but no browser-only encoders or atob/btoa.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64(text: string, encode: boolean): string {
  let bits = 0;
  let group = 0;
  let result = '';
  if (encode) {
    if (/[\uD800-\uDFFF]/u.test(text)) throw new Error('文本含有不完整的 Unicode 字符，请检查输入。');
    const utf8 = encodeURIComponent(text);
    for (let i = 0; i < utf8.length; i++) {
      let byte = utf8.charCodeAt(i);
      if (utf8[i] === '%') {
        byte = parseInt(utf8.slice(i + 1, i + 3), 16);
        i += 2;
      }
      group = (group << 8) | byte;
      bits += 8;
      while (bits >= 6) result += alphabet[(group >>> (bits -= 6)) & 63];
    }
    if (bits) result += alphabet[(group << (6 - bits)) & 63];
    return result.padEnd(Math.ceil(result.length / 4) * 4, '=');
  }
  let input = text.replace(/[\t\n\f\r ]/g, '');
  if (input.length % 4 === 0) input = input.replace(/={1,2}$/, '');
  if (input.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(input))
    throw new Error('Base64 格式无效，请检查字符和末尾的填充符。');
  for (let i = 0; i < input.length; i++) {
    group = (group << 6) | alphabet.indexOf(input[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      result += '%' + ((group >>> bits) & 255).toString(16).padStart(2, '0');
    }
  }
  try {
    return decodeURIComponent(result);
  } catch {
    throw new Error('Base64 解码后的内容无法作为 UTF-8 文本显示。');
  }
}

export const run = createTextTool(base64, action, reverse);
