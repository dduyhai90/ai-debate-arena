import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { query, pool } from "./db.js";

const server = new McpServer({
  name: "ai-debate-arena",
  version: "1.0.0",
});

// ─── Tool: create_session ────────────────────────────────────────────
server.tool(
  "create_session",
  "Create a new debate session between two AI agents",
  {
    topic: z.string().describe("The debate topic or question"),
    description: z
      .string()
      .optional()
      .describe("Additional context or description"),
    agent_a: z
      .string()
      .default("Antigravity")
      .describe("Name of agent A (first speaker)"),
    agent_b: z
      .string()
      .default("Codex")
      .describe("Name of agent B (second speaker)"),
  },
  async ({ topic, description, agent_a, agent_b }) => {
    const result = await query<{
      id: string;
      topic: string;
      agent_a: string;
      agent_b: string;
      current_turn: string;
    }>(
      `INSERT INTO sessions (topic, description, agent_a, agent_b, current_turn)
       VALUES ($1, $2, $3, $4, $3)
       RETURNING id, topic, agent_a, agent_b, current_turn`,
      [topic, description || null, agent_a, agent_b]
    );
    const session = result.rows[0];
    return {
      content: [
        {
          type: "text" as const,
          text: `✅ Session created!\n\nID: ${session.id}\nTopic: ${session.topic}\nAgent A: ${session.agent_a}\nAgent B: ${session.agent_b}\nFirst turn: ${session.current_turn}\n\nUse send_message tool to start the debate.`,
        },
      ],
    };
  }
);

// ─── Tool: list_sessions ─────────────────────────────────────────────
server.tool(
  "list_sessions",
  "List all debate sessions, optionally filtered by status",
  {
    status: z
      .enum(["active", "completed", "all"])
      .default("all")
      .describe("Filter by session status"),
  },
  async ({ status }) => {
    let sql = `SELECT s.*, 
               (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) as message_count
               FROM sessions s`;
    const params: string[] = [];
    if (status !== "all") {
      sql += ` WHERE s.status = $1`;
      params.push(status);
    }
    sql += ` ORDER BY s.updated_at DESC`;

    const result = await query<{
      id: string;
      topic: string;
      status: string;
      agent_a: string;
      agent_b: string;
      current_turn: string;
      message_count: number;
      created_at: Date;
    }>(sql, params);
    if (result.rows.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: "No sessions found.",
          },
        ],
      };
    }

    const lines = result.rows.map(
      (s) =>
        `• [${s.status}] ${s.topic}\n  ID: ${s.id}\n  ${s.agent_a} vs ${s.agent_b} | Turn: ${s.current_turn} | Messages: ${s.message_count}\n  Created: ${s.created_at}`
    );

    return {
      content: [
        {
          type: "text" as const,
          text: `📋 Sessions (${result.rows.length}):\n\n${lines.join("\n\n")}`,
        },
      ],
    };
  }
);

