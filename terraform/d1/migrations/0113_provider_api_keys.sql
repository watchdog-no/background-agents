-- Provider API keys are stored as model_provider_accounts rows with auth_kind = 'api_key'. A
-- provider may hold any number of them (global scope). Subscription queries filter on
-- auth_kind = 'subscription'.
--
-- model_provider_accounts carries no CHECK on `provider`, so no table rebuild is needed to accept
-- the wider catalog; model_provider_account_authorizations keeps its subscription-only provider
-- CHECK because device/code authorizations only ever apply to subscription providers.
ALTER TABLE model_provider_accounts
  ADD COLUMN auth_kind TEXT NOT NULL DEFAULT 'subscription'
  CHECK (auth_kind IN ('subscription', 'api_key'));

-- A provider's default is one connection (provider_account_id: a subscription account or an API
-- key row) plus a default API key, used whenever a session needs a key. When the default
-- connection is an API key it is also the default API key. unattended_mode is only a legacy marker:
-- 'api_key' until converted, 'provider_account' afterwards (its CHECK keeps the column from being
-- dropped).
ALTER TABLE model_provider_account_defaults
  ADD COLUMN default_api_key_account_id TEXT REFERENCES model_provider_accounts(id);

-- Existing keys: the oldest active key per provider becomes the default API key.
UPDATE model_provider_account_defaults
SET default_api_key_account_id = (
      SELECT key.id FROM model_provider_accounts AS key
      WHERE key.provider = model_provider_account_defaults.provider
        AND key.auth_kind = 'api_key' AND key.status = 'active' AND key.archived_at IS NULL
      ORDER BY key.created_at, key.id LIMIT 1
    );

-- Providers whose unattended policy pointed at the API key now default to that key. On a real
-- upgrade no key exists yet, so this matches nothing: the row keeps unattended_mode = 'api_key'
-- until the provider's first key is added or a default is chosen, and ProviderDefaultStore.lookup
-- reads such a row as "the API key" in the meantime.
UPDATE model_provider_account_defaults
SET provider_account_id = default_api_key_account_id, unattended_mode = 'provider_account'
WHERE unattended_mode = 'api_key' AND default_api_key_account_id IS NOT NULL;

-- Key-only providers (no default row yet) default to their oldest key.
INSERT INTO model_provider_account_defaults
  (provider, provider_account_id, default_api_key_account_id, created_by, updated_by,
   created_at, updated_at)
SELECT key.provider, key.id, key.id, key.created_by, key.updated_by, key.created_at, key.updated_at
FROM model_provider_accounts AS key
WHERE key.auth_kind = 'api_key' AND key.status = 'active' AND key.archived_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM model_provider_account_defaults AS existing WHERE existing.provider = key.provider
  )
  AND key.id = (
    SELECT oldest.id FROM model_provider_accounts AS oldest
    WHERE oldest.provider = key.provider AND oldest.auth_kind = 'api_key'
      AND oldest.status = 'active' AND oldest.archived_at IS NULL
    ORDER BY oldest.created_at, oldest.id LIMIT 1
  );

-- The API key a session or automation selected, kept without a foreign key so deleting a key
-- never blocks on history. A null id with auth_mode = 'api_key' means the default API key.
ALTER TABLE session_model_provider_auth ADD COLUMN api_key_account_id TEXT;
ALTER TABLE automation_model_provider_auth ADD COLUMN api_key_account_id TEXT;
