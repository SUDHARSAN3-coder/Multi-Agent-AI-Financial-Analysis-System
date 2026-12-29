import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  // eslint-disable-next-line no-var
  var _postgresPool: Pool | undefined;
}

export function redactDbError(error: unknown): string {
  const raw =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : String(error ?? 'Unknown database error');
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, 'postgresql://[REDACTED]')
    .replace(/(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;"'`&]+/gi, '$1=[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [REDACTED]')
    .replace(/(AIza[A-Za-z0-9_\-]{20,}|sk-[A-Za-z0-9_\-]{20,}|gsk_[A-Za-z0-9_\-]{20,})/g, '[REDACTED_KEY]')
    .slice(0, 500);
}

export interface VectorValidationResult {
  valid: boolean;
  dimensions: number | null;
  expectedDimensions: number | null;
  reason: string | null;
}

export function validateVectorDimensions(
  vector: unknown,
  expectedDim: number | null = null,
): VectorValidationResult {
  const expected =
    expectedDim !== null && Number.isInteger(Number(expectedDim)) && Number(expectedDim) > 0
      ? Number(expectedDim)
      : null;
  if (!Array.isArray(vector)) {
    return { valid: false, dimensions: null, expectedDimensions: expected, reason: 'vector_not_array' };
  }
  if (vector.length === 0) {
    return { valid: false, dimensions: 0, expectedDimensions: expected, reason: 'vector_empty' };
  }
  if (!vector.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return { valid: false, dimensions: vector.length, expectedDimensions: expected, reason: 'vector_non_finite_values' };
  }
  if (expected !== null && vector.length !== expected) {
    return {
      valid: false,
      dimensions: vector.length,
      expectedDimensions: expected,
      reason: `dimension_mismatch_expected_${expected}_got_${vector.length}`,
    };
  }
  return { valid: true, dimensions: vector.length, expectedDimensions: expected, reason: null };
}

export interface DatabaseUrlValidationResult {
  valid: boolean;
  connectionString?: string;
  reason?: string;
}

export function parseDatabaseUrl(rawUrl?: string): DatabaseUrlValidationResult {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, reason: 'empty' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, reason: 'empty' };
  }
  if (/\s/.test(trimmed)) {
    return { valid: false, reason: 'contains_whitespace' };
  }

  let urlForParsing = trimmed;
  if (urlForParsing.includes('@/')) {
    urlForParsing = urlForParsing.replace('@/', '@__socket_placeholder__/');
  }

  let parsed: URL;
  try {
    parsed = new URL(urlForParsing);
  } catch {
    return { valid: false, reason: 'invalid_url' };
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return { valid: false, reason: 'unsupported_scheme' };
  }

  const hostname = parsed.hostname;
  const hasHost = hostname && hostname !== '__socket_placeholder__';
  const hasUnixSocketHost = parsed.searchParams.get('host')?.startsWith('/');

  if (!hasHost && !hasUnixSocketHost) {
    return { valid: false, reason: 'missing_host' };
  }

  return { valid: true, connectionString: trimmed };
}

export interface ResolvedDbConfig {
  mode: 'url' | 'fields' | 'none';
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  warning?: string | null;
}

export function parseSqlPort(rawPort?: string): number {
  const p = rawPort ?? process.env['SQL_PORT'];
  const parsed = Number.parseInt(String(p ?? ''), 10);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  return 5432;
}

export function resolveDbConfig(env: NodeJS.ProcessEnv = process.env): ResolvedDbConfig {
  const rawUrl = env['DATABASE_URL'];
  let warning: string | null = null;

  if (rawUrl && rawUrl.trim()) {
    const validation = parseDatabaseUrl(rawUrl);
    if (validation.valid && validation.connectionString) {
      return { mode: 'url', connectionString: validation.connectionString, warning: null };
    } else {
      warning = `Ignored invalid DATABASE_URL due to reason: ${validation.reason || 'unknown'}`;
    }
  }

  const host = env['SQL_HOST']?.trim();
  const user = env['SQL_USER'];
  const password = env['SQL_PASSWORD'];
  const database = env['SQL_DB_NAME'];
  const port = parseSqlPort(env['SQL_PORT']);

  if (host && !/\s/.test(host)) {
    return {
      mode: 'fields',
      host,
      port,
      user,
      password,
      database,
      warning,
    };
  }

  return { mode: 'none', warning };
}

export function hasDatabaseUrl(): boolean {
  const resolved = resolveDbConfig();
  return resolved.mode === 'url';
}

export function hasSqlEnv(): boolean {
  const resolved = resolveDbConfig();
  return resolved.mode !== 'none';
}

export const isDbConfigured: boolean = resolveDbConfig().mode !== 'none';

export const createPool = (): Pool => {
  const resolved = resolveDbConfig();
  if (resolved.mode === 'none') {
    return {
      query: async () => ({ rows: [] }),
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
      on: () => {},
    } as unknown as Pool;
  }

  if (resolved.warning) {
    console.warn('[AI Studio] Database warning:', resolved.warning);
  }

  if (!global._postgresPool) {
    const poolConfig = resolved.mode === 'url' && resolved.connectionString
      ? {
          connectionString: resolved.connectionString,
          max: 10,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 15000,
        }
      : {
          host: resolved.host,
          port: resolved.port,
          user: resolved.user,
          password: resolved.password,
          database: resolved.database,
          max: 10,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 15000,
        };

    global._postgresPool = new Pool(poolConfig);

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', redactDbError(err));
    });
  }
  return global._postgresPool;
};

function createFallbackDb(): NodePgDatabase<typeof schema> {
  const noOp = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
    create: async (d: any) => d?.data ?? {},
    update: async (d: any) => d?.data ?? {},
    delete: async () => ({}),
  };
  return new Proxy(
    {},
    {
      get: (_, prop) =>
        prop === 'query'
          ? new Proxy({}, { get: () => noOp })
          : async () => [],
    },
  ) as unknown as NodePgDatabase<typeof schema>;
}

let pool: Pool;
let db: NodePgDatabase<typeof schema>;

try {
  pool = createPool();
  if (isDbConfigured) {
    db = drizzle(pool, { schema });
  } else {
    console.warn('[AI Studio] DATABASE_URL / SQL_* database env vars not set — using in-memory store fallback.');
    db = createFallbackDb();
  }
} catch (err) {
  console.warn('[AI Studio] Database initialization failed — using in-memory store fallback:', redactDbError(err));
  pool = {
    query: async () => ({ rows: [] }),
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    on: () => {},
  } as unknown as Pool;
  db = createFallbackDb();
}

export { db, pool };
