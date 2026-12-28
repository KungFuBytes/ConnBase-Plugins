import {
  type ConnectionConfig,
  type ServerSystemInfo,
  type SftpEntry,
  type SftpListResponse,
  type SftpTransferProgress,
  type SshAdapter,
} from '../../sdk/driver';
import fs from 'node:fs';
import path from 'node:path';
import {
  Client as SshClient,
  type ClientChannel,
  type ConnectConfig,
  type SFTPWrapper,
} from 'ssh2';
import { v4 as uuidv4 } from 'uuid';

const MAX_EDIT_FILE_BYTES = 2 * 1024 * 1024; // 2 MB

export function formatPosixPermissions(mode: number): { symbolic: string; octal: string } {
  const perm = mode & 0o777;
  const octal = perm.toString(8).padStart(3, '0');
  const chars = [
    perm & 0o400 ? 'r' : '-',
    perm & 0o200 ? 'w' : '-',
    perm & 0o100 ? 'x' : '-',
    perm & 0o040 ? 'r' : '-',
    perm & 0o020 ? 'w' : '-',
    perm & 0o010 ? 'x' : '-',
    perm & 0o004 ? 'r' : '-',
    perm & 0o002 ? 'w' : '-',
    perm & 0o001 ? 'x' : '-',
  ].join('');
  return { symbolic: chars, octal };
}

