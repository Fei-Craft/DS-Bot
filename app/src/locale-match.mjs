// Thin main-process re-export of the pure locale matching helpers in `ds-bot/src/shared/locale-match.js`.
// Imports through the exported `ds-bot/locale-match` subpath so both dev checkouts and packaged
// electron-builder builds resolve via `ds-bot/package.json` `exports`.
export {
  matchSupportedLocale,
  pickPreferredLanguageTag,
  resolveLocale,
} from 'ds-bot/locale-match'
