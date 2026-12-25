# Copy into Claude or Codex

```text
Work on my BMW G87 iDrive 8 PP DATA project. Read car-apps/AGENTS.md, then apps/pp_engine_preview/source/AGENTS.md, docs/HANDOFF.md and docs/WORKFLOW.md inside that source directory. Check both Boostedda13 repos against remote main and preserve unrelated work.

My priority is fast, continuous live data in PP DATA and PP FUEL on the cluster before opening the head-unit app, across tab changes and after leaving it. The G87 still failed with 0.2.65. Verify what is installed and collect the exact background caption or logs for 0.2.66 or later before claiming a cause. Separate rendering, ownership, permissions, RPM gating, TASU startup and grouped reply decoding. Reproduce offline where possible. Consider a separate widget app only if the existing independent reader needs it.

Keep a single diagnostic owner. Global Diagnostics Off must block all new PP requests even after wake. The climate-bar PP slider only controls background reads. Keep it visible beside passenger heat with zero shortcuts. No competing polling, control writes from widgets, stale readings presented as live, safe mode bypasses or simulated data in a live feed. Preserve my SAE widget design and shift artwork.

Use parallel review where available. Follow the workflow for tests, previews and deployment. Work directly on main without extra worktrees. Commit and push completed source changes only to Boostedda13/car-apps and publish tested runtime changes only to Boostedda13/PP-ID8-APPS main. Never push to upstream. For docs alone skip version bumps and packaging. Report exact commits, installed dependencies, offline evidence and the remaining parked checks.
```
