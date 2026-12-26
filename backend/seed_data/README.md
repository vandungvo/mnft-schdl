# Bundled database snapshots

`riverside_demo.db` is the English demo plant "Riverside Alloy Wheels - Plant 1", with the order
book for the presentation of 27 Dec 2026: 138 orders (14 Dec 2026 - 30 Jan 2027), period
"Weeks 51-52" committed and closed, period "Weeks 53-01" (28 Dec - 10 Jan) with 11 options already
solved but not committed, its what-if variant "Rush export order", and factory version 2 (a third
CNC lathe from 11 Jan 2027). Options are solved in advance because the free Render plan is too slow
to solve a two-week period live.

It was produced by `research/demo_video/seed_demo_2026_12.py --budget 90` on an empty database and
compacted with `VACUUM INTO`. Solver runs stop on time, so a new run gives slightly different
options. The Render deployment copies it into place whenever the container starts without a
database (`MNFT_SEED_DATABASE`, see `backend/docker-entrypoint.sh` and `render.yaml`); migrations
run afterwards, so an older snapshot is upgraded automatically.

The user guide and the demo video use the previous snapshot (9 Nov 2026 - 2 Jan 2027), made by
`research/demo_video/seed_demo.py`; it is in the git history of this file (commit 72235aa).

To refresh it: start the demo backend with `research/demo_video/start_demo.ps1 -Reset`, run the
seed script, stop the backend, then `VACUUM INTO` the demo database to this path.
