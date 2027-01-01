// Re-export pure computer-use tool classification helpers from `src/shared/`
// so host callers keep their existing import path while frontend code imports
// `ds-bot/src/shared/computer-catalog.js` directly without crossing into `src/host/`.
export * from '../../shared/computer-catalog.js'
