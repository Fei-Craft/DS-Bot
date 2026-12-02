# Independent sessions from Bot settings

- Date: 2026-12-02
- Related: Discussion #2571

A user can start a new conversation from the team’s **New → New session** menu. Choosing a Bot and engine opens a local draft. The session is created on the first send. The new session copies the selected public Bot’s name, role, instructions, workspace and permission preset, and starts with an empty transcript. It belongs to the team’s engine group and has no Bot team tools or Bot memory. Private Bots cannot be used as a source.

The engine picker uses the same detected local routes as Bot settings, including CLI profiles and custom ACP agents. DeepSeek Harness runs model sessions. A local route runs a fresh CLI session. If the selected engine differs from the Bot’s model route, the new session starts with the selected engine’s default model.

Engine groups open a separate list level below the Main Bot card. The group shows when a session is running, and each session shows its running or unread completion status. Back and New Session sit side by side above the rows. Back restores the team list. The archive opens from the bottom of the engine list. Entering and leaving the list or its archive animates the list body and respects reduced motion. The scrollbar has a stable gutter.

New sessions inside a group use the active same-group session’s model, reasoning effort and permission preset, or those of the most recent session in that group. An explicitly chosen agent preset takes precedence. The resulting session starts empty. Archived sessions can be restored, and permanent deletion is offered when a compatible session manager can delete them.

Removing an engine group archives its sessions and hides the group. Restoring one of its sessions from Settings brings back the group and the saved source instructions. A previously ungrouped local CLI session is restored under its saved engine.
