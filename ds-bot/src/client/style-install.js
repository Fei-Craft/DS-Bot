// Runtime stylesheet installer for DS Bot (separated from styles.js so callers
// that only install dynamic or lazy styles never pull SHELL_CSS / CONVERSATION_CSS
// into the desktop cold-start JavaScript bundle).
export { tailSheets, syncTailOrder, installStyles, installLastStyles } from './style-install-core.js'
export { installCompiledStyles } from './style-compile.js'
