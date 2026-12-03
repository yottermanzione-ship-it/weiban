-- A historical decision model is no longer selectable; prices and usage receipts stay intact.
UPDATE model_access.model_catalog
SET enabled = false, updated_at = now()
WHERE model_key = 'jev/jev-latest' AND enabled;

-- The chat model is resolved per role at wake time. Other ecology settings are preserved.
UPDATE ai_runtime.ecology_config
SET config = jsonb_set(config, '{decisionModelKey}', 'null'::jsonb), updated_at = now()
WHERE config->>'decisionModelKey' IS NOT NULL;

-- General behavior planning has interpreted this historical selector as rules_model since 3.29.
UPDATE ai_runtime.planner_config
SET implementation = 'rules_model', model_key = NULL, updated_at = now()
WHERE implementation = 'jev';
