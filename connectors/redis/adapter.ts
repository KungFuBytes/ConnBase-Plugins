import {
  buildTlsOptions,
  tokenizeRedisCommand,
  type ConnectionConfig,
  type RedisAdapter,
  type RedisCliResult,
  type RedisDbMeta,
  type RedisKeyDetail,
  type RedisKeyEntry,
  type RedisKeyType,
  type RedisMutationRequest,
  type RedisScanRequest,
  type RedisScanResponse,
  type RedisZSetMember,
} from '../../sdk/driver';
import Redis, { type RedisOptions } from 'ioredis';

function formatRedisReply(value: unknown, indent = 0): string {
  const pad = '  '.repeat(indent);
  if (value === null || value === undefined) return `${pad}(nil)`;
  if (typeof value === 'number') return `${pad}(integer) ${value}`;
  if (typeof value === 'string') return `${pad}${value}`;
  if (Buffer.isBuffer(value)) return `${pad}${value.toString('utf8')}`;
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}(empty array)`;
    return value
      .map((item, idx) => `${pad}${idx + 1}) ${formatRedisReply(item, indent + 1).trimStart()}`)
      .join('\n');
  }
  return `${pad}${JSON.stringify(value)}`;
}

export class IoredisAdapter implements RedisAdapter {
  readonly kind = 'redis' as const;
  private client: Redis | null = null;
  private readonly readOnly: boolean;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly effectiveHost: string,
    private readonly effectivePort: number
  ) {
    this.readOnly = Boolean(config.readOnly);
  }

  async connect(): Promise<void> {
    const tlsOpts = buildTlsOptions(this.config.ssl);
    const opts: RedisOptions = {
      host: this.effectiveHost || '127.0.0.1',
      port: this.effectivePort || 6379,
      username: this.config.username || undefined,
      password: this.config.password || undefined,
      db: this.config.redisDb ?? 0,
      connectTimeout: this.config.connectionTimeoutMs || 15000,
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      retryStrategy: () => null,
      ...(tlsOpts ? { tls: tlsOpts } : {}),
    };

    this.client = new Redis(opts);
    await this.client.connect();
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.quit().catch(() => this.client?.disconnect());
      this.client = null;
    }
  }

  private ensureClient(): Redis {
    if (!this.client) throw new Error('Redis client is not connected.');
    return this.client;
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const client = this.ensureClient();
    const start = performance.now();
    await client.ping();
    let version = 'Redis';
    try {
      const info = await client.info('server');
      const match = info.match(/redis_version:([^\r\n]+)/);
      if (match) version = `Redis ${match[1].trim()}`;
    } catch {
      // ignore if INFO is restricted
    }
    return { version, latencyMs: Math.round(performance.now() - start) };
  }

  async getDatabases(): Promise<RedisDbMeta[]> {
    const client = this.ensureClient();
    let dbCount = 16;
    try {
      const cfg = (await client.config('GET', 'databases')) as string[];
      if (Array.isArray(cfg) && cfg.length >= 2) {
        const parsed = parseInt(cfg[1], 10);
        if (Number.isFinite(parsed) && parsed > 0) dbCount = Math.min(parsed, 64);
      }
    } catch {
      dbCount = 16;
    }

    const keyCounts = new Map<number, number>();
    try {
      const keyspace = await client.info('keyspace');
      const regex = /^db(\d+):keys=(\d+)/gm;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(keyspace)) !== null) {
        keyCounts.set(parseInt(match[1], 10), parseInt(match[2], 10));
      }
    } catch {
      // ignore
    }

    const dbs: RedisDbMeta[] = [];
    for (let i = 0; i < dbCount; i++) {
      dbs.push({ index: i, keyCount: keyCounts.get(i) ?? 0 });
    }
    return dbs;
  }

  async scanKeys(req: RedisScanRequest): Promise<RedisScanResponse> {
    const client = this.ensureClient();
    const start = performance.now();
    await client.select(req.db);

    const pattern = req.pattern?.trim() || '*';
    const cursor = req.cursor || '0';
    const count = req.count || 200;

    const [nextCursor, rawKeys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', count);
    const totalDbSize = await client.dbsize();

    const keys: RedisKeyEntry[] = [];
    if (rawKeys.length > 0) {
      const pipeline = client.pipeline();
      for (const key of rawKeys) {
        pipeline.type(key);
        pipeline.ttl(key);
      }
      const pipeResults = await pipeline.exec();
      for (let i = 0; i < rawKeys.length; i++) {
        const typeRes = pipeResults?.[i * 2]?.[1];
        const ttlRes = pipeResults?.[i * 2 + 1]?.[1];
        keys.push({
          key: rawKeys[i],
          type: (typeof typeRes === 'string' ? typeRes : 'unknown') as RedisKeyType,
          ttl: typeof ttlRes === 'number' ? ttlRes : -1,
        });
      }
    }

    return {
      cursor: nextCursor,
      keys,
      totalDbSize,
      durationMs: Math.round(performance.now() - start),
    };
  }

  async getKeyDetail(db: number, key: string): Promise<RedisKeyDetail> {
    const client = this.ensureClient();
    await client.select(db);

    const [keyType, ttl] = await Promise.all([client.type(key), client.ttl(key)]);
    let memoryUsage: number | undefined;
    try {
      const mem = await client.call('MEMORY', 'USAGE', key);
      if (typeof mem === 'number') memoryUsage = mem;
    } catch {
      memoryUsage = undefined;
    }

    const type = keyType as RedisKeyType;
    if (type === 'string') {
      const val = await client.get(key);
      return {
        key,
        db,
        type,
        ttl,
        memoryUsage,
        length: val ? Buffer.byteLength(val, 'utf8') : 0,
        value: val ?? '',
      };
    }

    if (type === 'hash') {
      const val = await client.hgetall(key);
      return {
        key,
        db,
        type,
        ttl,
        memoryUsage,
        length: Object.keys(val).length,
        value: val,
      };
    }

    if (type === 'list') {
      const [val, len] = await Promise.all([client.lrange(key, 0, 999), client.llen(key)]);
      return { key, db, type, ttl, memoryUsage, length: len, value: val };
    }

    if (type === 'set') {
      const [val, len] = await Promise.all([client.smembers(key), client.scard(key)]);
      return { key, db, type, ttl, memoryUsage, length: len, value: val };
    }

    if (type === 'zset') {
      const [raw, len] = await Promise.all([
        client.zrange(key, 0, 999, 'WITHSCORES'),
        client.zcard(key),
      ]);
      const members: RedisZSetMember[] = [];
      for (let i = 0; i < raw.length; i += 2) {
        members.push({ member: raw[i], score: Number(raw[i + 1]) });
      }
      return { key, db, type, ttl, memoryUsage, length: len, value: members };
    }

    return { key, db, type, ttl, memoryUsage, length: 0, value: null };
  }

  async mutateKey(
    mutation: RedisMutationRequest
  ): Promise<{ success: boolean; message?: string; error?: string }> {
    if (this.readOnly) {
      return { success: false, error: 'Connection is in read-only mode.' };
    }
    try {
      const client = this.ensureClient();
      await client.select(mutation.db);

      switch (mutation.action) {
        case 'setString':
          if (mutation.ttl && mutation.ttl > 0) {
            await client.set(mutation.key, mutation.value, 'EX', mutation.ttl);
          } else {
            await client.set(mutation.key, mutation.value);
          }
          return { success: true, message: 'String value saved' };

        case 'setHashField':
          await client.hset(mutation.key, mutation.field, mutation.value);
          return { success: true, message: `Hash field "${mutation.field}" updated` };

        case 'delHashField':
          await client.hdel(mutation.key, mutation.field);
          return { success: true, message: `Hash field "${mutation.field}" deleted` };

        case 'pushList':
          if (mutation.direction === 'left') {
            await client.lpush(mutation.key, mutation.value);
          } else {
            await client.rpush(mutation.key, mutation.value);
          }
          return { success: true, message: 'List element pushed' };

        case 'setListIndex':
          await client.lset(mutation.key, mutation.index, mutation.value);
          return { success: true, message: `List index ${mutation.index} updated` };

        case 'removeListValue':
          await client.lrem(mutation.key, 1, mutation.value);
          return { success: true, message: 'List element removed' };

        case 'addSetMember':
          await client.sadd(mutation.key, mutation.member);
          return { success: true, message: 'Set member added' };

        case 'remSetMember':
          await client.srem(mutation.key, mutation.member);
          return { success: true, message: 'Set member removed' };

        case 'addZSetMember':
          await client.zadd(mutation.key, mutation.score, mutation.member);
          return { success: true, message: 'Sorted Set member saved' };

        case 'remZSetMember':
          await client.zrem(mutation.key, mutation.member);
          return { success: true, message: 'Sorted Set member removed' };

        case 'setTtl':
          if (mutation.ttl < 0) {
            await client.persist(mutation.key);
            return { success: true, message: 'TTL cleared (key persisted)' };
          }
          await client.expire(mutation.key, mutation.ttl);
          return { success: true, message: `TTL set to ${mutation.ttl}s` };

        case 'renameKey':
          await client.rename(mutation.key, mutation.newKey);
          return { success: true, message: `Key renamed to ${mutation.newKey}` };

        case 'deleteKey':
          await client.del(mutation.key);
          return { success: true, message: `Key "${mutation.key}" deleted` };
      }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async executeCommand(db: number, commandLine: string): Promise<RedisCliResult> {
    const start = performance.now();
    const tokens = tokenizeRedisCommand(commandLine.trim());
    if (tokens.length === 0) {
      return { command: commandLine, output: '', durationMs: 0 };
    }

    const [cmd, ...args] = tokens;
    const upperCmd = cmd.toUpperCase();
    const writeCmds = new Set([
      'SET', 'DEL', 'UNLINK', 'FLUSHDB', 'FLUSHALL', 'HSET', 'HDEL', 'LPUSH', 'RPUSH', 'LPOP',
      'RPOP', 'SADD', 'SREM', 'ZADD', 'ZREM', 'INCR', 'DECR', 'EXPIRE', 'PERSIST', 'RENAME',
    ]);

    if (this.readOnly && writeCmds.has(upperCmd)) {
      return {
        command: commandLine,
        output: '(error) Connection is in read-only mode.',
        durationMs: Math.round(performance.now() - start),
        isError: true,
      };
    }

    try {
      const client = this.ensureClient();
      await client.select(db);
      const res = await client.call(cmd, ...args);
      return {
        command: commandLine,
        output: formatRedisReply(res),
        raw: res,
        durationMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      return {
        command: commandLine,
        output: `(error) ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Math.round(performance.now() - start),
        isError: true,
      };
    }
  }

  async deleteByPattern(
    db: number,
    pattern: string
  ): Promise<{ success: boolean; deletedCount: number; error?: string }> {
    if (this.readOnly) {
      return { success: false, deletedCount: 0, error: 'Connection is in read-only mode.' };
    }
    const trimmed = pattern.trim();
    if (!trimmed) {
      return { success: false, deletedCount: 0, error: 'Pattern cannot be empty.' };
    }
    try {
      const client = this.ensureClient();
      await client.select(db);
      let cursor = '0';
      let deletedCount = 0;
      do {
        const [nextCursor, batch] = await client.scan(cursor, 'MATCH', trimmed, 'COUNT', 500);
        cursor = nextCursor;
        if (batch.length > 0) {
          const removed = await client.unlink(...batch);
          deletedCount += removed;
        }
      } while (cursor !== '0');
      return { success: true, deletedCount };
    } catch (err) {
      return {
        success: false,
        deletedCount: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