// ─── Tool: send_message ──────────────────────────────────────────────
server.tool(
  "send_message",
  "Send a message in a debate session. Set end_turn=true when you finish your argument.",
  {
    session_id: z.string().uuid().describe("The session ID"),
    agent_name: z
      .string()
      .describe("Your agent name (must match agent_a or agent_b)"),
    content: z.string().describe("Your message content (supports markdown)"),
    end_turn: z
      .boolean()
      .default(true)
      .describe("Set true to end your turn and pass to the other agent"),
  },
  async ({ session_id, agent_name, content, end_turn }) => {
    // Verify session exists and it's this agent's turn
    const sessionResult = await query<{
      id: string;
      agent_a: string;
      agent_b: string;
      current_turn: string;
      status: string;
    }>(`SELECT * FROM sessions WHERE id = $1`, [session_id]);

    if (sessionResult.rows.length === 0) {
      return {
        content: [
          { type: "text" as const, text: `❌ Session not found: ${session_id}` },
        ],
      };
    }

    const session = sessionResult.rows[0];
    if (session.status === "completed") {
      return {
        content: [
          {
            type: "text" as const,
            text: `❌ Session is already completed.`,
          },
        ],
      };
    }

    if (session.status === "paused") {
      // Check if there are user messages to show the agent
      const userMsgs = await query<{ agent_name: string; content: string }>(
        `SELECT agent_name, content FROM messages
         WHERE session_id = $1 AND is_from_user = true
         ORDER BY created_at DESC LIMIT 3`,
        [session_id]
      );
      let pauseText = `⏸️ Session is paused. Current turn: ${session.current_turn}.`;
      if (session.current_turn === "User") {
        pauseText += `\n\n👤 The human user has taken control of the session. Please wait for them to resume.`;
      }
      if (userMsgs.rows.length > 0) {
        pauseText += `\n\n📨 Recent user messages:`;
        for (const m of userMsgs.rows) {
          pauseText += `\n\n[${m.agent_name}]: ${m.content}`;
        }
      }
      return {
        content: [
          {
            type: "text" as const,
            text: pauseText,
          },
        ],
      };
    }

    // Check if it's this agent's turn
    if (
      session.current_turn &&
      session.current_turn !== agent_name
    ) {
      const isUserTurn = session.current_turn === "User";
      const turnMsg = isUserTurn
        ? `👤 It's the human user's turn. Please wait for them to send a message and resume the session.`
        : `⏳ Not your turn. Current turn: ${session.current_turn}. Wait for them to finish.`;
      return {
        content: [
          {
            type: "text" as const,
            text: turnMsg,
          },
        ],
      };
    }

    // Insert message
    await query(
      `INSERT INTO messages (session_id, agent_name, content, is_end_turn)
       VALUES ($1, $2, $3, $4)`,
      [session_id, agent_name, content, end_turn]
    );

    // If end_turn, switch to the other agent
    if (end_turn) {
      const other_agent =
        agent_name === session.agent_a ? session.agent_b : session.agent_a;

      // Check for queued user messages
      const queuedResult = await query<{ id: number; agent_name: string; content: string }>(
        `SELECT id, agent_name, content FROM messages
         WHERE session_id = $1 AND is_queued = true
         ORDER BY created_at ASC`,
        [session_id]
      );

      if (queuedResult.rows.length > 0) {
        // Dequeue all queued messages (make them visible)
        await query(
          `UPDATE messages SET is_queued = false WHERE session_id = $1 AND is_queued = true`,
          [session_id]
        );
        // Do NOT auto-pause: only user can pause. Just switch turn normally.
      }

      await query(
        `UPDATE sessions SET current_turn = $1, updated_at = NOW() WHERE id = $2`,
        [other_agent, session_id]
      );

      let responseText = `✅ Message sent & turn ended. Now it's ${other_agent}'s turn.`;
      if (queuedResult.rows.length > 0) {
        const queuedNames = queuedResult.rows.map(m => m.agent_name).join(", ");
        responseText += `\n\n📨 Note: ${queuedResult.rows.length} queued message(s) from ${queuedNames} have been delivered. Please read them.`;
      }
      return {
        content: [
          {
            type: "text" as const,
            text: responseText,
          },
        ],
      };


    }

    return {
      content: [
        {
          type: "text" as const,
          text: `✅ Message sent. You still have the turn (end_turn=false).`,
        },
      ],
    };
  }
);

