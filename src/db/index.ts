import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  // eslint-disable-next-line no-var
  var _postgresPool: Pool | undefined;
}

export const createPool = (): Pool => {
  if (!global._postgresPool) {
    const host = process.env['SQL_HOST'];
    const user = process.env['SQL_USER'];
    const password = process.env['SQL_PASSWORD'];
    const database = process.env['SQL_DB_NAME'];

    if (!host || !user || !password || !database) {
      console.error('Missing required SQL_* environment variables for PostgreSQL connection pool.');
    }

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

const pool = createPool();
export const db = drizzle(pool, { schema });
export { pool };
