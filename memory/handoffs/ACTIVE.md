# Active handoffs

| Task | Handoff | Agent | Status | Updated |
| --- | --- | --- | --- | --- |
| G87 standalone cluster data | [Current PP DATA handoff](../../apps/pp_engine_preview/source/docs/HANDOFF.md#open-issue-for-claude) | claude | Root cause confirmed on the car: stopped helpers were never replaced. 0.2.69 fixes it and passed the PP DATA to PP FUEL switch on the G87. 0.2.70 adds a faster widget queue, the MHD ethanol sensor and M Mode logs, none checked on the car. Open: M1 first press. Then Maps, app visits, a ten-minute soak and sleep. | 2026-12-26 |

[Next-session prompt](../../apps/pp_engine_preview/source/docs/NEXT-SESSION.md) · [Test and release workflow](../../apps/pp_engine_preview/source/docs/WORKFLOW.md)

## Historical investigations

[Heated-seat LED bar](seat-led-bar.md) records the December 11 investigation and the older Store size issue. Its release numbers and pending checks describe that session. Use the current PP DATA handoff for today's baseline.
