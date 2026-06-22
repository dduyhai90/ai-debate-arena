import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { query } from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = parseInt(process.env.PORT || "3456", 10);

app.use(express.json());
app.use(express.static(path.join(__dirname, "../public")));

// ─── API: List sessions ─────────────────────────────────────────────
app.get("/api/sessions", async (_req, res) => {
  try {
    const status = _req.query.status as string | undefined;
    let sql = `SELECT s.*, 
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id)::int as message_count
               FROM sessions s`;
    const params: string[] = [];
    if (status && status !== "all") {
      sql += ` WHERE s.status = $1`;
      params.push(status);
    }
    sql += ` ORDER BY s.updated_at DESC`;
    const result = await query(sql, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Get session detail ─────────────────────────────────────────
app.get("/api/sessions/:id", async (req, res) => {
  try {
    const result = await query(`SELECT * FROM sessions WHERE id = $1`, [
      req.params.id,
    ]);
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Get messages ───────────────────────────────────────────────
app.get("/api/sessions/:id/messages", async (req, res) => {
  try {
    const afterId = req.query.after
      ? parseInt(req.query.after as string, 10)
      : null;
    let sql = `SELECT * FROM messages WHERE session_id = $1`;
    const params: (string | number)[] = [req.params.id];
    if (afterId) {
      sql += ` AND id > $2`;
      params.push(afterId);
    }
    sql += ` ORDER BY created_at ASC`;
    const result = await query(sql, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Create session (from web UI) ───────────────────────────────
app.post("/api/sessions", async (req, res) => {
  try {
    const { topic, description, agent_a, agent_b } = req.body;
    if (!topic) {
      res.status(400).json({ error: "topic is required" });
      return;
    }
    const result = await query(
      `INSERT INTO sessions (topic, description, agent_a, agent_b, current_turn)
       VALUES ($1, $2, $3, $4, $3)
       RETURNING *`,
      [
        topic,
        description || null,
        agent_a || "Agent A",
        agent_b || "Agent B",
      ]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Update session status ──────────────────────────────────────
app.patch("/api/sessions/:id", async (req, res) => {
  try {
    const { status, current_turn, end_requested_by } = req.body;
    const fields: string[] = [];
    const params: (string | null)[] = [];
    let idx = 1;
    if (status !== undefined) {
      fields.push(`status = $${idx++}`);
      params.push(status);
    }
    if (current_turn !== undefined) {
      fields.push(`current_turn = $${idx++}`);
      params.push(current_turn);
    }
    if (end_requested_by !== undefined) {
      fields.push(`end_requested_by = $${idx++}`);
      params.push(end_requested_by);
    }

    // When pausing, save current turn into paused_turn
    if (status === "paused") {
      // Get current session to save current_turn
      const current = await query<{ current_turn: string | null }>(
        `SELECT current_turn FROM sessions WHERE id = $1`,
        [req.params.id]
      );
      if (current.rows.length > 0 && current.rows[0].current_turn && current.rows[0].current_turn !== "User") {
        fields.push(`paused_turn = $${idx++}`);
        params.push(current.rows[0].current_turn);
      }
    }

    // When resuming from pause, restore paused_turn if no explicit current_turn provided
    if (status === "active" && current_turn === undefined) {
      const current = await query<{ paused_turn: string | null }>(
        `SELECT paused_turn FROM sessions WHERE id = $1`,
        [req.params.id]
      );
      if (current.rows.length > 0 && current.rows[0].paused_turn) {
        fields.push(`current_turn = $${idx++}`);
        params.push(current.rows[0].paused_turn);
      }
      // Clear paused_turn after restore
      fields.push(`paused_turn = NULL`);
    }

    fields.push(`updated_at = NOW()`);
    params.push(req.params.id);
    const result = await query(
      `UPDATE sessions SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`,
      params
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Delete session ─────────────────────────────────────────────
app.delete("/api/sessions/:id", async (req, res) => {
  try {
    await query(`DELETE FROM sessions WHERE id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Post message from UI ───────────────────────────────────────
app.post("/api/sessions/:id/messages", async (req, res) => {
  try {
    const { agent_name, content } = req.body;
    if (!content) {
      res.status(400).json({ error: "content is required" });
      return;
    }
    // Check if session is active with an AI turn → queue the message
    const sessionResult = await query<{ status: string; current_turn: string | null }>(
      `SELECT status, current_turn FROM sessions WHERE id = $1`,
      [req.params.id]
    );
    if (sessionResult.rows.length === 0) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const session = sessionResult.rows[0];
    const sender = agent_name || "User";
    // Queue if session is active and an AI has the turn (not the sender)
    const shouldQueue =
      session.status === "active" &&
      session.current_turn !== null &&
      session.current_turn !== sender;

    const result = await query(
      `INSERT INTO messages (session_id, agent_name, content, is_end_turn, is_queued, is_from_user)
       VALUES ($1, $2, $3, false, $4, true) RETURNING *`,
      [req.params.id, sender, content, shouldQueue]
    );
    await query(`UPDATE sessions SET updated_at = NOW() WHERE id = $1`, [
      req.params.id,
    ]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});


// ─── API: Delete message ─────────────────────────────────────────────
app.delete("/api/sessions/:sid/messages/:mid", async (req, res) => {
  try {
    await query(`DELETE FROM messages WHERE id = $1 AND session_id = $2`, [
      req.params.mid,
      req.params.sid,
    ]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── Fallback to index.html for SPA ──────────────────────────────────
app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "../public/index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`🏟️  AI Debate Arena running at http://localhost:${PORT}`);
});
