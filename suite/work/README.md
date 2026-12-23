/**
 * Pinned repository copies for edit-family suite tasks (PLAN.md §8.3).
 *
 * Tasks marked "requiresCopy": true run against a copy of their repo at a
 * pinned commit in THIS directory - never against the live working tree.
 * The runner skips such tasks when the copy is missing, RESETS the copy to its
 * pin before every run (so edits never accumulate between runs), and scores
 * the result from the copy's git state (PLAN.md §8.3, suite/scoring.ts).
 *
 * Setup example (run from the repo root):
 *   git clone C:/Users/user/projects/pi-toolkit suite/work/edit-comment
 *   cd suite/work/edit-comment && git checkout <pinned-sha>
 *
 * This directory is gitignored except for this README: pins are machine-local.
 */
