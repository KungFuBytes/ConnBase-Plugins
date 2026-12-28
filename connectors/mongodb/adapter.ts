import {
  type ConnectionConfig,
  type MongoAdapter,
  type MongoCommandRequest,
  type MongoCommandResponse,
  type MongoDatabaseMeta,
  type MongoFindRequest,
  type MongoFindResponse,
  type MongoIndexMeta,
} from '../../sdk/driver';
import { MongoClient, ObjectId, type Document, type MongoClientOptions } from 'mongodb';

function serializeDoc(doc: unknown): unknown {
  if (doc === null || doc === undefined) return doc;
  if (doc instanceof ObjectId) {
    return doc.toHexString();
  }
  if (doc instanceof Date) {
    return doc.toISOString();
  }
  if (Array.isArray(doc)) {
    return doc.map(serializeDoc);
  }
  if (typeof doc === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc as Record<string, unknown>)) {
      out[k] = serializeDoc(v);
    }
    return out;
  }
  return doc;
}

function parseJsonSafe<T = Record<string, unknown>>(text?: string, fallback?: T): T {
  if (!text || !text.trim()) return (fallback ?? {}) as T;
  return JSON.parse(text) as T;
}

function normalizeMongoId(idValue: unknown): unknown {
  if (typeof idValue === 'string' && /^[a-fA-F0-9]{24}$/.test(idValue)) {
    return new ObjectId(idValue);
  }
  return idValue;
}

