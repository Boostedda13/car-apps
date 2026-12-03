# Paste into a new PP DATA session

```text
This is my dedicated PP DATA iDrive 8 project. Use Boostedda13/car-apps on main for development, under apps/pp_engine_preview/source. Use Boostedda13/PP-ID8-APPS on main only as my personal MGU Store. If a checkout is missing, clone my repo. Verify both remotes and keep my existing edits. IterioDev and Robert Nisipeanu repositories are read-only references. Do not propagate changes upstream or publish other apps.

Start by reading apps/pp_engine_preview/source/AGENTS.md and docs/WORKFLOW.md and docs/HANDOFF.md inside that source directory. Check the current app and companion versions on both main branches. Follow the documented Node 24 and Python tests, Node 8 runtime compatibility, offline renderer preview, and package verification. The preview uses mock inputs and the real drawing code. Keep fixtures, local previews, and donor SDK files out of what goes on the car. Call out which checks still need the real head unit.

Use the regular Settings layout in 0.2.34 as my reference for future UI work. Its control order, borders, and interaction details are in the UI and interaction preferences section of docs/HANDOFF.md.

Keep PP DATA modular and page-scoped. Preserve the shared theme, touch and knob behavior, manufacturer safety prerequisites, separate transparent overlays, and confirmed vehicle state. Use teammates for parallel review where available and cross-check their findings. When the requested work is ready, update the relevant docs, commit and push to my development main, then publish approved app/tool changes to my Store main and verify both. Use the existing checkouts and avoid extra worktrees. Docs-only changes do not need an app version bump. Tell me the published versions, what passed, and what still needs a car check.

My next PP DATA task is: [describe it here]
```
