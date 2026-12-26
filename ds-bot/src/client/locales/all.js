// Eagerly registers all bundled locales for single-file consumers (DSH plugin client.js)
// and synchronous test suites. Desktop app builds skip this file and load locales on demand.
import { registerLocalePack } from '../i18n.js'
import { HOST_ERRORS, LOCAL_AGENT_HOST_ERRORS, ZH } from '../../shared/locales/zh.js'
import { HOST_ERRORS_TW, LOCAL_AGENT_HOST_ERRORS_TW, ZH_TW, convertDict, toTraditional } from '../../shared/locales/zh-tw.js'
import { DSH_JA, HOST_ERRORS_JA, LOCAL_AGENT_HOST_ERRORS_JA, JA } from '../../shared/locales/ja.js'
import { DSH_KO, HOST_ERRORS_KO, LOCAL_AGENT_HOST_ERRORS_KO, KO } from '../../shared/locales/ko.js'
import { DSH_ES, HOST_ERRORS_ES, LOCAL_AGENT_HOST_ERRORS_ES, ES } from '../../shared/locales/es.js'
import { DSH_FR, HOST_ERRORS_FR, LOCAL_AGENT_HOST_ERRORS_FR, FR } from '../../shared/locales/fr.js'
import { DSH_DE, HOST_ERRORS_DE, LOCAL_AGENT_HOST_ERRORS_DE, DE } from '../../shared/locales/de.js'

registerLocalePack('zh', { dict: ZH, hostErrors: HOST_ERRORS, localAgentHostErrors: LOCAL_AGENT_HOST_ERRORS })
registerLocalePack('zh-TW', {
  dict: ZH_TW,
  hostErrors: HOST_ERRORS_TW,
  localAgentHostErrors: LOCAL_AGENT_HOST_ERRORS_TW,
  convertDict,
  toTraditional,
})
registerLocalePack('ja', { dict: JA, hostErrors: HOST_ERRORS_JA, localAgentHostErrors: LOCAL_AGENT_HOST_ERRORS_JA, dsh: DSH_JA })
registerLocalePack('ko', { dict: KO, hostErrors: HOST_ERRORS_KO, localAgentHostErrors: LOCAL_AGENT_HOST_ERRORS_KO, dsh: DSH_KO })
registerLocalePack('es', { dict: ES, hostErrors: HOST_ERRORS_ES, localAgentHostErrors: LOCAL_AGENT_HOST_ERRORS_ES, dsh: DSH_ES })
registerLocalePack('fr', { dict: FR, hostErrors: HOST_ERRORS_FR, localAgentHostErrors: LOCAL_AGENT_HOST_ERRORS_FR, dsh: DSH_FR })
registerLocalePack('de', { dict: DE, hostErrors: HOST_ERRORS_DE, localAgentHostErrors: LOCAL_AGENT_HOST_ERRORS_DE, dsh: DSH_DE })
