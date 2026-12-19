// Thin main-process re-export of the pure locale matching helpers in `ds-bot/src/shared/locale-match.js`.
// Resolves through `app/node_modules/ds-bot` so both dev checkouts and packaged electron-builder
// builds (where `ds-bot`'s `files` includes `src/shared/`) load the same shared implementation.
export {
  matchSupportedLocale,
  pickPreferredLanguageTag,
  resolveLocale,
} from '../node_modules/ds-bot/src/shared/locale-match.js'
