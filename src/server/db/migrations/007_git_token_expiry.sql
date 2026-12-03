-- 007: GitHub token expiry, so renewal is a banner, not an outage.
ALTER TABLE git_token ADD COLUMN expires_at INTEGER;
