# Paste into a new PP DATA session

```text
This is my dedicated PP DATA iDrive 8 project. Use Boostedda13/car-apps on main for development, under apps/pp_engine_preview/source. Use Boostedda13/PP-ID8-APPS on main only as my personal MGU Store. If a checkout is missing, clone my repo. Verify both remotes and keep my existing edits. IterioDev and Robert Nisipeanu repositories are read-only references. Do not propagate changes upstream or publish other apps.

Start with AGENTS.md, docs/HANDOFF.md, and docs/WORKFLOW.md in the development source directory. Check the current app and companion versions on both main branches. Run the Node 24 suite, the Python packaging test and `python3 -B tools/dev/replay-regressions.py` from the source directory. The release checks run against the working code and newly built packages. Both must pass. For runtime changes, follow the Node 8 compatibility, renderer preview, and package verification steps that apply. Keep fixtures, local previews, and donor SDK files out of what goes on the car. In Overlays 0.1.21, each confirmed seat heat level adds one red 24 × 8 px block. Use the same four positions and 8 px gaps for every supported seat. The other positions stay transparent, and Off leaves the seat glyph. Test the first three-to-four transition and the first four-to-Off transition on both seats, including delayed acknowledgements. Check zero alpha in all gaps and unlit positions. An independent stripe under the overlay remains visible through those pixels. The source of the line on the car remains open. Carry forward the outstanding head-unit checks.

Use the regular Settings layout I approved in 0.2.34 as the visual reference. Preserve the Simulate button and the two RPM inputs added since then. The inputs appear when Shift Encouragement is on. The handoff records the control order, borders, and knob behavior.

Keep PP DATA modular and page-scoped. Preserve the shared theme, touch and knob behavior, manufacturer safety prerequisites, separate transparent overlays, and confirmed vehicle state. Use teammates for parallel review where available and cross-check their findings. When the requested work is ready, update the relevant docs, commit and push to my development main, then publish approved app/tool changes to my Store main and verify both. Use the existing checkouts and avoid extra worktrees. For test-only and documentation-only changes, keep the existing package versions. Tell me the published versions, what passed, and what still needs a car check.

My next PP DATA task is: [describe it here]
```
