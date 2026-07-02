import express from "express";
import fs from "fs";
import http from "http";
import { randomUUID } from "crypto";
import multer from "multer";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocket, WebSocketServer } from "ws";
import { query, pool, insertSessionEvent } from "./db.js";
import { buildMarkdownTranscript } from "./transcript.js";
import { buildSessionAnalytics } from "./analytics.js";
import { attachmentUrl, loadAttachmentsForMessages, type MessageAttachment } from "./attachments.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = parseInt(process.env.PORT || "3456", 10);
const httpServer = http.createServer(app);
const wss = new WebSocketServer({ server: httpServer, path: "/ws" });
const UPLOAD_DIR = process.env.UPLOAD_DIR || "/app/uploads";
const MAX_UPLOAD_SIZE = 10 * 1024 * 1024;
const MAX_SESSION_UPLOAD_SIZE = 100 * 1024 * 1024;
const PENDING_ATTACHMENT_MAX_AGE_HOURS = 24;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const CLEANUP_BATCH_LIMIT = 100;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const BLOCKED_MIME_TYPES = new Set([
  "text/html",
  "application/javascript",
  "text/javascript",
  "application/x-msdownload",
  "application/x-sh",
]);

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(express.json());
app.use(express.static(path.join(__dirname, "../public")));

function safeStoredFilename(originalName: string): string {
  const ext = path.extname(originalName).toLowerCase().replace(/[^a-z0-9.]/g, "");
  return `${randomUUID()}${ext}`;
}

function safeOriginalFilename(originalName: string): string {
  return path.basename(originalName).replace(/[^\w.\- ()]/g, "_").slice(0, 255);
}

function safeUploadPath(storedFilename: string): string | null {
  const filePath = path.resolve(UPLOAD_DIR, storedFilename);
  if (!filePath.startsWith(path.resolve(UPLOAD_DIR))) {
    return null;
  }
  return filePath;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => cb(null, safeStoredFilename(file.originalname)),
  }),
  limits: {
    fileSize: MAX_UPLOAD_SIZE,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    if (BLOCKED_MIME_TYPES.has(file.mimetype)) {
      cb(new Error("File type is not allowed"));
      return;
    }
    cb(null, true);
  },
});

wss.on("connection", (socket) => {
  socket.send(JSON.stringify({ type: "connected" }));
});

