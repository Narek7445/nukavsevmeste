
-- nukavsevmeste.org v2
-- Migration: 0001_initial_schema
-- Target: nukavsevmeste-v2-test
-- Schema only. No production data is modified.

PRAGMA foreign_keys = ON;

BEGIN TRANSACTION;

-- =========================================================
-- MIGRATION TRACKING
-- =========================================================

CREATE TABLE schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- =========================================================
-- SEASONS AND EPISODES
-- =========================================================

CREATE TABLE seasons (
    id TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE episodes (
    id TEXT PRIMARY KEY,
    season_id TEXT NOT NULL,
    title TEXT NOT NULL,
    episode_type TEXT NOT NULL DEFAULT 'regular'
        CHECK (episode_type IN (
            'regular', 'quarterfinal', 'semifinal', 'final', 'special'
        )),
    episode_number INTEGER,
    air_date TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE (id, season_id),
    UNIQUE (season_id, title),

    FOREIGN KEY (season_id)
        REFERENCES seasons(id)
        ON DELETE CASCADE
);

-- =========================================================
-- CONTESTANTS
-- =========================================================

CREATE TABLE contestants (
    id TEXT PRIMARY KEY,
    first_name TEXT NOT NULL DEFAULT '',
    last_name TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL,
    photo_url TEXT,
    bio TEXT NOT NULL DEFAULT '',
    identity_verified INTEGER NOT NULL DEFAULT 1
        CHECK (identity_verified IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE contestant_facts (
    id TEXT PRIMARY KEY,
    contestant_id TEXT NOT NULL,
    fact TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (contestant_id)
        REFERENCES contestants(id)
        ON DELETE CASCADE
);

CREATE TABLE contestant_records (
    id TEXT PRIMARY KEY,
    contestant_id TEXT NOT NULL,
    record TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (contestant_id)
        REFERENCES contestants(id)
        ON DELETE CASCADE
);

-- =========================================================
-- PERFORMANCES
-- =========================================================

CREATE TABLE performances (
    id TEXT PRIMARY KEY,
    legacy_id TEXT UNIQUE,
    contestant_id TEXT NOT NULL,
    season_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    song TEXT NOT NULL DEFAULT '',
    score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
    comment TEXT NOT NULL DEFAULT '',
    video_url TEXT,
    is_hidden INTEGER NOT NULL DEFAULT 0
        CHECK (is_hidden IN (0, 1)),
    is_battle INTEGER NOT NULL DEFAULT 0
        CHECK (is_battle IN (0, 1)),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (contestant_id)
        REFERENCES contestants(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (season_id)
        REFERENCES seasons(id)
        ON DELETE RESTRICT,

    FOREIGN KEY (episode_id, season_id)
        REFERENCES episodes(id, season_id)
        ON DELETE RESTRICT
);

CREATE TABLE performance_photos (
    id TEXT PRIMARY KEY,
    performance_id TEXT NOT NULL,
    image_url TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (performance_id)
        REFERENCES performances(id)
        ON DELETE CASCADE
);

CREATE TABLE season_winners (
    id TEXT PRIMARY KEY,
    season_id TEXT NOT NULL UNIQUE,
    contestant_id TEXT,
    status TEXT NOT NULL DEFAULT 'not_announced'
        CHECK (status IN ('confirmed', 'unknown', 'not_announced')),
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CHECK (
        (status = 'confirmed' AND contestant_id IS NOT NULL)
        OR
        (status IN ('unknown', 'not_announced') AND contestant_id IS NULL)
    ),

    FOREIGN KEY (season_id)
        REFERENCES seasons(id)
        ON DELETE CASCADE,

    FOREIGN KEY (contestant_id)
        REFERENCES contestants(id)
        ON DELETE RESTRICT
);

-- =========================================================
-- EPISODE GUESTS
-- =========================================================

CREATE TABLE episode_guests (
    id TEXT PRIMARY KEY,
    episode_id TEXT NOT NULL,
    name TEXT NOT NULL,
    photo_url TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (episode_id)
        REFERENCES episodes(id)
        ON DELETE CASCADE
);

-- =========================================================
-- EXPERTS
-- =========================================================

CREATE TABLE experts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    photo_url TEXT,
    bio TEXT NOT NULL DEFAULT '',
    is_leader INTEGER NOT NULL DEFAULT 0
        CHECK (is_leader IN (0, 1)),
    is_host INTEGER NOT NULL DEFAULT 0
        CHECK (is_host IN (0, 1)),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE expert_tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE expert_tag_assignments (
    expert_id TEXT NOT NULL,
    tag_id TEXT NOT NULL,

    PRIMARY KEY (expert_id, tag_id),

    FOREIGN KEY (expert_id)
        REFERENCES experts(id)
        ON DELETE CASCADE,

    FOREIGN KEY (tag_id)
        REFERENCES expert_tags(id)
        ON DELETE CASCADE
);

-- =========================================================
-- EVENTS
-- =========================================================

CREATE TABLE events (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    date_time TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    is_published INTEGER NOT NULL DEFAULT 1
        CHECK (is_published IN (0, 1)),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE event_participants (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    contestant_id TEXT,
    display_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (event_id)
        REFERENCES events(id)
        ON DELETE CASCADE,

    FOREIGN KEY (contestant_id)
        REFERENCES contestants(id)
        ON DELETE SET NULL
);

-- =========================================================
-- ARTICLES
-- =========================================================

CREATE TABLE articles (
    slug TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    cover_image TEXT,
    status TEXT NOT NULL
        CHECK (status IN ('draft', 'published')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    published_at TEXT
);

CREATE TABLE article_attachments (
    id TEXT PRIMARY KEY,
    article_slug TEXT NOT NULL,
    attachment_type TEXT NOT NULL DEFAULT 'image',
    file_url TEXT NOT NULL,
    alt_text TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL DEFAULT '{}',

    FOREIGN KEY (article_slug)
        REFERENCES articles(slug)
        ON DELETE CASCADE
);

-- =========================================================
-- UNIFIED POLLING SYSTEM
-- =========================================================

CREATE TABLE polls (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL
        CHECK (scope IN ('site', 'article')),
    article_slug TEXT,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    max_selections INTEGER NOT NULL DEFAULT 1
        CHECK (max_selections >= 1),
    season_id TEXT,
    episode_id TEXT,
    status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'active', 'closed')),
    starts_at TEXT,
    ends_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CHECK (
        (scope = 'site' AND article_slug IS NULL)
        OR
        (scope = 'article' AND article_slug IS NOT NULL)
    ),

    FOREIGN KEY (article_slug)
        REFERENCES articles(slug)
        ON DELETE CASCADE,

    FOREIGN KEY (season_id)
        REFERENCES seasons(id)
        ON DELETE SET NULL,

    FOREIGN KEY (episode_id)
        REFERENCES episodes(id)
        ON DELETE SET NULL
);

CREATE UNIQUE INDEX idx_polls_one_per_article
ON polls(article_slug)
WHERE scope = 'article';

CREATE TABLE poll_options (
    id TEXT PRIMARY KEY,
    poll_id TEXT NOT NULL,
    label TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,

    UNIQUE (id, poll_id),

    FOREIGN KEY (poll_id)
        REFERENCES polls(id)
        ON DELETE CASCADE
);

CREATE TABLE poll_participants (
    id TEXT PRIMARY KEY,
    poll_id TEXT NOT NULL,
    contestant_id TEXT,
    display_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (poll_id)
        REFERENCES polls(id)
        ON DELETE CASCADE,

    FOREIGN KEY (contestant_id)
        REFERENCES contestants(id)
        ON DELETE SET NULL
);

CREATE TABLE poll_votes (
    id TEXT PRIMARY KEY,
    poll_id TEXT NOT NULL,
    voter_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE (poll_id, voter_id),
    UNIQUE (id, poll_id),

    FOREIGN KEY (poll_id)
        REFERENCES polls(id)
        ON DELETE CASCADE
);

CREATE TABLE poll_vote_options (
    vote_id TEXT NOT NULL,
    poll_id TEXT NOT NULL,
    option_id TEXT NOT NULL,

    PRIMARY KEY (vote_id, option_id),

    FOREIGN KEY (vote_id, poll_id)
        REFERENCES poll_votes(id, poll_id)
        ON DELETE CASCADE,

    FOREIGN KEY (option_id, poll_id)
        REFERENCES poll_options(id, poll_id)
        ON DELETE CASCADE
);

-- =========================================================
-- PERFORMANCE VOTING
-- =========================================================

CREATE TABLE performance_votes (
    performance_id TEXT NOT NULL,
    voter_id TEXT NOT NULL,
    choice TEXT NOT NULL
        CHECK (choice IN ('yes', 'no')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (performance_id, voter_id),

    FOREIGN KEY (performance_id)
        REFERENCES performances(id)
        ON DELETE CASCADE
);

-- =========================================================
-- FEEDBACK
-- =========================================================

CREATE TABLE site_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
);

-- =========================================================
-- SITE VERSION HISTORY
-- =========================================================

CREATE TABLE site_versions (
    id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    release_date TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE site_version_changes (
    id TEXT PRIMARY KEY,
    version_id TEXT NOT NULL,
    category TEXT NOT NULL
        CHECK (category IN ('added', 'fixed', 'changed')),
    description TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,

    FOREIGN KEY (version_id)
        REFERENCES site_versions(id)
        ON DELETE CASCADE
);

-- =========================================================
-- APPLICATION SETTINGS
-- =========================================================

CREATE TABLE app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- =========================================================
-- INDEXES
-- =========================================================

CREATE INDEX idx_episodes_season_order
ON episodes(season_id, sort_order);

CREATE INDEX idx_performances_season_episode
ON performances(season_id, episode_id);

CREATE INDEX idx_performances_contestant
ON performances(contestant_id);

CREATE INDEX idx_performances_score
ON performances(score);

CREATE INDEX idx_performances_visible
ON performances(is_hidden, season_id, episode_id);

CREATE INDEX idx_performance_photos_performance
ON performance_photos(performance_id, sort_order);

CREATE INDEX idx_contestant_facts_contestant
ON contestant_facts(contestant_id);

CREATE INDEX idx_contestant_records_contestant
ON contestant_records(contestant_id);

CREATE INDEX idx_episode_guests_episode
ON episode_guests(episode_id);

CREATE INDEX idx_expert_tags_assignments_tag
ON expert_tag_assignments(tag_id);

CREATE INDEX idx_events_datetime
ON events(date_time);

CREATE INDEX idx_event_participants_event
ON event_participants(event_id);

CREATE INDEX idx_articles_status_published
ON articles(status, published_at);

CREATE INDEX idx_article_attachments_article
ON article_attachments(article_slug, sort_order);

CREATE INDEX idx_polls_status_scope
ON polls(status, scope);

CREATE INDEX idx_polls_ends_at
ON polls(ends_at);

CREATE INDEX idx_poll_options_poll
ON poll_options(poll_id, sort_order);

CREATE INDEX idx_poll_participants_poll
ON poll_participants(poll_id, sort_order);

CREATE INDEX idx_poll_votes_poll
ON poll_votes(poll_id);

CREATE INDEX idx_poll_vote_options_poll
ON poll_vote_options(poll_id, option_id);

CREATE INDEX idx_performance_votes_choice
ON performance_votes(performance_id, choice);

CREATE INDEX idx_site_feedback_created
ON site_feedback(created_at);

CREATE INDEX idx_site_versions_date
ON site_versions(release_date);

CREATE INDEX idx_site_version_changes_version
ON site_version_changes(version_id, sort_order);

-- =========================================================
-- REGISTER MIGRATION
-- =========================================================

INSERT INTO schema_migrations (version)
VALUES ('0001_initial_schema');

COMMIT;
