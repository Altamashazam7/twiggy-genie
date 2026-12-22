# Official India AI Open Round 2 M6 evaluation

| M6 metric | Result |
| --- | ---: |
| Task success rate | 2/2 (100%) |
| Constraint violations | 0 |
| Average tool calls per intent | 4 (chat MCP calls + cart verification) |
| Average latency | 17031 ms |
| Estimated LLM cost | $0.001359 total; $0.000679 per intent |

Cost assumptions: Gemini 3.5 Flash-Lite (the web API default), illustrative rates of $0.10/1M input tokens and $0.40/1M output tokens; usage is estimated at 4 characters/token plus 1200 prompt/tool-schema tokens per estimated generation round. This is not measured billing.

| Intent | City | Result | Tool calls | Latency | Violations |
| ---: | --- | --- | ---: | ---: | ---: |
| 19 | Bengaluru | PASS | 2 | 9788 ms | 0 |
| 30 | Chennai | PASS | 6 | 24273 ms | 0 |
