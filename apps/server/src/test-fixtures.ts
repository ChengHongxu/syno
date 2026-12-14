import type { Pool, QueryResultRow } from "pg";
import { withSystemClient } from "@syno/db";

export function queryFixture<T extends QueryResultRow = QueryResultRow>(pool: Pool, sql: string, values?: unknown[]) {
  return withSystemClient(pool, (client) => client.query<T>(sql, values));
}
