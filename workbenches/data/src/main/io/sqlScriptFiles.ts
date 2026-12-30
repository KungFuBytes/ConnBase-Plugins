import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';

const limit = 4 * 1024 * 1024;
const changed = '脚本已被替换、删除或内容发生变化。请另存为新文件后核对。';
const invalid = '请选择不超过 4 MiB、换行一致的 UTF-8 .sql 普通文件。';
type Check = () => void;
interface Version {
  path: string;
  hash: string;
  bom: boolean;
  crlf: boolean;
  mode: number;
}

function checkPath(path: string) {
  if (!isAbsolute(path) || extname(path).toLowerCase() !== '.sql' || /[:\x00-\x1f]/.test(basename(path))) {
    throw Error(invalid);
  }
}

function version(bytes: Buffer, dev: bigint, ino: bigint) {
  return [dev, ino, createHash('sha256').update(bytes).digest('hex')].join(':');
}

async function readSource(path: string) {
  checkPath(path);
  const stat = await lstat(path, {bigint:true});
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit)) throw Error(invalid);
  const handle = await open(path,'r');
  try {
    const info = await handle.stat({bigint:true});
    // Windows path-based lstat can report a zero device id in Electron. Use
    // handle stats for the durable volume + file identity on both read and write.
    const checkPathIdentity = (entry:typeof stat) => {
      if (!entry.isFile() || entry.nlink!==1n || !info.isFile() || info.nlink!==1n ||
          (process.platform!=='win32' && entry.dev!==info.dev) || entry.ino!==info.ino ||
          entry.size!==info.size || entry.birthtimeNs!==info.birthtimeNs || entry.mtimeNs!==info.mtimeNs) {
        throw Error(changed);
      }
    };
    checkPathIdentity(stat);
    const data = Buffer.alloc(Number(stat.size)+1);
    let used = 0;
    while (used < data.length) {
      const {bytesRead} = await handle.read(data,used,data.length-used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== Number(stat.size)) throw Error(changed);
    checkPathIdentity(await lstat(path,{bigint:true}));
    const bytes = data.subarray(0,used);
    let decoded: string;
    try { decoded = new TextDecoder('utf-8', {fatal:true}).decode(bytes); }
    catch { throw Error(invalid); }
    const crlf = decoded.includes('\r\n');
    if (/\0|\r(?!\n)/.test(decoded) || (crlf && /(?<!\r)\n/.test(decoded))) throw Error(invalid);
    const file: Version = {
      path, hash:version(bytes,info.dev,info.ino), bom:bytes.toString('hex',0,3)==='efbbbf',
      crlf, mode:Number(stat.mode & 0o777n),
    };
    return { file, text:decoded.replace(/\r\n/g,'\n') };
  } finally { await handle.close(); }
}

/** Created per unlocked window. Paths come only from the native picker. */
export class SqlScriptFiles {
  private files = new Map<string,Version>();
  private writing = new Set<string>();

  private add(source: Version) {
    const id = randomUUID();
    this.files.set(id, source);
    return {id, name:basename(source.path)};
  }

  release(id: string) { this.files.delete(id); }

  async open(path: string) {
    const {file, text} = await readSource(path);
    return {file:this.add(file), text};
  }

  async create(path: string, text: string, check: Check = ()=>{}) {
    return this.add(await this.write(path, text, check));
  }

  async save(id: string, text: string, check: Check = ()=>{}) {
    const current = this.files.get(id);
    if (!current) throw Error('文件授权已失效，请另存为新文件。');
    const next = await this.write(current.path, text, () => {
      check();
      if (this.files.get(id) !== current) throw Error(changed);
    }, current);
    if (this.files.has(id)) this.files.set(id, next);
    return {id, name:basename(current.path)};
  }

  private async write(path: string, text: string, check: Check, source?: Version) {
    checkPath(path);
    if (typeof text !== 'string' || text.length > limit || /[\0\r\ud800-\udfff]/u.test(text)) throw Error(invalid);
    const bom = source?.bom ?? false;
    const crlf = source?.crlf ?? false;
    const data = Buffer.from((bom ? '\ufeff' : '') + (crlf ? text.replace(/\n/g, '\r\n') : text));
    if (data.length > limit) throw Error(invalid);
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    if (this.writing.has(key)) throw Error('同一脚本正在保存，请稍候。');
    this.writing.add(key);
    const temp = join(dirname(path), '.connbase-' + randomUUID() + '.tmp');
    let created = false;
    try {
      const handle = await open(temp,'wx',0o600);
      created = true;
      let hash: string;
      let mode = source?.mode ?? 0o600;
      try {
        await handle.writeFile(data);
        if (source && process.platform !== 'win32') await handle.chmod(mode);
        await handle.sync();
        const stat = await handle.stat({bigint:true});
        mode = Number(stat.mode & 0o777n);
        hash = version(data,stat.dev,stat.ino);
      } finally { await handle.close(); }
      if (source) {
        const next = await readSource(path).catch(()=>{throw Error(changed);});
        if (next.file.hash !== source.hash || next.file.mode !== mode) throw Error(changed);
        if (!(mode & 0o222)) throw Error('文件只读，请另存为新文件。');
        check();
        await rename(temp,path);
        created = false;
      } else {
        check();
        // Publish without clobbering a file created while the picker was open.
        try { await link(temp,path); }
        catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw Error('文件已存在，请选新文件名。修改已有脚本请先打开它。');
          throw err;
        }
      }
      return {path, hash, bom, crlf, mode};
    } finally {
      this.writing.delete(key);
      if (created) await unlink(temp);
    }
  }
}
