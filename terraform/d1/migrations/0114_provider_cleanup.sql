-- Session provider auth rows are written only for explicit selections; a provider with no row
-- uses its default API key, resolved when the sandbox starts. Stop seeding rows on every
-- session insert, and remove the rows that carried no selection.
DROP TRIGGER IF EXISTS sessions_seed_legacy_provider_auth;

-- Scoped OAuth refresh (OPENAI_OAUTH_* / XAI_OAUTH_* secrets) is no longer supported.
DELETE FROM session_model_provider_auth WHERE auth_mode = 'legacy_scoped_oauth';

-- The default API key is what a missing row means: remove API-key rows that carry no pinned
-- key, and rows that only froze the default key at creation. Explicit choices (and their
-- automation and child-session inheritance) are kept.
DELETE FROM session_model_provider_auth
WHERE auth_mode = 'api_key'
  AND (
    api_key_account_id IS NULL
    OR (
      selection_source NOT IN ('explicit', 'automation_pin')
      AND inherited_from_session_id IS NULL
    )
  );

-- Non-secret facts about the provider account behind a subscription connection
-- (email, organization, plan, display name), captured at connect and refreshed on
-- reconnect. JSON text; NULL for accounts that never reported any and for API keys.
ALTER TABLE model_provider_accounts ADD COLUMN metadata TEXT;