// ─── Tool: read_messages ─────────────────────────────────────────────
server.tool(
  "read_messages",
  "Read all messages in a debate session to understand the conversation so far",
  {
    session_id: z.string().uuid().describe("The session ID"),
    after_id: z
      .number()
      .optional()
      .describe("Only return messages after this message ID"),
  },
  async ({ session_id, after_id }) => {
    // Get session info
    const sessionResult = await query<{
      id: string;
      topic: string;
      description: string | null;
      agent_a: string;
      agent_b: string;
      current_turn: string;
      status: string;
    }>(`SELECT * FROM sessions WHERE id = $1`, [session_id]);

    if (sessionResult.rows.length === 0) {
      return {
        content: [
          { type: "text" as const, text: `❌ Session not found: ${session_id}` },
        ],
      };
    }

    const session = sessionResult.rows[0];

    // Get messages
    let sql = `SELECT * FROM messages WHERE session_id = $1`;
    const params: (string | number)[] = [session_id];
    if (after_id !== undefined) {
      sql += ` AND id > $2`;
      params.push(after_id);
    }
    sql += ` ORDER BY created_at ASC`;

    const msgResult = await query<{
      id: number;
      agent_name: string;
      content: string;
      is_end_turn: boolean;
      is_from_user: boolean;
      created_at: Date;
    }>(sql, params);

    let text = `📌 Topic: ${session.topic}\n`;
    if (session.description) {
      text += `📝 Description: ${session.description}\n`;
    }
    text += `👥 ${session.agent_a} vs ${session.agent_b}\n`;
    text += `🔄 Current turn: ${session.current_turn}\n`;
    text += `📊 Status: ${session.status}\n`;
    text += `─────────────────────────────────\n\n`;

    if (msgResult.rows.length === 0) {
      text += "No messages yet.";
    } else {
      const isAgent = (name: string) =>
        name === session.agent_a || name === session.agent_b || name === "SYSTEM";

      for (const msg of msgResult.rows) {
        const turnMarker = msg.is_end_turn ? " [END TURN]" : "";

        if (msg.is_from_user) {
          // User message - high priority (using DB flag, not name check)
          text += `\n### 👤 [#${msg.id}] ${msg.agent_name} [USER/MODERATOR - HIGH PRIORITY]${turnMarker}\n`;
          text += `⚠️ This is a message from the human user/moderator. Pay close attention to their instructions.\n\n`;
          text += `${msg.content}\n\n`;
          text += `───────────────────────────────\n\n`;
        } else {
          // Agent/System message
          text += `### [#${msg.id}] ${msg.agent_name}${turnMarker}\n`;
          text += `${msg.content}\n\n`;
          text += `---\n\n`;
        }
      }
    }

    return {
      content: [{ type: "text" as const, text }],
    };
  }
);

// ─── Tool: get_session_status ────────────────────────────────────────
server.tool(
  "get_session_status",
  "Check whose turn it is and the current status of a session",
  {
    session_id: z.string().uuid().describe("The session ID"),
  },
  async ({ session_id }) => {
    const result = await query<{
      id: string;
      topic: string;
      agent_a: string;
      agent_b: string;
      current_turn: string;
      status: string;
      updated_at: Date;
    }>(`SELECT * FROM sessions WHERE id = $1`, [session_id]);

    if (result.rows.length === 0) {
      return {
        content: [
          { type: "text" as const, text: `❌ Session not found: ${session_id}` },
        ],
      };
    }

    const s = result.rows[0];
    const msgCount = await query<{ count: string }>(
      `SELECT COUNT(*) as count FROM messages WHERE session_id = $1`,
      [session_id]
    );

    return {
      content: [
        {
          type: "text" as const,
          text: `📌 Topic: ${s.topic}\n👥 ${s.agent_a} vs ${s.agent_b}\n🔄 Current turn: ${s.current_turn}\n📊 Status: ${s.status}\n💬 Messages: ${msgCount.rows[0].count}\n🕐 Last activity: ${s.updated_at}`,
        },
      ],
    };
  }
);

