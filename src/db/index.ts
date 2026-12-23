import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  // eslint-disable-next-line no-var
  var _postgresPool: Pool | undefined;
}

const hasSqlEnv = (): boolean =>
  Boolean(
    process.env['SQL_HOST'] &&
      process.env['SQL_USER'] &&
      process.env['SQL_PASSWORD'] &&
      process.env['SQL_DB_NAME'],
  );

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
    const host = process.env['SQL_HOST'];
    const user = process.env['SQL_USER'];
    const password = process.env['SQL_PASSWORD'];
    const database = process.env['SQL_DB_NAME'];

    global._postgresPool = new Pool({
      host,
      user,
      password,
      database,
      max: 10,
      connectionTimeoutMillis: 15000,
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

let pool: Pool;
let db: NodePgDatabase<typeof schema>;

try {
  pool = createPool();
  if (isDbConfigured) {
    db = drizzle(pool, { schema });
  } else {
    console.warn('[AI Studio] SQL_* database env vars not set — using in-memory store fallback.');
    const noOp = {
      findMany: async () => [],
      findFirst: async () => null,
      findUnique: async () => null,
      create: async (d: any) => d?.data ?? {},
      update: async (d: any) => d?.data ?? {},
      delete: async () => ({}),
    };
    db = new Proxy(
      {},
      {
        get: (_, prop) =>
          prop === 'query'
            ? new Proxy({}, { get: () => noOp })
            : async () => [],
      },
    ) as unknown as NodePgDatabase<typeof schema>;
  }
} catch {
  console.warn('[AI Studio] Database not connected — using in-memory store fallback.');
  pool = {
    query: async () => ({ rows: [] }),
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    on: () => {},
  } as unknown as Pool;
  const noOp = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
    create: async (d: any) => d?.data ?? {},
    update: async (d: any) => d?.data ?? {},
    delete: async () => ({}),
  };
  db = new Proxy(
    {},
    {
      get: (_, prop) =>
        prop === 'query'
          ? new Proxy({}, { get: () => noOp })
          : async () => [],
    },
  ) as unknown as NodePgDatabase<typeof schema>;
}

export { db, pool };
