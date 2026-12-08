-- Reports and Slack notifications are written by tools outside this port.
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