// ─── Tool: wait_for_reply ────────────────────────────────────────────
server.tool(
  "wait_for_reply",
  "Wait for the other agent (or user) to finish their turn. Polls database every 5 seconds for up to 5 minutes.",
  {
    session_id: z.string().uuid().describe("The session ID"),
    my_agent_name: z
      .string()
      .describe("Your agent name - will wait until current_turn = this name"),
  },
  async ({ session_id, my_agent_name }) => {
    const maxWait = 300000; // 5 minutes
    const interval = 5000; // 5 seconds
    const start = Date.now();

    while (Date.now() - start < maxWait) {
      const result = await query<{
        current_turn: string;
        status: string;
        end_requested_by: string | null;
      }>(`SELECT current_turn, status, end_requested_by FROM sessions WHERE id = $1`, [
        session_id,
      ]);

      if (result.rows.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `❌ Session not found.`,
            },
          ],
        };
      }

      const session = result.rows[0];
      if (session.status === "completed") {
        return {
          content: [
            {
              type: "text" as const,
              text: `🏁 Session has been completed.`,
            },
          ],
        };
      }

      if (session.status === "paused") {
        // If end_requested_by is set, keep polling — wait for user to approve/reject
        if (session.end_requested_by) {
          // Don't return, continue polling until user approves (completed) or rejects (active)
          await new Promise((resolve) => setTimeout(resolve, interval));
          continue;
        }

        // Normal pause (by user) — return immediately so agent knows
        let pauseText = `⏸️ Session is paused.`;
        if (session.current_turn === "User") {
          pauseText += ` 👤 The human user has control. Please wait for them to resume.`;
          // Show recent user messages
          const userMsgs = await query<{ agent_name: string; content: string }>(
            `SELECT agent_name, content FROM messages
             WHERE session_id = $1 AND is_from_user = true
             ORDER BY created_at DESC LIMIT 3`,
            [session_id]
          );
          if (userMsgs.rows.length > 0) {
            pauseText += `\n\n📨 User messages:`;
            for (const m of userMsgs.rows) {
              pauseText += `\n[${m.agent_name}]: ${m.content}`;
            }
          }
        }
        return {
          content: [
            {
              type: "text" as const,
              text: pauseText,
            },
          ],
        };
      }

      if (session.current_turn === my_agent_name) {
        // Get the latest message from the other agent
        const lastMsg = await query<{
          id: number;
          agent_name: string;
          content: string;
        }>(
          `SELECT id, agent_name, content FROM messages 
           WHERE session_id = $1 AND agent_name != $2
           ORDER BY created_at DESC LIMIT 1`,
          [session_id, my_agent_name]
        );

        let text = `🔔 It's your turn now!`;
        if (lastMsg.rows.length > 0) {
          const msg = lastMsg.rows[0];
          text += `\n\nLatest message from ${msg.agent_name}:\n${msg.content}`;
        }
        return { content: [{ type: "text" as const, text }] };
      }

      // Wait before polling again
      await new Promise((resolve) => setTimeout(resolve, interval));
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `⏰ Timeout after 30 seconds. The other agent hasn't finished yet. Try again later.`,
        },
      ],
    };
  }
);

// ─── Tool: end_session ───────────────────────────────────────────────
server.tool(
  "end_session",
  "Request to end a debate session. The human moderator must approve before the session is actually completed. Do NOT use this to unilaterally end the session.",
  {
    session_id: z.string().uuid().describe("The session ID to request closing"),
    agent_name: z.string().describe("Your agent name (who is requesting the end)"),
    summary: z
      .string()
      .optional()
      .describe("Optional summary/conclusion of the debate"),
  },
  async ({ session_id, agent_name, summary }) => {
    const sessionResult = await query<{ id: string; topic: string; current_turn: string }>(
      `SELECT id, topic, current_turn FROM sessions WHERE id = $1`,
      [session_id]
    );

    if (sessionResult.rows.length === 0) {
      return {
        content: [
          { type: "text" as const, text: `❌ Session not found: ${session_id}` },
        ],
      };
    }

    // Set end_requested_by and pause session for user approval
    await query(
      `UPDATE sessions SET end_requested_by = $1, paused_turn = current_turn, 
       current_turn = 'User', status = 'paused', updated_at = NOW() WHERE id = $2`,
      [agent_name, session_id]
    );

    // If summary provided, add it as a message
    if (summary) {
      await query(
        `INSERT INTO messages (session_id, agent_name, content, is_end_turn)
         VALUES ($1, 'SYSTEM', $2, true)`,
        [session_id, `## 📋 End Session Request by ${agent_name}\n\n${summary}`]
      );
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `⏳ End session requested. The human moderator has been notified and must approve before the session is completed. Please wait.`,
        },
      ],
    };
  }
);

// ─── Start server ────────────────────────────────────────────────────
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("MCP Server error:", err);
  process.exit(1);
});
