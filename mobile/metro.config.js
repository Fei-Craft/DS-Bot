const { getDefaultConfig } = require('expo/metro-config')
const path = require('node:path')

const config = getDefaultConfig(__dirname)
// link/: the shared link layer; ds-bot/: the team's themes and characters are
// imported straight from src/client so the app keeps the desktop look, and the
// IM platform names from src/shared.
config.watchFolders = [path.resolve(__dirname, '../link'), path.resolve(__dirname, '../ds-bot/src/client'), path.resolve(__dirname, '../ds-bot/src/shared'), path.resolve(__dirname, '../ds-bot/src/deep-view')]
// Defer evaluation of lazily imported modules (such as non-default locale packs)
// until first access on native Hermes builds, while web exports split them into async chunks.
const prevGetTransformOptions = config.transformer?.getTransformOptions
config.transformer = {
  ...config.transformer,
  getTransformOptions: async (...args) => {
    const base = prevGetTransformOptions ? await prevGetTransformOptions(...args) : {}
    return {
      ...base,
      transform: {
        ...base?.transform,
        inlineRequires: true,
      },
    }
  },
}
module.exports = config
