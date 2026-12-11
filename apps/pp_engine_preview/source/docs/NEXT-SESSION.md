# Paste into a new PP DATA session

```text
This is my dedicated PP DATA iDrive 8 project. Use Boostedda13/car-apps on main for development, under apps/pp_engine_preview/source. Use Boostedda13/PP-ID8-APPS on main only as my personal MGU Store. If a checkout is missing, clone my repo. Verify both remotes and keep my existing edits. IterioDev and Robert Nisipeanu repositories are read-only references. Do not propagate changes upstream or publish other apps.

Read AGENTS.md, docs/HANDOFF.md, docs/WORKFLOW.md and docs/HEATED-SEAT-DRAWING.md. Verify both remote main revisions. Run the Node 24 suite, Python packaging check and tools/dev/replay-regressions.py against both source and archives. The seat indicator draws only confirmed 24 × 8 px red faces. Require alpha zero across gaps, unused faces and boundaries on every native frame, including the first Off frame and a hot restart. Change the underlying theme between frames. Verify the published archive and distinguish PP, IterioDev’s optional buttons and any separately drawn factory indicator. Record physical vehicle results separately from native offline replay.

Use the regular Settings layout I approved in 0.2.34 as the visual reference. Preserve the Simulate button and the two RPM inputs added since then. The inputs appear when Shift Encouragement is on. The handoff records the control order, borders, and knob behavior.

Keep PP DATA modular and page-scoped. Preserve the shared theme, touch and knob behavior, manufacturer safety prerequisites, separate transparent overlays, and confirmed vehicle state. Use teammates for parallel review where available and cross-check their findings. When the requested work is ready, update the relevant docs, commit and push to my development main, then publish approved app/tool changes to my Store main and verify both. Use the existing checkouts and avoid extra worktrees. For test-only and documentation-only changes, keep the existing package versions. Tell me the published versions, what passed, and what still needs a car check.

My next PP DATA task is: [describe it here]
```
