# Sidebar list mode: direct chats and group chats apart

Status: proposed.

## Why

A team with more than a handful of Bots has one flat list. Chats with a single
Bot and group chats that answer at the same time sit in the same column, and the
only grouping the sidebar offers is a folder the user makes by hand, entry by
entry. Classic QQ separated the two, and the difference matters while work is
running: a user watching for one Bot's answer loses the row among groups.

Manual folders are not a substitute. A folder takes the whole row out of the
main order, it is renamed and folded by hand, and `docs/plans/2026-11-04-sidebar-sections.md`
settles that folders never nest.

## What

`TeamSidebar` accepts an optional `listView` prop. When it is absent — every
host that does not pass it, including the plugin surfaces — the sidebar behaves
exactly as today.

`listView` carries the user's choice and two callbacks:

```js
{
  mode: 'original' | 'type',
  folds: { direct: boolean, room: boolean },
  onModeChange(mode),
  onFoldChange(type, collapsed),
}
```

In `type` mode the sidebar lists two sections, `Direct chats` (Bots) then
`Group chats` (rooms), each with its own fold and its own count. Everything
else stays: the Main Bot stays pinned at the top, rows keep their native markup,
their avatars, unread dots and menus, custom folders are untouched and come back
when the user switches to `original`, and a fold never closes the conversation
the user is reading.

A toggle beside the list switches between the two modes. The choice is stored
with `ds-bot.sidebar-list.v1` in `localStorage`, so it survives a restart without
touching the roster or the DSH profile.

Grouping is a projection of the order the sidebar already computes:
`groupTeamEntriesByType(ordered, folds)` splits `orderedTeamEntries` output by
entry kind, and `sidebarEntryVisible(entry, roster, activeId)` holds the one
visibility rule both the sections and the keyboard cursor use, so a hidden Bot
does not reappear in a type section. `visibleSidebarTargets` takes the same
`listView`, which keeps ⌘1…⌘9 on the rows the user can see.

## Non-goals

- No automatic mode for existing users. The default stays `original`; the
  desktop app stores whatever the user last chose.
- No change to `docs/plans/2026-11-04-sidebar-sections.md`. Type sections are a
  view, not folders: they are not draggable, not renamable, and cannot hold a
  subset of the team.
- No filtering by "unread only" or by Bot; only the two kinds are separated.
- Grouping lives in the shell's sidebar, not in the Bot plugin API. Window
  plugins get slots, themes and styles, not list composition, so this stays in
  `app/ui` and `ds-bot/src/client`.

## Testing

`ds-bot/test/sidebar-list-mode.test.js` covers the projection, the visibility
rule, the keyboard targets and a rendered sidebar in both modes; the sidebar
render test in `ds-bot/test/sidebar-switch.test.js` covers the toggle and the
folds.