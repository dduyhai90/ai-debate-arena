import pg from "pg";

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL && !process.env.PGPASSWORD) {
  throw new Error("DATABASE_URL or PostgreSQL environment variables are required");
}

export const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  max: 10,
});

export type Queryable = {
  query: (
    text: string,
    params?: unknown[]
  ) => Promise<pg.QueryResult<pg.QueryResultRow>>;
};

export async function query<T extends pg.QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params);
}

export async function insertSessionEvent(
  db: Queryable,
  sessionId: string,
  eventType: string,
  actor: string | null,
  payload: Record<string, unknown> = {}
): Promise<number> {
  const result = await db.query(
    `INSERT INTO session_events (session_id, event_type, actor, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     RETURNING id`,
    [sessionId, eventType, actor, JSON.stringify(payload)]
  );
  const eventId = Number(result.rows[0].id);
  await db.query(`SELECT pg_notify('session_events', $1)`, [
    JSON.stringify({ session_id: sessionId, event_id: eventId, event_type: eventType }),
  ]);
  return eventId;
}
