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

const parseSqlPort = (): number => {
  const parsed = Number.parseInt(String(process.env['SQL_PORT'] ?? ''), 10);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  return 5432;
};

const hasDatabaseUrl = (): boolean => Boolean(process.env['DATABASE_URL']?.trim());

const hasSqlFields = (): boolean =>
  Boolean(
    process.env['SQL_HOST'] &&
      process.env['SQL_USER'] &&
      process.env['SQL_PASSWORD'] &&
      process.env['SQL_DB_NAME'],
  );

const hasSqlEnv = (): boolean => hasDatabaseUrl() || hasSqlFields();

export const isDbConfigured: boolean = hasSqlEnv();

export const createPool = (): Pool => {
  if (!isDbConfigured) {
    return {
      query: async () => ({ rows: [] }),
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
      on: () => {},
    } as unknown as Pool;
  }

  if (!global._postgresPool) {
    const databaseUrl = process.env['DATABASE_URL']?.trim();
    const poolConfig = databaseUrl
      ? {
          connectionString: databaseUrl,
          max: 10,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 15000,
        }
      : {
          host: process.env['SQL_HOST'],
          port: parseSqlPort(),
          user: process.env['SQL_USER'],
          password: process.env['SQL_PASSWORD'],
          database: process.env['SQL_DB_NAME'],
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
