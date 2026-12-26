# Copy into Claude or Codex

```text
Work on my BMW G87 iDrive 8 PP DATA project. Read car-apps/AGENTS.md, then apps/pp_engine_preview/source/AGENTS.md, docs/HANDOFF.md and docs/WORKFLOW.md inside that source directory. Check both Boostedda13 repos against remote main and preserve unrelated work.

My priority is fast, continuous live data in PP DATA and PP FUEL on the cluster before opening the head-unit app, across tab changes and after leaving it. After 0.2.67 shipped, I still get live widget data only with PP DATA open. PP DATA Widgets and PP DATA Diagnostics already exist as separate components. Keep the dashboard closed on exit. Read the open issue in HANDOFF.md. Verify installed versions and the current caption before relying on the older Check diagnostics report. Trace cold start and foreground release through the actual reader process, fresh RPM, TASU and the first rendered measurement. The local package test uses simulated vehicle inputs and cannot confirm those steps on my G87. Fix the first substantiated failure and add a regression test.

Keep a single diagnostic owner. Only the climate-bar PP slider controls widgets and their background reader. Leave PP DATA as well to stop foreground reads. Keep the slider visible beside passenger heat with zero shortcuts. No competing polling, control writes from widgets, stale readings presented as live, safe mode bypasses or simulated data in a live feed. Preserve my SAE widget design and shift artwork.

Use parallel review where available. Follow the workflow for tests, previews and deployment. Work directly on main without extra worktrees. Commit and push completed source changes only to Boostedda13/car-apps and publish tested runtime changes only to Boostedda13/PP-ID8-APPS main. Never push to upstream. For docs alone skip version bumps and packaging. Report exact commits, installed dependencies, offline evidence and the remaining parked checks.
```
