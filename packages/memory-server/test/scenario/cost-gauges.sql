-- Load before startup so the first refresh includes real lifetime samples.
INSERT INTO cycles (timestamp, label, model, cost_usd, input_tokens, output_tokens,
                    cache_read_tokens, cache_write_tokens)
VALUES ('2000-01-01', 'gauge-fixture', NULL, 0.10, 11, 22, 33, 44),
       ('2000-01-02', 'gauge-fixture', NULL, 0.05, 55, 66, 77, 88),
       ('2000-01-03', 'gauge-other', 'other-model', 0.25, 2, 3, 4, 5);
