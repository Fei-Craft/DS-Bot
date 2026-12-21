import { validateHeaderName } from 'node:http'

export const inherited = /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_ALL|LC_CTYPE)$/i
const reserved = /^(?:PLUGIN_ROOT$|PLUGIN_DATA$|DSH(?:_|$)|DS_BOT(?:_|$)|NODE_|LD_|DYLD_|ELECTRON_|PYTHON|NPM_|BASH_ENV$|ENV$|COMSPEC$|SHELL$|HOME$|USERPROFILE$|SSH_|KUBECONFIG$|DOCKER_|GPG_|(?:HTTP|HTTPS|ALL|NO)_PROXY$)/i
const controlled = /^(?:host|connection|keep-alive|content-length|transfer-encoding|upgrade|te|trailer|expect|origin|referer|accept|content-type|mcp-session-id|mcp-protocol-version|last-event-id|forwarded|via|proxy-.*|sec-.*|x-forwarded-.*)$/i

export function checkField(transport, field) {
  if (typeof field !== 'string' || Object.hasOwn(Object.prototype, field) || field === 'prototype') throw new Error('Invalid MCP field')
  if (transport === 'stdio') {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(field) || reserved.test(field) || inherited.test(field)) throw new Error('Unsafe MCP environment name')
  } else if (transport === 'streamable-http') {
    validateHeaderName(field)
    if (controlled.test(field)) throw new Error('Unsafe MCP header')
  } else throw new Error('Unsupported MCP transport')
}
