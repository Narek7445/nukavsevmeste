-- nukavsevmeste.org v2
-- Migration: 0002_article_attachments_flexible
-- Target: nukavsevmeste-v2-test
-- Makes file_url nullable so structured article blocks (episode,
-- performance, profile, event) do not need a file URL.
-- Preserves all existing attachment rows and metadata.

PRAGMA foreign_keys = ON;

DROP INDEX IF EXISTS idx_article_attachments_article;

ALTER TABLE article_attachments
RENAME TO article_attachments_old;

CREATE TABLE article_attachments (
    id TEXT PRIMARY KEY,
    article_slug TEXT NOT NULL,
    attachment_type TEXT NOT NULL DEFAULT 'image',
    file_url TEXT,
    alt_text TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL DEFAULT '{}',

    FOREIGN KEY (article_slug)
        REFERENCES articles(slug)
        ON DELETE CASCADE
);

INSERT INTO article_attachments (
    id,
    article_slug,
    attachment_type,
    file_url,
    alt_text,
    sort_order,
    metadata_json
)
SELECT
    id,
    article_slug,
    attachment_type,
    file_url,
    alt_text,
    sort_order,
    metadata_json
FROM article_attachments_old;

DROP TABLE article_attachments_old;

CREATE INDEX idx_article_attachments_article
ON article_attachments(article_slug, sort_order);

INSERT INTO schema_migrations (version)
VALUES ('0002_article_attachments_flexible');
