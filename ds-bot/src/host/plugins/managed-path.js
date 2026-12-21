import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'

export const isPluginFilename = name => !/[\\:\p{Cc}\ufffd]/u.test(name)

async function existingAncestor(path) {
  try {
    return await realpath(path)
  } catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error
    const info = await lstat(path).catch(failure => {
      if (failure.code !== 'ENOENT') throw failure
    })
    if (info) throw error
    return join(await existingAncestor(dirname(path)), basename(path))
  }
}

export async function canonicalParentPath(path) {
  return join(await existingAncestor(dirname(path)), basename(path))
}

export async function isManagedPath(path, directory) {
  const info = await lstat(path)
  return (directory ? info.isDirectory() : info.isFile()) && !relative(path, await realpath(path))
}
