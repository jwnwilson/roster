# ROS-45 desktop delete check: labelled wiring check (NOT a native-sheet proof)

Main a1ab2b6, fresh ROSTER_HOME, `electron-vite dev` (desktop app), renderer driven over CDP (window.roster), main-process inspector (9229).
The main-process `dialog.showMessageBox` is stubbed to record the options it is called with and return a set answer (0 = Cancel, 1 = Delete). The real native sheet is NOT shown and NOT clicked.

What this proves: the confirm wording and button labels passed to the dialog, the Cancel/Delete result mapping (false on Cancel, true on Delete), the session state after each answer, and the `session-deleted` broadcast reaching the renderer.

What this does NOT prove: that the native sheet renders or that its buttons work. Native-sheet verification is an open gap until macOS Accessibility and Screen Recording are granted to the launching app.

| Step | Result |
|---|---|
| 00 stub installed | PASS |
| 01 create agent | PASS |
| 02 create session | PASS |
| 03 archive (precondition) | PASS |
| 05a dialog message text | PASS: `Delete "Wiring session <stamp>"?`, type warning |
| 05b dialog labels and cancel mapping | PASS: buttons [Cancel, Delete], cancelId 0 |
| 05 Delete → Cancel: resolves false, session kept, no broadcast | PASS |
| 06 Delete → Delete: answered Delete, resolves true, session gone | PASS |
| 07 session-deleted broadcast reaches renderer | PASS |

Result: 9 of 9. Native sheet: open gap. Raw data in results.json (includes the recorded dialog calls).
