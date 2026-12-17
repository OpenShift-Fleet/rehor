-- Seed task outcome reports and historical notifications.
INSERT INTO tasks (external_key, source_type, status, instance_id)
VALUES ('staged-report', 'jira', 'done', 'scenario-fixtures'),
       ('rest-report', 'jira', 'done', 'scenario-fixtures'),
       ('stale-report', 'jira', 'done', 'scenario-fixtures'),
       ('invalid-report', 'jira', 'done', 'scenario-fixtures');

WITH reports AS (
    INSERT INTO task_outcome_reports (task_id, decision, confidence, reason, reporting_cycle_id, evidence)
    SELECT id, 'accepted', 'conclusive', 'Verified completion', 2147483648,
           CASE WHEN external_key = 'invalid-report' THEN '{}'::jsonb ELSE '[]'::jsonb END
    FROM tasks WHERE instance_id = 'scenario-fixtures'
    RETURNING id, task_id
)
UPDATE tasks SET outcome_report_id = reports.id FROM reports WHERE tasks.id = reports.task_id;

INSERT INTO slack_notifications (external_key, source_type, event_type, message, sent_at)
VALUES ('staged-report', 'jira', 'old', 'Old message', '2025-01-02 03:04:05+00'),
       ('staged-report', 'manual', 'pr_created', 'PR opened', '2025-01-02 03:04:06.123456+00');

INSERT INTO tasks (external_key, source_type, status, instance_id)
VALUES ('status-working', 'jira', 'in_progress', 'Řehoř Hrubý z Jelení'),
       ('status-review', 'jira', 'pr_open', 'Řehoř Hrubý z Jelení'),
       ('status-changes', 'jira', 'pr_changes', 'Řehoř Hrubý z Jelení'),
       ('status-done', 'jira', 'done', 'Řehoř Hrubý z Jelení'),
       ('progress-task', 'github', 'done', NULL);

-- Seed closed and expired check-ins without the cycle completion API.
INSERT INTO cycle_runs (task_id, instance_id, transcript, progress, created_at)
SELECT id, 'progress-bot', 'closed', '{"last_step":"closed"}', NOW() - INTERVAL '1 hour'
FROM tasks WHERE external_key = 'progress-task';

INSERT INTO cycle_runs (task_id, instance_id, progress, created_at)
SELECT id, 'progress-bot', '{"last_step":"expired"}', NOW() - (n || ' hours')::interval
FROM tasks CROSS JOIN generate_series(3, 52) AS n WHERE external_key = 'progress-task';

-- Seed directly without emitting task events.
INSERT INTO tasks (external_key, source_type, status, instance_id)
VALUES ('document-scenario', 'jira', 'done', 'document-fixtures'),
       ('document-scenario', 'manual', 'archived', 'document-fixtures');

-- A Python writer can store integers outside JS's safe range.
INSERT INTO task_documents (task_id, name, data)
SELECT id, 'python-number', '9007199254740993'::jsonb
FROM tasks WHERE external_key = 'document-scenario' AND source_type = 'manual';

-- Simulate a release between the contended upsert and its follow-up SELECT.
CREATE FUNCTION scenario_release_contended_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM inserted_lock) THEN
        DELETE FROM session_locks WHERE lock_key = 'scenario-raced-away';
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER scenario_release_contended_lock AFTER INSERT ON session_locks
    REFERENCING NEW TABLE AS inserted_lock
    FOR EACH STATEMENT EXECUTE FUNCTION scenario_release_contended_lock();

INSERT INTO tasks (external_key, source_type, status, title, repo)
VALUES ('cycle-shared', 'jira', 'done', 'Jira task', 'org/jira'),
       ('cycle-shared', 'github', 'pr_open', 'GitHub task', 'org/github'),
       ('cycle-github-only', 'github', 'done', NULL, 'org/github'),
       ('cycle-fk-race', 'jira', 'done', NULL, NULL);