export class SshSftpAdapter implements SshAdapter {
  readonly kind = 'ssh' as const;
  private client: SshClient | null = null;
  private sftpPromise: Promise<SFTPWrapper> | null = null;
  private readonly shells = new Map<string, ClientChannel>();
  private readonly readOnly: boolean;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly effectiveHost: string,
    private readonly effectivePort: number
  ) {
    this.readOnly = Boolean(config.readOnly);
  }

  async connect(): Promise<void> {
    const client = new SshClient();
    const connectCfg: ConnectConfig = {
      host: this.effectiveHost || '127.0.0.1',
      port: this.effectivePort || 22,
      username: this.config.username || 'root',
      readyTimeout: this.config.connectionTimeoutMs || 15000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
    };

    const authMethod = this.config.sshAuthMethod || 'password';
    if (authMethod === 'privateKey') {
      if (this.config.sshPrivateKey && this.config.sshPrivateKey.trim()) {
        connectCfg.privateKey = this.config.sshPrivateKey;
      } else if (
        this.config.sshPrivateKeyPath &&
        fs.existsSync(this.config.sshPrivateKeyPath)
      ) {
        connectCfg.privateKey = fs.readFileSync(this.config.sshPrivateKeyPath);
      } else {
        throw new Error('请选择有效的 SSH 私钥文件或粘贴私钥内容。');
      }
      if (this.config.sshPassphrase) {
        connectCfg.passphrase = this.config.sshPassphrase;
      }
    } else {
      connectCfg.password = this.config.password ?? '';
    }

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        cleanup();
        reject(new Error(`SSH 连接失败: ${err.message}`));
      };
      const onReady = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        client.off('error', onError);
        client.off('ready', onReady);
      };
      client.once('error', onError);
      client.once('ready', onReady);
      client.connect(connectCfg);
    });

    this.client = client;
  }

  async disconnect(): Promise<void> {
    for (const ch of this.shells.values()) {
      try {
        ch.close();
      } catch {
        // ignore
      }
    }
    this.shells.clear();
    this.sftpPromise = null;
    if (this.client) {
      this.client.end();
      this.client = null;
    }
  }

  private ensureClient(): SshClient {
    if (!this.client) throw new Error('SSH 会话未连接。');
    return this.client;
  }

  private getSftp(): Promise<SFTPWrapper> {
    if (!this.sftpPromise) {
      const client = this.ensureClient();
      this.sftpPromise = new Promise<SFTPWrapper>((resolve, reject) => {
        client.sftp((err, sftp) => {
          if (err) {
            this.sftpPromise = null;
            reject(new Error(`SFTP 子系统初始化失败: ${err.message}`));
          } else {
            sftp.once('close', () => {
              this.sftpPromise = null;
            });
            resolve(sftp);
          }
        });
      });
    }
    return this.sftpPromise;
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const start = performance.now();
    try {
      const res = await this.execCommand('uname -sr');
      const ver = res.stdout.trim() || 'SSH Server';
      return { version: ver, latencyMs: Math.max(1, Math.round(performance.now() - start)) };
    } catch {
      return { version: 'SSH / SFTP', latencyMs: Math.max(1, Math.round(performance.now() - start)) };
    }
  }

  async execCommand(
    command: string
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    const client = this.ensureClient();
    return new Promise((resolve, reject) => {
      client.exec(command, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }
        let stdout = '';
        let stderr = '';
        stream.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        stream.on('close', (code: number | null) => {
          resolve({ stdout, stderr, code: code ?? 0 });
        });
      });
    });
  }

  async getServerInfo(): Promise<ServerSystemInfo> {
    const script = [
      'echo "HOST=$(hostname 2>/dev/null)"',
      'echo "KERNEL=$(uname -sr 2>/dev/null)"',
      'echo "OS=$(grep -m1 ^PRETTY_NAME= /etc/os-release 2>/dev/null | cut -d= -f2 | tr -d \\")"',
      'echo "UPTIME=$(uptime -p 2>/dev/null || uptime 2>/dev/null)"',
      'echo "CORES=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null)"',
      'echo "LOAD=$(cut -d" " -f1-3 /proc/loadavg 2>/dev/null)"',
      'echo "MEM=$(free -m 2>/dev/null | awk \'/Mem:/{print $2","$3}\')"',
      'echo "DISK=$(df -h / 2>/dev/null | awk \'NR==2{print $3" / "$2" ("$5")"}\')"',
    ].join('; ');

    const { stdout } = await this.execCommand(script);
    const kv: Record<string, string> = {};
    for (const line of stdout.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) {
        kv[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }

    const [memTotalStr, memUsedStr] = (kv.MEM || '').split(',');
    const memTotalMb = memTotalStr ? parseInt(memTotalStr, 10) : undefined;
    const memUsedMb = memUsedStr ? parseInt(memUsedStr, 10) : undefined;

    return {
      hostname: kv.HOST || this.config.host,
      os: kv.OS || kv.KERNEL || 'Linux / Unix',
      kernel: kv.KERNEL || '',
      uptime: kv.UPTIME || '',
      cpuCores: kv.CORES ? parseInt(kv.CORES, 10) : undefined,
      loadAvg: kv.LOAD || undefined,
      memTotalMb: Number.isFinite(memTotalMb) ? memTotalMb : undefined,
      memUsedMb: Number.isFinite(memUsedMb) ? memUsedMb : undefined,
      diskSummary: kv.DISK || undefined,
    };
  }

  async openShell(
    cols: number,
    rows: number,
    onData: (sessionId: string, data: string) => void,
    onClosed: (sessionId: string, reason?: string) => void
  ): Promise<{ sessionId: string }> {
    const client = this.ensureClient();
    const sessionId = uuidv4();

    const stream = await new Promise<ClientChannel>((resolve, reject) => {
      client.shell(
        {
          term: 'xterm-256color',
          cols: Math.max(20, cols || 100),
          rows: Math.max(8, rows || 30),
        },
        (err, ch) => {
          if (err) reject(new Error(`启动交互式 Shell 失败: ${err.message}`));
          else resolve(ch);
        }
      );
    });

    this.shells.set(sessionId, stream);

    stream.on('data', (chunk: Buffer) => {
      onData(sessionId, chunk.toString('utf8'));
    });
    stream.stderr?.on('data', (chunk: Buffer) => {
      onData(sessionId, chunk.toString('utf8'));
    });
    stream.on('close', () => {
      this.shells.delete(sessionId);
      onClosed(sessionId, 'Shell session closed');
    });

    return { sessionId };
  }

  writeShell(sessionId: string, data: string): void {
    const stream = this.shells.get(sessionId);
    if (stream && stream.writable) {
      stream.write(data);
    }
  }

  resizeShell(sessionId: string, cols: number, rows: number): void {
    const stream = this.shells.get(sessionId);
    if (stream) {
      stream.setWindow(Math.max(8, rows), Math.max(20, cols), 0, 0);
    }
  }

  closeShell(sessionId: string): void {
    const stream = this.shells.get(sessionId);
    if (stream) {
      this.shells.delete(sessionId);
      try {
        stream.end();
      } catch {
        // ignore
      }
    }
  }

  // ─── SFTP Operations ─────────────────────────────────────────

  private async resolveRemoteDir(sftp: SFTPWrapper, inputPath?: string): Promise<string> {
    const target = inputPath?.trim() || this.config.sftpHomePath?.trim() || '.';
    if (target === '.' || target === '~') {
      return new Promise<string>((resolve) => {
        sftp.realpath('.', (err, abs) => {
          resolve(err || !abs ? '/' : abs);
        });
      });
    }
    if (target.startsWith('~/')) {
      const home = await this.resolveRemoteDir(sftp, '.');
      return path.posix.join(home, target.slice(2));
    }
    return path.posix.normalize(target);
  }

  async listDir(remotePath?: string): Promise<SftpListResponse> {
    const sftp = await this.getSftp();
    const resolved = await this.resolveRemoteDir(sftp, remotePath);

    const list = await new Promise<Array<{ filename: string; attrs: { mode: number; size: number; mtime: number; uid: number; gid: number } }>>(
      (resolve, reject) => {
        sftp.readdir(resolved, (err, entries) => {
          if (err) reject(new Error(`读取目录失败 (${resolved}): ${err.message}`));
          else resolve(entries as unknown as Array<{ filename: string; attrs: { mode: number; size: number; mtime: number; uid: number; gid: number } }>);
        });
      }
    );

    const entries: SftpEntry[] = await Promise.all(
      list.map(async (item) => {
        const fullPath = path.posix.join(resolved, item.filename);
        const mode = item.attrs.mode ?? 0;
        const fileType = mode & 0o170000;
        let isDirectory = fileType === 0o040000;
        const isSymlink = fileType === 0o120000;

        if (isSymlink) {
          // Check whether symlink target is a directory
          isDirectory = await new Promise<boolean>((res) => {
            sftp.stat(fullPath, (err, st) => {
              if (err || !st) res(false);
              else res(((st.mode ?? 0) & 0o170000) === 0o040000);
            });
          });
        }

        const perms = formatPosixPermissions(mode);
        return {
          name: item.filename,
          fullPath,
          isDirectory,
          isSymlink,
          size: item.attrs.size ?? 0,
          modifiedAt: item.attrs.mtime
            ? new Date(item.attrs.mtime * 1000).toISOString()
            : new Date().toISOString(),
          permissions: `${isDirectory ? 'd' : isSymlink ? 'l' : '-'}${perms.symbolic}`,
          permissionsOctal: perms.octal,
          uid: item.attrs.uid,
          gid: item.attrs.gid,
        };
      })
    );

    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return { path: resolved, entries };
  }

  async readFile(remotePath: string): Promise<{ content: string; size: number }> {
    const sftp = await this.getSftp();
    const stat = await new Promise<{ size: number }>((resolve, reject) => {
      sftp.stat(remotePath, (err, st) => {
        if (err) reject(new Error(`无法读取文件属性: ${err.message}`));
        else resolve({ size: st.size ?? 0 });
      });
    });

    if (stat.size > MAX_EDIT_FILE_BYTES) {
      throw new Error(
        `文件大小为 ${(stat.size / (1024 * 1024)).toFixed(2)} MB，超过在线编辑上限 (2 MB)，请直接下载查看。`
      );
    }

    const content = await new Promise<string>((resolve, reject) => {
      const stream = sftp.createReadStream(remotePath);
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      stream.on('error', (err: Error) => reject(err));
      stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });

    return { content, size: stat.size };
  }

  async writeFile(
    remotePath: string,
    content: string
  ): Promise<{ success: boolean; error?: string }> {
    if (this.readOnly) return { success: false, error: '当前连接为只读模式。' };
    try {
      const sftp = await this.getSftp();
      await new Promise<void>((resolve, reject) => {
        const ws = sftp.createWriteStream(remotePath);
        ws.on('error', reject);
        ws.on('close', () => resolve());
        ws.end(Buffer.from(content, 'utf8'));
      });
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async mkdir(remotePath: string): Promise<{ success: boolean; error?: string }> {
    if (this.readOnly) return { success: false, error: '当前连接为只读模式。' };
    try {
      const sftp = await this.getSftp();
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(remotePath, (err) => (err ? reject(err) : resolve()));
      });
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async createFile(remotePath: string): Promise<{ success: boolean; error?: string }> {
    return this.writeFile(remotePath, '');
  }

  async rename(oldPath: string, newPath: string): Promise<{ success: boolean; error?: string }> {
    if (this.readOnly) return { success: false, error: '当前连接为只读模式。' };
    try {
      const sftp = await this.getSftp();
      await new Promise<void>((resolve, reject) => {
        sftp.rename(oldPath, newPath, (err) => (err ? reject(err) : resolve()));
      });
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async chmod(remotePath: string, modeOctal: string): Promise<{ success: boolean; error?: string }> {
    if (this.readOnly) return { success: false, error: '当前连接为只读模式。' };
    try {
      const parsed = parseInt(modeOctal.trim(), 8);
      if (Number.isNaN(parsed)) throw new Error('无效的八进制权限码（例如 755 或 644）');
      const sftp = await this.getSftp();
      await new Promise<void>((resolve, reject) => {
        sftp.chmod(remotePath, parsed, (err) => (err ? reject(err) : resolve()));
      });
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async removeRecursive(sftp: SFTPWrapper, targetPath: string): Promise<void> {
    const entries = await new Promise<Array<{ filename: string; attrs: { mode: number } }>>(
      (resolve, reject) => {
        sftp.readdir(targetPath, (err, list) =>
          err ? reject(err) : resolve(list as unknown as Array<{ filename: string; attrs: { mode: number } }>)
        );
      }
    );

    for (const item of entries) {
      const child = path.posix.join(targetPath, item.filename);
      const isDir = ((item.attrs.mode ?? 0) & 0o170000) === 0o040000;
      if (isDir) {
        await this.removeRecursive(sftp, child);
      } else {
        await new Promise<void>((resolve, reject) => {
          sftp.unlink(child, (err) => (err ? reject(err) : resolve()));
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      sftp.rmdir(targetPath, (err) => (err ? reject(err) : resolve()));
    });
  }

  async deleteEntry(
    remotePath: string,
    isDirectory: boolean
  ): Promise<{ success: boolean; error?: string }> {
    if (this.readOnly) return { success: false, error: '当前连接为只读模式。' };
    if (remotePath === '/' || remotePath.trim() === '') {
      return { success: false, error: '拒绝删除根目录。' };
    }
    try {
      const sftp = await this.getSftp();
      if (isDirectory) {
        await this.removeRecursive(sftp, remotePath);
      } else {
        await new Promise<void>((resolve, reject) => {
          sftp.unlink(remotePath, (err) => (err ? reject(err) : resolve()));
        });
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async uploadFile(
    localPath: string,
    remoteDir: string,
    onProgress?: (ev: SftpTransferProgress) => void
  ): Promise<void> {
    if (this.readOnly) throw new Error('当前连接为只读模式。');
    const sftp = await this.getSftp();
    const fileName = path.basename(localPath);
    const remotePath = path.posix.join(remoteDir, fileName);
    const totalBytes = fs.statSync(localPath).size;
    const transferId = uuidv4();

    await new Promise<void>((resolve, reject) => {
      sftp.fastPut(
        localPath,
        remotePath,
        {
          step: (transferred, _chunk, total) => {
            const denom = total || totalBytes || 1;
            onProgress?.({
              transferId,
              direction: 'upload',
              fileName,
              transferredBytes: transferred,
              totalBytes: denom,
              percent: Math.min(100, Math.round((transferred / denom) * 100)),
            });
          },
        },
        (err) => {
          if (err) {
            onProgress?.({
              transferId,
              direction: 'upload',
              fileName,
              transferredBytes: 0,
              totalBytes,
              percent: 0,
              done: true,
              error: err.message,
            });
            reject(err);
          } else {
            onProgress?.({
              transferId,
              direction: 'upload',
              fileName,
              transferredBytes: totalBytes,
              totalBytes,
              percent: 100,
              done: true,
            });
            resolve();
          }
        }
      );
    });
  }

  async downloadFile(
    remotePath: string,
    localPath: string,
    onProgress?: (ev: SftpTransferProgress) => void
  ): Promise<void> {
    const sftp = await this.getSftp();
    const fileName = path.posix.basename(remotePath);
    const transferId = uuidv4();

    await new Promise<void>((resolve, reject) => {
      sftp.fastGet(
        remotePath,
        localPath,
        {
          step: (transferred, _chunk, total) => {
            const denom = total || 1;
            onProgress?.({
              transferId,
              direction: 'download',
              fileName,
              transferredBytes: transferred,
              totalBytes: denom,
              percent: Math.min(100, Math.round((transferred / denom) * 100)),
            });
          },
        },
        (err) => {
          if (err) {
            onProgress?.({
              transferId,
              direction: 'download',
              fileName,
              transferredBytes: 0,
              totalBytes: 0,
              percent: 0,
              done: true,
              error: err.message,
            });
            reject(err);
          } else {
            onProgress?.({
              transferId,
              direction: 'download',
              fileName,
              transferredBytes: 1,
              totalBytes: 1,
              percent: 100,
              done: true,
            });
            resolve();
          }
        }
      );
    });
  }
}
