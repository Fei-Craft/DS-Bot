// Desktop-only retryable lazy wrapper for sidebar-account-menu.js so the account menu
// items, sign-out confirmation dialog, and menu icons stay out of cold-start JS until clicked.
import { createCompactLazy } from './compact-lazy.js'

export const AccountMenuPopover = createCompactLazy({
  name: 'sidebar-account-menu',
  load: () => import('../../../../ds-bot/src/client/sidebar-account-menu.js'),
  chunkPattern: /\/sidebar-account-menu(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.AccountMenuPopover,
})
