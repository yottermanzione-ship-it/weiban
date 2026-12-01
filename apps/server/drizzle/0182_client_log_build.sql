ALTER TABLE client_logs.issue_groups ADD COLUMN last_numeric_build bigint;

-- Retained samples are the only evidence of historical builds within a version.
UPDATE client_logs.issue_groups AS g SET last_numeric_build = samples.build
FROM (
  SELECT fingerprint, version, max((event->>'build')::bigint) AS build
  FROM client_logs.events
  WHERE version ~ '^[0-9]+[.][0-9]+[.][0-9]+$'
    AND event->>'build' ~ '^[0-9]{1,12}$'
  GROUP BY fingerprint, version
) AS samples
WHERE g.fingerprint = samples.fingerprint AND g.last_version = samples.version;
