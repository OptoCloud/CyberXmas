-- Leads now come from news and advisory feeds too, in every report category, and keep the source's
-- own description and CVSS score so the AI editor can write a report from them. SQLite cannot widen
-- a CHECK in place, so the table is rebuilt. The columns the deployed version writes are unchanged.
-- Provider status pages are no longer polled: their unreviewed leads and health rows are dropped.
CREATE TABLE editorial_candidates_next (
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_url TEXT NOT NULL,
  impact TEXT NOT NULL CHECK (impact IN ('none', 'minor', 'major', 'critical')),
  provider_status TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  provider_updated_at TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'dismissed', 'reviewed')),
  category TEXT NOT NULL DEFAULT 'outage'
    CHECK (category IN ('vulnerability', 'attack', 'outage', 'breach', 'research')),
  detail TEXT NOT NULL DEFAULT '',
  cvss REAL CHECK (cvss IS NULL OR cvss BETWEEN 0 AND 10),
  PRIMARY KEY (provider, external_id)
);

INSERT INTO editorial_candidates_next (provider, external_id, title, source_url, impact, provider_status,
  occurred_at, provider_updated_at, first_seen_at, review_status, category)
SELECT provider, external_id, title, source_url, impact, provider_status,
  occurred_at, provider_updated_at, first_seen_at, review_status, category
FROM editorial_candidates
WHERE review_status != 'pending' OR provider NOT IN ('cloudflare', 'github');

DROP TABLE editorial_candidates;
ALTER TABLE editorial_candidates_next RENAME TO editorial_candidates;

CREATE INDEX editorial_candidates_queue ON editorial_candidates (review_status, occurred_at DESC);

CREATE TRIGGER editorial_candidate_reviewed AFTER UPDATE OF review_status ON editorial_candidates
WHEN OLD.review_status != NEW.review_status
BEGIN
  INSERT INTO editorial_events (action, detail)
  VALUES ('candidate_' || NEW.review_status, NEW.provider || ':' || NEW.external_id);
END;

DELETE FROM editorial_source_state WHERE provider IN ('cloudflare', 'github');