export class MongodbAdapter implements MongoAdapter {
  readonly kind = 'mongodb' as const;
  private client: MongoClient | null = null;
  private readonly readOnly: boolean;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly effectiveHost: string,
    private readonly effectivePort: number,
    private readonly viaSsh: boolean
  ) {
    this.readOnly = Boolean(config.readOnly);
  }

  private buildUri(): string {
    if (this.config.uri && this.config.uri.trim() && !this.viaSsh) {
      return this.config.uri.trim();
    }
    const host = this.effectiveHost || '127.0.0.1';
    const port = this.effectivePort || 27017;
    const auth =
      this.config.username
        ? `${encodeURIComponent(this.config.username)}:${encodeURIComponent(this.config.password || '')}@`
        : '';
    const dbPart = this.config.database ? `/${encodeURIComponent(this.config.database)}` : '';
    const params = new URLSearchParams();
    if (this.config.authSource) {
      params.set('authSource', this.config.authSource);
    }
    if (this.viaSsh) {
      params.set('directConnection', 'true');
    }
    const qs = params.toString();
    return `mongodb://${auth}${host}:${port}${dbPart}${qs ? `?${qs}` : ''}`;
  }

  async connect(): Promise<void> {
    const uri = this.buildUri();
    const opts: MongoClientOptions = {
      serverSelectionTimeoutMS: this.config.connectionTimeoutMs || 15000,
      connectTimeoutMS: this.config.connectionTimeoutMs || 15000,
    };
    if (this.config.ssl?.enabled) {
      opts.tls = true;
      opts.tlsAllowInvalidCertificates = !this.config.ssl.rejectUnauthorized;
      if (this.config.ssl.caPath) opts.tlsCAFile = this.config.ssl.caPath;
      if (this.config.ssl.certPath) opts.tlsCertificateKeyFile = this.config.ssl.certPath;
    }

    this.client = new MongoClient(uri, opts);
    await this.client.connect();
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }

  private ensureClient(): MongoClient {
    if (!this.client) throw new Error('MongoDB client is not connected.');
    return this.client;
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const client = this.ensureClient();
    const start = performance.now();
    const admin = client.db(this.config.database || 'admin');
    await admin.command({ ping: 1 });
    let version = 'MongoDB';
    try {
      const info = await admin.command({ buildInfo: 1 });
      if (info.version) version = `MongoDB ${info.version}`;
    } catch {
      // Non-admin users may not have buildInfo privilege
    }
    return { version, latencyMs: Math.round(performance.now() - start) };
  }

  async getDatabases(): Promise<MongoDatabaseMeta[]> {
    const client = this.ensureClient();
    let dbEntries: Array<{ name: string; sizeOnDisk?: number }> = [];

    try {
      const res = await client.db('admin').admin().listDatabases();
      dbEntries = res.databases
        .filter((d) => !['admin', 'local', 'config'].includes(d.name) || d.name === this.config.database)
        .map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk }));
    } catch {
      if (this.config.database) {
        dbEntries = [{ name: this.config.database }];
      } else {
        dbEntries = [{ name: 'test' }];
      }
    }

    const result: MongoDatabaseMeta[] = [];
    for (const d of dbEntries) {
      const db = client.db(d.name);
      const colInfos = await db.listCollections().toArray();
      const collections = await Promise.all(
        colInfos
          .filter((c) => !c.name.startsWith('system.'))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(async (c) => {
            let count: number | undefined;
            try {
              count = await db.collection(c.name).estimatedDocumentCount();
            } catch {
              count = undefined;
            }
            return { name: c.name, documentCount: count };
          })
      );
      result.push({ name: d.name, sizeOnDisk: d.sizeOnDisk, collections });
    }

    return result;
  }

  async findDocuments(req: MongoFindRequest): Promise<MongoFindResponse> {
    const client = this.ensureClient();
    const start = performance.now();
    const col = client.db(req.database).collection(req.collection);

    const filter = parseJsonSafe<Document>(req.filterJson, {});
    const sort = parseJsonSafe<Document>(req.sortJson, {});
    const projection = parseJsonSafe<Document>(req.projectionJson, {});

    const skip = Math.max(0, (req.page - 1) * req.pageSize);
    let cursor = col.find(filter);
    if (Object.keys(projection).length > 0) cursor = cursor.project(projection);
    if (Object.keys(sort).length > 0) cursor = cursor.sort(sort);

    const [docs, totalCount, rawIndexes] = await Promise.all([
      cursor.skip(skip).limit(req.pageSize).toArray(),
      col.countDocuments(filter),
      col.indexes().catch(() => []),
    ]);

    const indexes: MongoIndexMeta[] = rawIndexes.map((idx) => ({
      name: String(idx.name ?? ''),
      key: (idx.key ?? {}) as Record<string, unknown>,
      unique: Boolean(idx.unique),
    }));

    return {
      documents: docs.map((d) => serializeDoc(d) as Record<string, unknown>),
      totalCount,
      page: req.page,
      pageSize: req.pageSize,
      durationMs: Math.round(performance.now() - start),
      indexes,
    };
  }

  async insertDocument(
    database: string,
    collection: string,
    docJson: string
  ): Promise<{ success: boolean; insertedId?: string; error?: string }> {
    if (this.readOnly) return { success: false, error: 'Connection is in read-only mode.' };
    try {
      const client = this.ensureClient();
      const doc = parseJsonSafe<Document>(docJson);
      const res = await client.db(database).collection(collection).insertOne(doc);
      return { success: true, insertedId: String(res.insertedId) };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async updateDocument(
    database: string,
    collection: string,
    idValue: unknown,
    docJson: string
  ): Promise<{ success: boolean; modifiedCount?: number; error?: string }> {
    if (this.readOnly) return { success: false, error: 'Connection is in read-only mode.' };
    try {
      const client = this.ensureClient();
      const doc = parseJsonSafe<Document>(docJson);
      delete doc._id;
      const col = client.db(database).collection(collection);
      const normalizedId = normalizeMongoId(idValue);
      let res = await col.replaceOne({ _id: normalizedId as never }, doc);
      if (res.matchedCount === 0 && normalizedId !== idValue) {
        res = await col.replaceOne({ _id: idValue as never }, doc);
      }
      return { success: true, modifiedCount: res.modifiedCount };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async deleteDocument(
    database: string,
    collection: string,
    idValue: unknown
  ): Promise<{ success: boolean; deletedCount?: number; error?: string }> {
    if (this.readOnly) return { success: false, error: 'Connection is in read-only mode.' };
    try {
      const client = this.ensureClient();
      const col = client.db(database).collection(collection);
      const normalizedId = normalizeMongoId(idValue);
      let res = await col.deleteOne({ _id: normalizedId as never });
      if (res.deletedCount === 0 && normalizedId !== idValue) {
        res = await col.deleteOne({ _id: idValue as never });
      }
      return { success: true, deletedCount: res.deletedCount };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async executeCommand(req: MongoCommandRequest): Promise<MongoCommandResponse> {
    const start = performance.now();
    try {
      const client = this.ensureClient();
      const db = client.db(req.database);
      const payload = parseJsonSafe<unknown>(req.payloadJson, {});

      if (
        this.readOnly &&
        ['insertOne', 'updateOne', 'deleteOne'].includes(req.operation)
      ) {
        throw new Error('Connection is in read-only mode.');
      }

      if (req.operation === 'command') {
        const res = await db.command(payload as Document);
        return {
          success: true,
          data: serializeDoc(res),
          durationMs: Math.round(performance.now() - start),
          message: 'Command executed successfully',
        };
      }

      if (!req.collection) {
        throw new Error('Collection name is required for this operation.');
      }
      const col = db.collection(req.collection);

      if (req.operation === 'find') {
        const docs = await col.find(payload as Document).limit(200).toArray();
        return {
          success: true,
          data: serializeDoc(docs),
          durationMs: Math.round(performance.now() - start),
          message: `${docs.length} documents returned`,
        };
      }

      if (req.operation === 'aggregate') {
        const pipeline = Array.isArray(payload) ? (payload as Document[]) : [payload as Document];
        const docs = await col.aggregate(pipeline).toArray();
        return {
          success: true,
          data: serializeDoc(docs),
          durationMs: Math.round(performance.now() - start),
          message: `${docs.length} aggregated documents returned`,
        };
      }

      if (req.operation === 'insertOne') {
        const res = await col.insertOne(payload as Document);
        return {
          success: true,
          data: serializeDoc(res),
          durationMs: Math.round(performance.now() - start),
          message: `Inserted document ${String(res.insertedId)}`,
        };
      }

      if (req.operation === 'updateOne') {
        const p = payload as { filter?: Document; update?: Document };
        const res = await col.updateOne(p.filter || {}, p.update || {});
        return {
          success: true,
          data: res,
          durationMs: Math.round(performance.now() - start),
          message: `Matched ${res.matchedCount}, modified ${res.modifiedCount}`,
        };
      }

      if (req.operation === 'deleteOne') {
        const res = await col.deleteOne(payload as Document);
        return {
          success: true,
          data: res,
          durationMs: Math.round(performance.now() - start),
          message: `Deleted ${res.deletedCount} document(s)`,
        };
      }

      throw new Error(`Unsupported operation: ${req.operation}`);
    } catch (err) {
      return {
        success: false,
        data: null,
        durationMs: Math.round(performance.now() - start),
        message: 'Command failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAllDocuments(database: string, collection: string): Promise<Record<string, unknown>[]> {
    const client = this.ensureClient();
    const docs = await client.db(database).collection(collection).find({}).limit(50000).toArray();
    return docs.map((d) => serializeDoc(d) as Record<string, unknown>);
  }
}
