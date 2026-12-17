-- Apply to a fresh disposable database after the server has installed its schema.
BEGIN;
INSERT INTO tasks (external_key, source_type, instance_id, title, summary)
SELECT 'LOAD-' || n, 'jira', 'load', 'Fixture task ' || n, 'Fixture summary'
FROM generate_series(1, 1000) AS n;

INSERT INTO memories (category, title, content, embedding)
SELECT 'learning', 'Fixture memory ' || n, repeat('embedding search fixture ', 12),
       ARRAY(SELECT ((n * d) % 127 + 1)::real / 127 FROM generate_series(1, 384) AS d)
FROM generate_series(1, 5000) AS n;
COMMIT;
ANALYZE tasks;
ANALYZE memories;
