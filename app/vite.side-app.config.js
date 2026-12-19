// The Side App window's page: the main window's sources and plugins, built on their own
// into dist. As a second entry of the main build it reshaped how the main page's chunks
// are split and cost it its cold-start budget, so it gets a build of its own. `npm run
// build` runs this one after the main one, which empties dist/.
// The page stays at the root: the panel reaches the engine through document-relative
// `api/bot`, so a page one directory down would send every call to a path that is not
// there. Its assets go to a directory of their own, so nothing lands beside the main
// page's chunks. The directory keeps the `assets` prefix, and the engine treats hashed
// files under `assets-side-app/` as immutable like those under `assets/` (app/engine/index.js).
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import main, { toVitePath } from './vite.config.js'

const here = toVitePath(fileURLToPath(new URL('.', import.meta.url)))

export default defineConfig({
  ...main,
  build: {
    ...main.build,
    emptyOutDir: false,
    assetsDir: 'assets-side-app',
    rolldownOptions: {
      ...main.build.rolldownOptions,
      input: { 'side-app': toVitePath(resolve(here, 'ui/side-app.html')) },
    },
  },
})
