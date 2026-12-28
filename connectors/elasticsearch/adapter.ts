import {
  buildTlsOptions,
  formatBytes,
  type ConnectionConfig,
  type EsAdapter,
  type EsDocumentHit,
  type EsIndexMeta,
  type EsRestRequest,
  type EsRestResponse,
  type EsSearchRequest,
  type EsSearchResponse,
} from '../../sdk/driver';
import http from 'node:http';
import https from 'node:https';
export class ElasticsearchAdapter implements EsAdapter {
  readonly kind = 'elasticsearch' as const;
  private readonly readOnly: boolean;
  private readonly useTls: boolean;
  private readonly agent?: https.Agent;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly effectiveHost: string,
    private readonly effectivePort: number
  ) {
    this.readOnly = Boolean(config.readOnly);
    this.useTls =
      Boolean(config.ssl?.enabled) || Boolean(config.uri?.toLowerCase().startsWith('https://'));
    if (this.useTls) {
      const tlsOpts = buildTlsOptions(
        config.ssl?.enabled ? config.ssl : { enabled: true, rejectUnauthorized: false }
      );
      this.agent = new https.Agent(tlsOpts as https.AgentOptions);
    }
  }

  private request(
    method: string,
    reqPath: string,
    body?: string
  ): Promise<{ status: number; data: unknown }> {
    const normalizedPath = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(body, 'utf8'));
    }
    if (this.config.apiKey && this.config.apiKey.trim()) {
      headers.Authorization = `ApiKey ${this.config.apiKey.trim()}`;
    } else if (this.config.username) {
      const creds = Buffer.from(
        `${this.config.username}:${this.config.password || ''}`,
        'utf8'
      ).toString('base64');
      headers.Authorization = `Basic ${creds}`;
    }

    const opts: https.RequestOptions = {
      hostname: this.effectiveHost || '127.0.0.1',
      port: this.effectivePort || 9200,
      path: normalizedPath,
      method,
      headers,
      timeout: this.config.connectionTimeoutMs || 15000,
      ...(this.agent ? { agent: this.agent } : {}),
    };

    return new Promise((resolve, reject) => {
      const transport = this.useTls ? https : http;
      const req = transport.request(opts, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 500;
          let parsed: unknown = text;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = text;
          }
          resolve({ status, data: parsed });
        });
      });
      req.on('timeout', () => req.destroy(new Error('Elasticsearch request timed out.')));
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  async connect(): Promise<void> {
    await this.ping();
  }

  async disconnect(): Promise<void> {
    this.agent?.destroy();
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const start = performance.now();
    const res = await this.request('GET', '/');
    if (res.status >= 400) {
      throw new Error(`Elasticsearch HTTP ${res.status}: ${JSON.stringify(res.data)}`);
    }
    const obj = res.data as { version?: { number?: string }; cluster_name?: string };
    const ver = obj?.version?.number ? `Elasticsearch ${obj.version.number}` : 'Elasticsearch';
    return { version: ver, latencyMs: Math.round(performance.now() - start) };
  }

  async getIndices(): Promise<EsIndexMeta[]> {
    const res = await this.request('GET', '/_cat/indices?format=json&bytes=b');
    if (res.status >= 400 || !Array.isArray(res.data)) {
      throw new Error(`Failed to list indices (HTTP ${res.status})`);
    }
    return (res.data as Array<Record<string, string>>)
      .map((item) => {
        const health = (item.health || 'unknown') as EsIndexMeta['health'];
        const bytes = Number(item['store.size']);
        return {
          name: item.index || '',
          health: ['green', 'yellow', 'red'].includes(health) ? health : 'unknown',
          status: item.status || 'open',
          docsCount: Number(item['docs.count'] || 0),
          storeSize: Number.isFinite(bytes) ? formatBytes(bytes) : item['store.size'] || '-',
          primaryShards: Number(item.pri || 0),
          replicas: Number(item.rep || 0),
        };
      })
      .sort((a, b) => {
        // User indices first, hidden dot-indices below
        const aSys = a.name.startsWith('.') ? 1 : 0;
        const bSys = b.name.startsWith('.') ? 1 : 0;
        if (aSys !== bSys) return aSys - bSys;
        return a.name.localeCompare(b.name);
      });
  }

  async search(req: EsSearchRequest): Promise<EsSearchResponse> {
    let bodyObj: Record<string, unknown> = { query: { match_all: {} } };
    if (req.queryJson && req.queryJson.trim()) {
      bodyObj = JSON.parse(req.queryJson);
    }
    const from = Math.max(0, (req.page - 1) * req.pageSize);
    const searchPayload = {
      ...bodyObj,
      from: bodyObj.from ?? from,
      size: bodyObj.size ?? req.pageSize,
    };

    const encIdx = encodeURIComponent(req.index);
    const [searchRes, mapRes, setRes] = await Promise.all([
      this.request('POST', `/${encIdx}/_search`, JSON.stringify(searchPayload)),
      this.request('GET', `/${encIdx}/_mapping`).catch(() => ({ status: 500, data: undefined })),
      this.request('GET', `/${encIdx}/_settings`).catch(() => ({ status: 500, data: undefined })),
    ]);

    if (searchRes.status >= 400) {
      const errObj = searchRes.data as { error?: { reason?: string } };
      throw new Error(errObj?.error?.reason || JSON.stringify(searchRes.data));
    }

    const d = searchRes.data as {
      took?: number;
      hits?: {
        total?: number | { value: number };
        hits?: Array<{
          _id: string;
          _index: string;
          _score: number | null;
          _source?: Record<string, unknown>;
        }>;
      };
    };

    const totalRaw = d.hits?.total;
    const total = typeof totalRaw === 'number' ? totalRaw : totalRaw?.value ?? 0;
    const hits: EsDocumentHit[] = (d.hits?.hits || []).map((h) => ({
      _id: h._id,
      _index: h._index,
      _score: h._score ?? null,
      _source: h._source ?? {},
    }));

    return {
      hits,
      total,
      tookMs: d.took ?? 0,
      mapping: mapRes.status < 400 ? (mapRes.data as Record<string, unknown>) : undefined,
      settings: setRes.status < 400 ? (setRes.data as Record<string, unknown>) : undefined,
    };
  }

  async indexDocument(
    index: string,
    docJson: string,
    id?: string
  ): Promise<{ success: boolean; id?: string; error?: string }> {
    if (this.readOnly) return { success: false, error: 'Connection is in read-only mode.' };
    try {
      JSON.parse(docJson);
      const encIdx = encodeURIComponent(index);
      const reqPath = id
        ? `/${encIdx}/_doc/${encodeURIComponent(id)}?refresh=wait_for`
        : `/${encIdx}/_doc?refresh=wait_for`;
      const res = await this.request(id ? 'PUT' : 'POST', reqPath, docJson);
      if (res.status >= 400) {
        return { success: false, error: JSON.stringify(res.data) };
      }
      const out = res.data as { _id?: string };
      return { success: true, id: out._id || id };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async deleteDocument(index: string, id: string): Promise<{ success: boolean; error?: string }> {
    if (this.readOnly) return { success: false, error: 'Connection is in read-only mode.' };
    try {
      const res = await this.request(
        'DELETE',
        `/${encodeURIComponent(index)}/_doc/${encodeURIComponent(id)}?refresh=wait_for`
      );
      if (res.status >= 400) {
        return { success: false, error: JSON.stringify(res.data) };
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async executeRest(req: EsRestRequest): Promise<EsRestResponse> {
    const start = performance.now();
    if (this.readOnly && ['PUT', 'DELETE'].includes(req.method)) {
      return {
        status: 403,
        ok: false,
        data: null,
        durationMs: 0,
        error: 'Connection is in read-only mode.',
      };
    }
    try {
      const res = await this.request(
        req.method,
        req.path,
        req.bodyJson?.trim() ? req.bodyJson : undefined
      );
      return {
        status: res.status,
        ok: res.status < 400,
        data: res.data,
        durationMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      return {
        status: 0,
        ok: false,
        data: null,
        durationMs: Math.round(performance.now() - start),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAllDocuments(index: string): Promise<Record<string, unknown>[]> {
    const res = await this.search({
      connectionId: this.config.id,
      index,
      page: 1,
      pageSize: 5000,
    });
    return res.hits.map((h) => ({ _id: h._id, ...h._source }));
  }
}
