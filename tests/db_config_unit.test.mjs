import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDatabaseUrl, resolveDbConfig, parseSqlPort } from '../src/db/index.ts';

test('parseDatabaseUrl correctly identifies valid and invalid URLs', () => {
  // Invalid strings
  assert.equal(parseDatabaseUrl('base').valid, false);
  assert.equal(parseDatabaseUrl('').valid, false);
  assert.equal(parseDatabaseUrl('   ').valid, false);
  assert.equal(parseDatabaseUrl('http://localhost:5432/mp').valid, false);
  assert.equal(parseDatabaseUrl('postgresql://user:pass@bad host/mp').valid, false); // contains whitespace
  assert.equal(parseDatabaseUrl('postgresql:///mp').valid, false); // missing host and no unix socket

  // Valid strings
  const v1 = parseDatabaseUrl('postgresql://user:pass@localhost:5432/mp');
  assert.equal(v1.valid, true);
  assert.equal(v1.connectionString, 'postgresql://user:pass@localhost:5432/mp');

  const v2 = parseDatabaseUrl('postgres://user@/mp?host=/cloudsql/proj:reg:inst');
  assert.equal(v2.valid, true);
});

test('resolveDbConfig handles malformed DATABASE_URL by falling back to fields or none', () => {
  // DATABASE_URL="base" without SQL_* fields
  const config1 = resolveDbConfig({ DATABASE_URL: 'base' });
  assert.equal(config1.mode, 'none');
  assert.ok(config1.warning);

  // DATABASE_URL="base" with valid SQL_* fields
  const config2 = resolveDbConfig({
    DATABASE_URL: 'base',
    SQL_HOST: '127.0.0.1',
    SQL_USER: 'postgres',
    SQL_PASSWORD: 'secretpassword',
    SQL_DB_NAME: 'marketpulse',
  });
  assert.equal(config2.mode, 'fields');
  assert.equal(config2.host, '127.0.0.1');
  assert.ok(config2.warning);
});

test('parseSqlPort validates port correctly', () => {
  assert.equal(parseSqlPort('5432'), 5432);
  assert.equal(parseSqlPort('abc'), 5432);
  assert.equal(parseSqlPort('999999'), 5432);
});
