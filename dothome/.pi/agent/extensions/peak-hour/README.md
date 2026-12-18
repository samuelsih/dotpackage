# peak-hour

Adjust Pi cost accounting for a provider or model during configured time windows.

The extension changes only Pi cost values. It does not change provider billing. It adjusts finalized assistant messages through `message_end`. Compaction summaries, cache warming, tool-internal usage, and pre-request estimates keep catalog prices.

## Files

- `~/.pi/agent/peak-hour.json`: active configuration. This dotpackage tracks it as `dothome/.pi/agent/peak-hour.json`.
- `~/.pi/agent/extensions/peak-hour/index.ts`: extension entry point.

Pi loads the extension factory at startup. Edits to `peak-hour.json` take effect after `/reload`, a new session, or a restart.

If `peak-hour.json` does not exist, the extension writes a safe file with `{"rules": []}` and stays disabled for that run. If the file exists but is invalid, the extension writes one error to stderr and calls `process.exit(1)`. Unknown fields are ignored. Wrong types, missing fields, and invalid values cause an error.

## Configuration

```json
{
  "rules": [
    {
      "provider": "deepseek",
      "models": ["deepseek-flash"],
      "timezone": "UTC",
      "windows": [
        {
          "days": ["mon", "tue", "wed", "thu", "fri"],
          "times": [["00:00", "01:00"], ["10:00", "24:00"]],
          "rates": {
            "input": 0.15,
            "output": 0.6,
            "cacheRead": 0.003,
            "cacheWrite": 0
          },
          "tiers": [
            {
              "inputTokensAbove": 200000,
              "input": 0.1,
              "output": 0.4,
              "cacheRead": 0.002,
              "cacheWrite": 0
            }
          ]
        }
      ]
    }
  ]
}
```

### Rule fields

- `provider`: required exact provider ID. It does not accept `*`.
- `models`: required non-empty list of exact model IDs or `*`.
- `timezone`: required IANA timezone, such as `UTC` or `Asia/Jakarta`.
- `windows`: required non-empty list.

### Window fields

- `times`: required non-empty array of `[start, end]` pairs. All pairs use the same `days` or `dates`, `rates`, and `tiers`.
- Each start time is from `00:00` through `23:59`. Each end time is from `00:01` through `24:00`. `00:00` to `24:00` is a full day.
- The start time is inclusive. The end time is exclusive.
- The end time must differ from the start time.
- If the end time is earlier than the start time, that pair continues into the next day. For example, `22:00` to `02:00` is valid.
- `days` or `dates`: optional and mutually exclusive. If neither is set, the window applies every day.
- `days`: non-empty list of lowercase names: `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, `sun`.
- `dates`: non-empty list of calendar dates in `YYYY-MM-DD` format.
- The weekday or date refers to the start day. A Monday pair from `22:00` to `02:00` includes Tuesday from `00:00` to `02:00`.
- `rates`: required object with `input`, `output`, `cacheRead`, and `cacheWrite`. Each value is a finite number >= 0 in USD per million tokens.
- `tiers`: optional array. Each tier has `inputTokensAbove`, `input`, `output`, `cacheRead`, and `cacheWrite`. The tier with the highest threshold below total request input tokens wins. If no tier matches, the window base rates apply. Window rates replace catalog rates completely.

### Match order

The extension checks rules from top to bottom. It uses the first rule with a matching provider, a matching model, and an active window. If that rule has no active window, it checks the next rule. Inside a rule, it uses the first active window.

### Cost calculation

The extension uses `message.timestamp` as the request start time. It recalculates the cost from token counts and the selected window rates with Pi's cost formula, including `cacheWrite1h`. It does not change token counts.

If no window is active, the message stays unchanged.

## Footer alert

When the active model matches a rule but no window is active, the footer shows `! peak hour`. The alert updates on model changes and at each minute boundary. It clears when a window is active or the model has no rule.