INSERT INTO cycle_runs (instance_id, started_at, created_at, progress, tool_calls, tokens_used)
VALUES ('cycle-merge', '2025-01-01T00:00:00Z', NOW() - INTERVAL '3 hours', '{"last_step":"expired"}', NULL, NULL),
       ('cycle-groups', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z', '{"external_key":"cycle-shared"}', 2147483647, NULL),
       ('cycle-groups', '2025-01-01T00:01:00Z', '2025-01-01T00:01:00Z', '{"external_key":"cycle-github-only","repo":"org/orphan"}', NULL, NULL),
       ('cycle-groups', '2025-01-01T00:02:00Z', '2025-01-01T00:02:00Z', '{}', NULL, NULL);

-- Force a real FK violation after the REST existence check; the failed INSERT rolls back the DELETE.
CREATE FUNCTION scenario_lose_cycle_task() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM tasks WHERE id = NEW.task_id AND external_key = 'cycle-fk-race';
    RETURN NEW;
END;
$$;
CREATE TRIGGER scenario_lose_cycle_task BEFORE INSERT ON cycle_runs
    FOR EACH ROW WHEN (NEW.task_id IS NOT NULL AND NEW.instance_id = 'cycle-race')
    EXECUTE FUNCTION scenario_lose_cycle_task();

-- Fixed float32 vectors isolate exact small embedding maps from model differences.
INSERT INTO memories (id, category, title, content, tags, embedding, created_at, metadata)
VALUES (-1, 'projection', 'Newest preset', 'First', NULL,
        (ARRAY[0.01::real, 0.25::real] || array_fill(0::real, ARRAY[382]))::vector, '2025-01-02 03:04:06+00', NULL),
       (-2, 'projection', 'Oldest preset', 'Second', ARRAY['projection'],
        (ARRAY[0.05::real, -0.25::real] || array_fill(0::real, ARRAY[382]))::vector, '2025-01-02 03:04:05+00', 'null');

INSERT INTO slack_notifications (external_key, source_type, event_type, message, sent_at)
VALUES ('integration-notify', 'jira', 'old', 'Expired', NOW() - INTERVAL '49 hours'),
       ('integration-digest-old', 'digest', 'daily_digest', 'Historical', NOW() - INTERVAL '7 days');

INSERT INTO tasks (external_key, source_type, status, title, repo, instance_id, artifacts, metadata, created_at)
VALUES ('integration-open', 'manual', 'pr_open', 'Open PR', 'org/repo', 'integration-digest',
        '[{"type":"pull_request","name":"PR #42","url":"https://example.test/pr/42"}]', '{}', NOW() - INTERVAL '3 days 1 hour'),
       ('integration-changes', 'manual', 'pr_changes', NULL, 'org/repo', 'integration-digest',
        '[]', '{"prs":[{"number":99,"url":"https://example.test/pr/99"}]}', NOW() - INTERVAL '1 day 1 hour'),
       ('integration-done', 'manual', 'done', NULL, NULL, 'integration-digest', '[]', '{}', NOW());

INSERT INTO slack_digest_queue (instance_id, jira_key, event_type, message)
VALUES ('integration-digest', 'integration-queued', 'pr_created', 'Legacy queued message');

INSERT INTO org_members (username, org, is_member, checked_at)
VALUES ('stale-user', 'integration-org', true, NOW() - INTERVAL '25 hours'),
       ('integration-bot[bot]', 'integration-org', false, NOW());

-- Analytics joins by external key even across source types and instances.
INSERT INTO tasks (external_key, source_type, status, title, repo, instance_id, last_addressed)
VALUES ('cost-shared', 'jira', 'archived', 'Fix CVE', 'org/jira', 'other-instance', NOW() - INTERVAL '10 days'),
       ('cost-shared', 'github', 'done', 'Mirror issue', 'org/github', 'other-instance', NOW());

INSERT INTO cycles (timestamp, label, model, instance_id, external_key, work_type, summary,
                    repo, cost_usd, num_turns, duration_ms, no_work, is_error, cost_status)
SELECT ts::timestamptz, 'analytics-fixture', 'fixture-model', 'cost-analytics', external_key, work_type,
       summary, repo, cost, turns, duration, idle, error, cost_status
FROM (VALUES
    ('2025-01-02T23:00:00Z', 'cost-shared', 'new_ticket', NULL, 'org/cycles', 0.50, 2, 10, FALSE, FALSE, 'provider'),
    ('2025-01-03T01:00:00Z', 'cost-shared', 'pr_review', NULL, 'org/cycles', 0.25, 4, 30, FALSE, FALSE, NULL),
    ('2025-01-03T03:00:00Z', 'cost-shared', 'pr_review', NULL, 'org/cycles', 0.125, 6, 50, FALSE, FALSE, NULL),
    ('2025-01-03T04:00:00Z', 'cost-single-review', 'pr_review', NULL, 'org/cycles', 0.375, 8, 70, FALSE, FALSE, NULL),
    ('2025-01-03T05:00:00Z', 'cost-investigation', 'new_ticket', 'Needs an Investigation', 'org/second', 1.25, 10, 90, FALSE, FALSE, 'estimated'),
    ('2025-01-03T06:00:00Z', NULL, NULL, NULL, 'org/idle', 0.0625, 42, 110, TRUE, TRUE, NULL),
    ('2025-01-03T07:00:00Z', NULL, NULL, NULL, NULL, 0.1875, 0, 0, FALSE, TRUE, NULL)
) AS fixture(ts, external_key, work_type, summary, repo, cost, turns, duration, idle, error, cost_status);

INSERT INTO cycles (instance_id, label, timestamp, cost_usd)
VALUES ('cost-range', 'range-fixture', '2025-01-01T23:59:59Z', 0.5),
       ('cost-range', 'range-fixture', '2025-01-02T00:00:00Z', 1),
       ('cost-range', 'range-fixture', '2025-01-03T00:00:00Z', 2),
       ('cost-range', 'range-fixture', '2025-01-03T23:59:59Z', 4),
       ('cost-range', 'range-fixture', '2025-01-04T00:00:00Z', 8);
