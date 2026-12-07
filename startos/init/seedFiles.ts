import { clnConfig, removeDroppedPlugins } from '../fileModels/config'
import { configJson } from '../fileModels/config.json'
import { storeJson } from '../fileModels/store.json'
import { sdk } from '../sdk'
import { dropIfNotRegular, uiConfigFile } from '../utils'

export const seedFiles = sdk.setupOnInit(async (effects, kind) => {
  await storeJson.merge(effects, {})
  await dropIfNotRegular(uiConfigFile)
  await configJson.merge(effects, {})

  if (kind === 'install') {
    await clnConfig.merge(effects, { clnrest: true })
  }
  await removeDroppedPlugins(effects)
})
