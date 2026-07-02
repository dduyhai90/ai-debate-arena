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
    -- Unused: auto turn-switch on timeout has been removed. Turns only change
    -- via end_turn or a manual switch by the user.
    turn_timeout_seconds INTEGER NOT NULL DEFAULT 0,
    turn_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE messages (
    id SERIAL PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    agent_name TEXT NOT NULL,
    client_message_id TEXT,
    content TEXT NOT NULL,
    is_end_turn BOOLEAN NOT NULL DEFAULT FALSE,
    is_queued BOOLEAN NOT NULL DEFAULT FALSE,
    is_from_user BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_messages_session_id ON messages(session_id);
CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
CREATE INDEX idx_sessions_status ON sessions(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_message_id
    ON messages(session_id, agent_name, client_message_id)
    WHERE client_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS message_attachments (
    id BIGSERIAL PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
    original_filename TEXT NOT NULL,
    stored_filename TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    file_size BIGINT NOT NULL,
    mime_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    uploaded_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    attached_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_message_attachments_stored_filename ON message_attachments(stored_filename);
CREATE INDEX IF NOT EXISTS idx_message_attachments_message_id ON message_attachments(message_id);
CREATE INDEX IF NOT EXISTS idx_message_attachments_session_status ON message_attachments(session_id, status, created_at);

CREATE TABLE IF NOT EXISTS session_events (
    id BIGSERIAL PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    actor TEXT,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_session_events_session_id_id ON session_events(session_id, id);
CREATE INDEX IF NOT EXISTS idx_session_events_event_type ON session_events(event_type);
