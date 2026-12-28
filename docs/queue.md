# Queue

- A subagent's unread input (a message from its parent that DSH cleared at the stop) is not put back; only root sessions get theirs.
- A subagent whose parent is itself a subagent is not resumed (DSH loads neither directly). Would need the grandparent to message the parent first; rare at DSH's default delegation depth of 1.
- First boot after upgrading from 0.1.x: `stopped.json` has no `started`, so every job registered before boot counts as the previous process's. On 2026-11-15 this woke five idle subagents over jobs an older restart had killed 2.5 h earlier; they found nothing lost and finished. One-time per upgrade and harmless; a fix would take the previous start from the oldest turn the previous stop cut, or treat jobs older than the window before `previousStop` as stale.
- 0.5.2 shipped on unit tests and a replay of the real hard-stopped log. Seen live (2026-12-13 boot, `scan: 84 of 4362`): the scan window follows the log files' mtimes (about 79 session logs written in the 24 h before that boot by a rough count), and open-turn sessions get skip lines with a reason. Still not run: the three e2e runs (`term`, `term idle`, `kill`), which need a real DSH stop.
- After two stops within two minutes, a job already named in the first notice is named again in the second: `lostJobs` clears open jobs a notice named, but not ones DSH's teardown settled.
