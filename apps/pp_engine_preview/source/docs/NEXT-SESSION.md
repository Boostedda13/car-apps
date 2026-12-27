# Copy into Claude or Codex

```text
Work on my BMW G87 iDrive 8 PP DATA project. Read car-apps/AGENTS.md, then apps/pp_engine_preview/source/AGENTS.md, docs/HANDOFF.md and docs/WORKFLOW.md inside that source directory. Check both Boostedda13 repos against remote main and preserve unrelated work.

My priority is fast, continuous live data in the PP cluster widgets before opening the head-unit app, across tab changes and after leaving it. Work through "Open car checks" in HANDOFF.md, starting with one-tap seat heat with its red symbols, the first M1 press after a long sleep and boost speed. Ask before changing or restarting anything on the car. Fix the first substantiated failure and add a regression test that fails without the fix.

Keep a single diagnostic owner. Only the climate-bar PP DASH button controls widgets and their background reader. Leave PP DATA as well to stop foreground reads. Keep it visible beside the heated steering wheel button with zero shortcuts. No competing polling, control writes from widgets, stale readings presented as live, safe mode bypasses or simulated data in a live feed. Preserve my SAE widget design and shift artwork.

Use parallel review where available. Follow the workflow for tests, previews and deployment. Work directly on main without extra worktrees. Commit and push completed source changes only to Boostedda13/car-apps and publish tested runtime changes only to Boostedda13/PP-ID8-APPS main. Never push to upstream. For docs alone skip version bumps and packaging. Report exact commits, installed dependencies, offline evidence and the remaining parked checks.
```