function broadcastSessionEvent(payload: string): void {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

async function listenForSessionEvents(): Promise<void> {
  const client = await pool.connect();
  client.on("notification", (message) => {
    if (message.payload) {
      broadcastSessionEvent(message.payload);
    }
  });
  client.on("error", (err) => {
    console.error("PostgreSQL notification listener error:", err);
  });
  await client.query("LISTEN session_events");
}

async function cleanupPendingAttachments(
  maxAgeHours = PENDING_ATTACHMENT_MAX_AGE_HOURS,
  limit = CLEANUP_BATCH_LIMIT
): Promise<number> {
  const client = await pool.connect();
  let attachments: { id: number; session_id: string; stored_filename: string }[] = [];
  try {
    await client.query("BEGIN");
    const result = await client.query<{
      id: number;
      session_id: string;
      stored_filename: string;
    }>(
      `SELECT id, session_id, stored_filename
       FROM message_attachments
       WHERE status = 'pending'
         AND message_id IS NULL
         AND created_at < NOW() - ($1::int * INTERVAL '1 hour')
       ORDER BY created_at ASC, id ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [maxAgeHours, limit]
    );
    attachments = result.rows;

    if (attachments.length === 0) {
      await client.query("COMMIT");
      return 0;
    }

    await client.query(`DELETE FROM message_attachments WHERE id = ANY($1::bigint[])`, [
      attachments.map((attachment) => attachment.id),
    ]);

    const groupedBySession = new Map<string, number[]>();
    for (const attachment of attachments) {
      const ids = groupedBySession.get(attachment.session_id) || [];
      ids.push(attachment.id);
      groupedBySession.set(attachment.session_id, ids);
    }

    for (const [sessionId, attachmentIds] of groupedBySession.entries()) {
      await insertSessionEvent(client, sessionId, "attachment.cleaned_up", "SYSTEM", {
        attachment_ids: attachmentIds,
        reason: "pending_expired",
        max_age_hours: maxAgeHours,
      });
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  for (const attachment of attachments) {
    const filePath = safeUploadPath(attachment.stored_filename);
    if (filePath && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        console.warn(`Failed to delete pending attachment file ${attachment.stored_filename}:`, err);
      }
    }
  }

  return attachments.length;
}

// ─── API: Serve uploaded files ──────────────────────────────────────
app.get("/uploads/:stored_filename", async (req, res) => {
  try {
    const storedFilename = req.params.stored_filename;
    if (!/^[a-zA-Z0-9._-]+$/.test(storedFilename)) {
      res.status(400).json({ error: "Invalid filename" });
      return;
    }

    const result = await query<{
      original_filename: string;
      stored_filename: string;
      mime_type: string;
    }>(
      `SELECT original_filename, stored_filename, mime_type
       FROM message_attachments
       WHERE stored_filename = $1`,
      [storedFilename]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "File not found" });
      return;
    }

    const attachment = result.rows[0];
    const filePath = safeUploadPath(attachment.stored_filename);
    if (!filePath) {
      res.status(400).json({ error: "Invalid file path" });
      return;
    }

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", attachment.mime_type);
    const disposition = IMAGE_MIME_TYPES.has(attachment.mime_type) ? "inline" : "attachment";
    res.setHeader(
      "Content-Disposition",
      `${disposition}; filename="${encodeURIComponent(attachment.original_filename)}"`
    );
    res.sendFile(filePath);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Upload attachment ─────────────────────────────────────────
app.post("/api/sessions/:id/attachments", upload.single("file"), async (req, res) => {
  const uploadedFile = req.file;
  const sessionId = String(req.params.id);
  try {
    if (!uploadedFile) {
      res.status(400).json({ error: "file is required" });
      return;
    }

    const uploadedBy: string = typeof req.body.uploaded_by === "string" ? req.body.uploaded_by : "User";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const sessionResult = await client.query(`SELECT id FROM sessions WHERE id = $1 FOR UPDATE`, [
        sessionId,
      ]);
      if (sessionResult.rows.length === 0) {
        await client.query("ROLLBACK");
        fs.unlinkSync(uploadedFile.path);
        res.status(404).json({ error: "Session not found" });
        return;
      }

      const quotaResult = await client.query<{ total_size: string }>(
        `SELECT COALESCE(SUM(file_size), 0)::text AS total_size
         FROM message_attachments
         WHERE session_id = $1
           AND status IN ('pending', 'attached')`,
        [sessionId]
      );
      const currentSessionUploadSize = Number(quotaResult.rows[0].total_size || 0);
      if (currentSessionUploadSize + uploadedFile.size > MAX_SESSION_UPLOAD_SIZE) {
        await client.query("ROLLBACK");
        fs.unlinkSync(uploadedFile.path);
        res.status(400).json({ error: "session upload quota exceeded" });
        return;
      }

      const result = await client.query(
        `INSERT INTO message_attachments
         (session_id, original_filename, stored_filename, storage_path, file_size, mime_type, status, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)
          RETURNING *`,
        [
          sessionId,
          safeOriginalFilename(uploadedFile.originalname),
          uploadedFile.filename,
          uploadedFile.filename,
          uploadedFile.size,
          uploadedFile.mimetype,
          uploadedBy,
        ]
      );
      const attachment = result.rows[0];
      await insertSessionEvent(client, sessionId, "attachment.uploaded", uploadedBy, {
        attachment_id: attachment.id,
        mime_type: attachment.mime_type,
        file_size: attachment.file_size,
      });
      await client.query("COMMIT");
      res.json({ ...attachment, url: attachmentUrl(attachment) });
    } catch (err) {
      await client.query("ROLLBACK");
      if (uploadedFile && fs.existsSync(uploadedFile.path)) {
        fs.unlinkSync(uploadedFile.path);
      }
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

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
    const result = await query(`SELECT * FROM sessions WHERE id = $1`, [req.params.id]);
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
    const messageIds = result.rows.map((message) => Number(message.id));
    const attachmentsByMessage = await loadAttachmentsForMessages(pool, messageIds);
    res.json(
      result.rows.map((message) => ({
        ...message,
        attachments: (attachmentsByMessage.get(Number(message.id)) || []).map((attachment) => ({
          ...attachment,
          url: attachmentUrl(attachment),
        })),
      }))
    );
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Get session events ────────────────────────────────────────
app.get("/api/sessions/:id/events", async (req, res) => {
  try {
    const afterId = req.query.after
      ? parseInt(req.query.after as string, 10)
      : null;
    let sql = `SELECT * FROM session_events WHERE session_id = $1`;
    const params: (string | number)[] = [req.params.id];
    if (afterId) {
      sql += ` AND id > $2`;
      params.push(afterId);
    }
    sql += ` ORDER BY id ASC`;
    const result = await query(sql, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Export session transcript ─────────────────────────────────
app.get("/api/sessions/:id/export.md", async (req, res) => {
  try {
    const markdown = await buildMarkdownTranscript(pool, req.params.id);
    if (!markdown) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="debate-${req.params.id}.md"`
    );
    res.send(markdown);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Get session analytics ─────────────────────────────────────
app.get("/api/sessions/:id/analytics", async (req, res) => {
  try {
    const analytics = await buildSessionAnalytics(pool, req.params.id);
    if (!analytics) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json(analytics);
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
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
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
      const session = result.rows[0];
      await insertSessionEvent(client, session.id, "session.created", session.agent_a, {
        topic: session.topic,
        agent_a: session.agent_a,
        agent_b: session.agent_b,
        current_turn: session.current_turn,
      });
      await client.query("COMMIT");
      res.json(session);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── API: Update session status ──────────────────────────────────────
app.patch("/api/sessions/:id", async (req, res) => {
  try {
    const { status, current_turn, end_requested_by } = req.body;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const currentResult = await client.query<{
        status: string;
        current_turn: string | null;
        paused_turn: string | null;
        end_requested_by: string | null;
      }>(`SELECT status, current_turn, paused_turn, end_requested_by FROM sessions WHERE id = $1 FOR UPDATE`, [
        req.params.id,
      ]);
      if (currentResult.rows.length === 0) {
        await client.query("ROLLBACK");
        res.status(404).json({ error: "Session not found" });
        return;
      }

      const current = currentResult.rows[0];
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

      if (status === "paused" && current.current_turn && current.current_turn !== "User") {
        fields.push(`paused_turn = $${idx++}`);
        params.push(current.current_turn);
      }

      if (status === "active" && current_turn === undefined) {
        if (current.paused_turn) {
          fields.push(`current_turn = $${idx++}`);
          params.push(current.paused_turn);
        }
        fields.push(`paused_turn = NULL`);
      }

      const nextTurn =
        current_turn !== undefined
          ? current_turn
          : status === "active" && current.paused_turn
            ? current.paused_turn
            : current.current_turn;
      if (nextTurn !== current.current_turn) {
        fields.push(`turn_started_at = NOW()`);
      }

      fields.push(`updated_at = NOW()`);
      params.push(req.params.id);
      const result = await client.query(
        `UPDATE sessions SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`,
        params
      );
      const updated = result.rows[0];
      await insertSessionEvent(client, req.params.id, "session.updated", "User", {
        previous_status: current.status,
        status: updated.status,
        previous_turn: current.current_turn,
        current_turn: updated.current_turn,
        previous_end_requested_by: current.end_requested_by,
        end_requested_by: updated.end_requested_by,
      });
      if (current.current_turn !== updated.current_turn) {
        await insertSessionEvent(client, req.params.id, "turn.changed", "User", {
          from: current.current_turn,
          to: updated.current_turn,
          reason: "session.update",
        });
      }
      await client.query("COMMIT");
      res.json(updated);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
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
    const attachmentIds = Array.isArray(req.body.attachment_ids)
      ? req.body.attachment_ids.map((id: unknown) => Number(id)).filter((id: number) => Number.isInteger(id) && id > 0)
      : [];
    if (!content) {
      res.status(400).json({ error: "content is required" });
      return;
    }
    if (attachmentIds.length > 5) {
      res.status(400).json({ error: "maximum 5 attachments per message" });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const sessionResult = await client.query<{ status: string; current_turn: string | null }>(
        `SELECT status, current_turn FROM sessions WHERE id = $1 FOR UPDATE`,
        [req.params.id]
      );
      if (sessionResult.rows.length === 0) {
        await client.query("ROLLBACK");
        res.status(404).json({ error: "Session not found" });
        return;
      }
      const session = sessionResult.rows[0];
      const sender = agent_name || "User";
      const shouldQueue =
        session.status === "active" &&
        session.current_turn !== null &&
        session.current_turn !== sender;

      const result = await client.query(
        `INSERT INTO messages (session_id, agent_name, content, is_end_turn, is_queued, is_from_user)
         VALUES ($1, $2, $3, false, $4, true) RETURNING *`,
        [req.params.id, sender, content, shouldQueue]
      );
      const message = result.rows[0];
      let attachments: MessageAttachment[] = [];
      if (attachmentIds.length > 0) {
        const attachmentResult = await client.query(
          `SELECT id FROM message_attachments
           WHERE id = ANY($1::bigint[])
             AND session_id = $2
             AND status = 'pending'
             AND message_id IS NULL
           FOR UPDATE`,
          [attachmentIds, req.params.id]
        );
        if (attachmentResult.rows.length !== attachmentIds.length) {
          await client.query("ROLLBACK");
          res.status(400).json({ error: "some attachments expired, are missing, or were already used" });
          return;
        }

        const updateResult = await client.query(
          `UPDATE message_attachments
           SET message_id = $1, status = 'attached', attached_at = NOW()
           WHERE id = ANY($2::bigint[])
           RETURNING *`,
          [message.id, attachmentIds]
        );
        attachments = updateResult.rows as MessageAttachment[];
        await insertSessionEvent(client, req.params.id, "attachment.attached", sender, {
          message_id: message.id,
          attachment_ids: attachmentIds,
        });
      }
      await client.query(`UPDATE sessions SET updated_at = NOW() WHERE id = $1`, [
        req.params.id,
      ]);
      await insertSessionEvent(client, req.params.id, "message.created", sender, {
        message_id: message.id,
        is_end_turn: false,
        is_from_user: true,
        is_queued: shouldQueue,
        attachment_count: attachmentIds.length,
      });
      await client.query("COMMIT");
      res.json({
        ...message,
        attachments: attachments.map((attachment) => ({
          ...attachment,
          url: attachmentUrl(attachment),
        })),
      });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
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

httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`🏟️  AI Debate Arena running at http://localhost:${PORT}`);
  listenForSessionEvents().catch((err) => {
    console.error("Failed to start PostgreSQL notification listener:", err);
  });
  cleanupPendingAttachments().catch((err) => {
    console.error("Failed to cleanup pending attachments:", err);
  });
  setInterval(() => {
    cleanupPendingAttachments().catch((err) => {
      console.error("Failed to cleanup pending attachments:", err);
    });
  }, CLEANUP_INTERVAL_MS);
});
