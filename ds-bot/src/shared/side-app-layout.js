// The Side App layout modes (docs/plans/2026-11-25-side-app-workbench.md): the team's
// global default lives in `state.prefs.sideAppLayout` and a Bot's or group's own
// override in `state.bots[id].sideAppLayout` / `state.rooms[id].sideAppLayout`. An
// absent value follows the level above, and an absent global means `sidebar`.
export const SIDE_APP_LAYOUTS = Object.freeze(['sidebar', 'drawer', 'workbench', 'fullscreen', 'window'])
const VALID = new Set(SIDE_APP_LAYOUTS)

export function isSideAppLayout(value) {
  return VALID.has(value)
}

// A saved value this version does not know — written by a newer host or left after a
// downgrade — never breaks the reader: it falls back to the level above.
export function validSideAppLayout(value) {
  return VALID.has(value) ? value : undefined
}

// Resolution order: the subject's own valid override, then the team's valid global,
// then `sidebar`.
export function resolveSideAppLayout(override, global) {
  return validSideAppLayout(override) ?? validSideAppLayout(global) ?? 'sidebar'
}
