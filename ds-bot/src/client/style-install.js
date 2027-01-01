// Runtime stylesheet installer for DS Bot (separated from styles.js so callers
// that only install dynamic or lazy styles never pull SHELL_CSS / CONVERSATION_CSS
// into the desktop cold-start JavaScript bundle).
// Plain stylesheet insertion lives in style-sheet.js; DSH fragment-selector compilation
// lives in style-compile.js and loads on demand in the desktop build.
export { installLastStyles, installStyles, syncTailOrder, tailSheets } from './style-sheet.js'
export { installCompiledStyles } from './style-compile.js'
