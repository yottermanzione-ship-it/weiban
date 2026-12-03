-- Disable the retired protocol only. A shared relay may still serve ordinary models.
UPDATE model_access.upstreams
SET enabled = false, updated_at = now()
WHERE kind = 'jev' AND enabled;

UPDATE model_access.model_routes
SET enabled = false, updated_at = now()
WHERE enabled AND (
  model_key ~* '^(jev/|jev-(latest|[0-9]+([.][0-9]+)*)$)'
  OR upstream_model_id ~* '^(jev/|jev-(latest|[0-9]+([.][0-9]+)*)$)'
  OR upstream_id IN (SELECT id FROM model_access.upstreams WHERE kind = 'jev')
);

UPDATE model_access.model_catalog
SET enabled = false, updated_at = now()
WHERE enabled AND (
  model_key ~* '^(jev/|jev-(latest|[0-9]+([.][0-9]+)*)$)'
  OR upstream_model_id ~* '^(jev/|jev-(latest|[0-9]+([.][0-9]+)*)$)'
);

UPDATE model_access.settings
SET value = value #- '{internal,planner}', updated_at = now()
WHERE key = 'model_uses' AND value->'internal' ? 'planner';
