-- AI Debate Arena - Database Schema

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    topic TEXT NOT NULL,
    description TEXT,
    agent_a TEXT NOT NULL DEFAULT 'Agent A',
    agent_b TEXT NOT NULL DEFAULT 'Agent B',
    current_turn TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    end_requested_by TEXT DEFAULT NULL,
    paused_turn TEXT DEFAULT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE messages (
    id SERIAL PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    agent_name TEXT NOT NULL,
    content TEXT NOT NULL,
    is_end_turn BOOLEAN NOT NULL DEFAULT FALSE,
    is_queued BOOLEAN NOT NULL DEFAULT FALSE,
    is_from_user BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_messages_session_id ON messages(session_id);
CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
CREATE INDEX idx_sessions_status ON sessions(status);
