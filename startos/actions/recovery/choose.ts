import { storeJson } from '../../fileModels/store.json'
import { i18n } from '../../i18n'
import { enterRecovery } from '../../recovery/detect'
import { audit } from '../../recovery/snapshot'
import { sdk } from '../../sdk'

/**
 * The one-time choice of a node that arrived from the stock package with a
 * database that stops at or before the split. Both actions exist only while the
 * question is open; main keeps lightningd stopped until one of them has run.
 */
const asked = async (effects: Parameters<typeof storeJson.merge>[0]) =>
  (await storeJson.read((s) => s.recoveryCheck).const(effects)) === 'ask'

const refuseUnlessAsked = async () => {
  if ((await storeJson.read((s) => s.recoveryCheck).once()) !== 'ask') {
    throw new Error(i18n('There is no recovery choice to make on this node.'))
  }
}

export const recoveryStart = sdk.Action.withoutInput(
  'recovery-start',

  async ({ effects }) => ({
    name: i18n('Recovery: Start'),
    description: i18n(
      'Claim the coins and channel balances this node has on the SHA256d chain before it moves to BLAKE2b. Core Lightning then runs on SHA256d until Recovery: Finish, and needs the Bitcoin Knots (pre-RDTS) service as well.',
    ),
    warning: i18n(
      'Until the recovery is finished this node follows the SHA256d chain and is not on the BLAKE2b network. Stop the services that depend on Core Lightning for that time: they would be paying and invoicing on the wrong chain.',
    ),
    allowedStatuses: 'any',
    group: i18n('Recovery'),
    visibility: (await asked(effects)) ? 'enabled' : 'hidden',
  }),

  async ({ effects }) => {
    await refuseUnlessAsked()
    await enterRecovery(effects)
    await audit('recovery-start', { chosen: true })
    return {
      version: '1',
      title: i18n('Success'),
      message: i18n(
        'Recovery started. Install and sync Bitcoin Knots (pre-RDTS), start Core Lightning, then run Recovery: Status.',
      ),
      result: null,
    }
  },
)

export const recoverySkip = sdk.Action.withoutInput(
  'recovery-skip',

  async ({ effects }) => ({
    name: i18n('Recovery: Skip'),
    description: i18n(
      'Go straight to BLAKE2b and leave whatever this node has on the SHA256d chain where it is.',
    ),
    warning: i18n(
      'This cannot be undone. At its next start Core Lightning upgrades the database, and the Recovery actions can never run on this node again. Its coins and channels on the SHA256d chain can then only be reached with other tools.',
    ),
    allowedStatuses: 'any',
    group: i18n('Recovery'),
    visibility: (await asked(effects)) ? 'enabled' : 'hidden',
  }),

  async ({ effects }) => {
    await refuseUnlessAsked()
    await storeJson.merge(effects, { recoveryCheck: undefined })
    await audit('recovery-skip', { chosen: true })
    return {
      version: '1',
      title: i18n('Success'),
      message: i18n(
        'Recovery skipped. Core Lightning starts on BLAKE2b at its next start.',
      ),
      result: null,
    }
  },
)
