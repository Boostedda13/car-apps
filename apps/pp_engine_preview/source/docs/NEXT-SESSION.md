# Copy into Claude or Codex

```text
Work on my BMW G87 iDrive 8 PP DATA project. Read car-apps/AGENTS.md, then apps/pp_engine_preview/source/AGENTS.md, docs/HANDOFF.md and docs/WORKFLOW.md inside that source directory. Check both Boostedda13 repos against remote main and preserve unrelated work.

My priority is fast, continuous live data in PP DATA and PP FUEL on the cluster before opening the head-unit app, across tab changes and after leaving it. The G87 showed that a stopped helper was never replaced, so data ended at the first widget switch. 0.2.69 fixed this and passed that switch on the car. 0.2.70 adds a faster widget queue, the MHD ethanol sensor and M Mode logs. Read the open issue in HANDOFF.md. Confirm 0.2.70 on the car: widget speed with PP DATA open, the ethanol value, and the first M1 press after the update. Then check Maps and an app visit, then a ten-minute soak and a sleep/wake. Fix the first substantiated failure and add a regression test.

Keep a single diagnostic owner. Only the climate-bar PP slider controls widgets and their background reader. Leave PP DATA as well to stop foreground reads. Keep the slider visible beside passenger heat with zero shortcuts. No competing polling, control writes from widgets, stale readings presented as live, safe mode bypasses or simulated data in a live feed. Preserve my SAE widget design and shift artwork.

Use parallel review where available. Follow the workflow for tests, previews and deployment. Work directly on main without extra worktrees. Commit and push completed source changes only to Boostedda13/car-apps and publish tested runtime changes only to Boostedda13/PP-ID8-APPS main. Never push to upstream. For docs alone skip version bumps and packaging. Report exact commits, installed dependencies, offline evidence and the remaining parked checks.
```
