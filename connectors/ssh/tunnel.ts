import fs from 'node:fs';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { Client, type ConnectConfig } from 'ssh2';
import type { SSHConfig, ActiveSshTunnel } from '../../sdk/driver';

const fault = (code: string, fingerprint?: string) => Object.assign(new Error(code), {code, fingerprint});

export async function createSshHub(ssh: SSHConfig, timeoutMs = 15000, signal?: AbortSignal) {
  if (!ssh.enabled || !ssh.host.trim() || !ssh.username.trim()) throw fault('SSH_ERROR');
  signal?.throwIfAborted();
  const client = new Client();
  let rejection: Error | undefined;
  const options: ConnectConfig = {
    host: ssh.host.trim(), port: ssh.port || 22, username: ssh.username, readyTimeout: timeoutMs,
    keepaliveInterval: 15000, keepaliveCountMax: 3,
    hostVerifier: (key: Buffer) => {
      const fingerprint='SHA256:'+createHash('sha256').update(key).digest('base64').replace(/=+$/,'');
      if (ssh.hostFingerprint === fingerprint) return true;
      rejection = ssh.hostFingerprint ? fault('SSH_HOST_CHANGED') : fault('SSH_TRUST_REQUIRED',fingerprint);
      return false;
    },
  };
  if (ssh.authMethod === 'privateKey') {
    try {
      options.privateKey = ssh.privateKey?.trim() ? ssh.privateKey : fs.readFileSync(ssh.privateKeyPath || '');
      if (ssh.passphrase) options.passphrase = ssh.passphrase;
    } catch { throw fault('SSH_KEY'); }
  } else options.password = ssh.password || '';

  const channels = new Set<(failure: Error) => void>();
  let failure: Error | undefined;
  let pendingReject: ((error: Error) => void) | undefined;
  const abort = () => lose(fault('SSH_CLOSED'));
  const timeout = setTimeout(() => lose(fault('SSH_TIMEOUT')), timeoutMs);
  function lose(error: Error) {
    if (failure) return;
    failure = rejection || error;
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    pendingReject?.(failure);
    for (const notify of channels) notify(failure);
    client.end();
    client.destroy();
  }
  signal?.addEventListener('abort',abort,{once:true});
  client.on('error', err => {
    const {level, code} = err as Error & {level?:string;code?:string};
    if (level==='client-authentication') lose(fault('SSH_AUTH'));
    else if (code==='ENOTFOUND'||code==='EAI_AGAIN') lose(fault(code));
    else lose(fault(level==='client-timeout'?'SSH_TIMEOUT':'SSH_ERROR'));
  });
  client.once('end',abort).once('close',abort);
  await new Promise<void>((ready,reject) => {
    pendingReject = reject;
    client.once('ready', () => {
      clearTimeout(timeout);
      pendingReject=undefined;
      ready();
    });
    try { client.connect(options); }
    catch { lose(fault(ssh.authMethod==='privateKey'?'SSH_KEY':'SSH_ERROR')); }
  });
  return {
    close: abort,
    get failure() { return failure; },
    async forward(host:string, port:number, timeout:number, signal?:AbortSignal, onLost?:()=>void) {
      if (failure) throw failure;
      return forward(client,channels,host,port,timeout,signal,onLost);
    }
  };
}

export async function createSshTunnel(
  ssh: SSHConfig, remoteHost: string, remotePort: number, timeoutMs = 15000,
  signal?: AbortSignal, onLost?: () => void,
): Promise<ActiveSshTunnel> {
  const hub = await createSshHub(ssh, timeoutMs, signal);
  try {
    const tunnel = await hub.forward(remoteHost, remotePort, timeoutMs, signal, onLost);
    const close = tunnel.close;
    tunnel.close = async () => { try { await close(); } finally { hub.close(); } };
    return tunnel;
  } catch (error) { hub.close(); throw error; }
}

async function forward(client:Client, channels:Set<(failure:Error)=>void>, remoteHost:string, remotePort:number,
  timeoutMs:number, signal?:AbortSignal, onLost?:()=>void):Promise<ActiveSshTunnel> {
  signal?.throwIfAborted();
  const sockets = new Set<net.Socket>();
  let closed = false, bound = false;
  let cleanup: Promise<void> | undefined;
  let pendingReject: ((error: Error) => void) | undefined;
  const server = net.createServer(socket => {
    if (closed) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    const failForward = () => {
      tunnel.failure = fault('SSH_FORWARD');
      socket.destroy();
    };
    socket.setTimeout(timeoutMs, failForward);
    try {
      client.forwardOut('127.0.0.1', socket.remotePort || 0, remoteHost, remotePort, (err, stream) => {
        socket.setTimeout(0);
        socket.off('timeout',failForward);
        if (err) { failForward(); return; }
        stream.on('error', () => socket.destroy());
        if (closed || socket.destroyed) { stream.destroy(); return; }
        stream.once('close', () => socket.destroy());
        socket.once('close', () => stream.destroy());
        socket.pipe(stream).pipe(socket);
      });
    } catch { failForward(); }
  });

  const close = () => {
    if (cleanup) return cleanup;
    closed = true;
    channels.delete(lost);
    signal?.removeEventListener('abort',abort);
    clearTimeout(timeout);
    cleanup = new Promise<void>(done => {
      for (const socket of sockets) socket.destroy();
      if (server.listening) server.close(() => done());
      else done();
    });
    return cleanup;
  };
  const tunnel: ActiveSshTunnel = { localHost:'127.0.0.1', localPort:0, close };
  const lost = (err: Error) => {
    if (closed) return;
    tunnel.failure = err;
    pendingReject?.(tunnel.failure);
    void close();
    if (bound) onLost?.();
  };
  const abort = () => lost(fault('SSH_CLOSED'));
  const timeout = setTimeout(() => lost(fault('SSH_TIMEOUT')), timeoutMs);
  signal?.addEventListener('abort',abort,{once:true});
  channels.add(lost);
  server.on('error', () => lost(fault('SSH_ERROR')));
  try {
    await new Promise<void>((ready, reject) => {
      pendingReject = reject;
      server.listen(0, tunnel.localHost, () => {
          if (closed) {server.close(); return;}
          const address=server.address();
          if (!address || typeof address==='string') return lost(fault('SSH_ERROR'));
          tunnel.localPort=address.port;
          pendingReject=undefined;
          clearTimeout(timeout);
          bound=true;
          ready();
      });
    });
    return tunnel;
  } catch (error) {
    await close();
    throw error;
  }
}
