// Starts the sidebar-link chunk with the shell. The module itself stays out of the
// first-paint HTML graph; callers wait on this promise before routing a click.
export const sidebarLinksReady = import('./sidebar-links.js')
