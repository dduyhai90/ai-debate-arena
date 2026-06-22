import pg from "pg";

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL && !process.env.PGPASSWORD) {
  throw new Error("DATABASE_URL or PostgreSQL environment variables are required");
}

export const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  max: 10,
});

export async function query<T extends pg.QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params);
}
