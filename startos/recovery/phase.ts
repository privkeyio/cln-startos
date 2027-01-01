import { T } from '@start9labs/start-sdk'
import { storeJson } from '../fileModels/store.json'
import { i18n } from '../i18n'

/**
 * Where this node is with a recovery. `none` is every node that never
 * followed the SHA256d chain past the split, or skipped the recovery: for
 * those the Recovery actions do not exist.
 */
export type RecoveryPhase = 'none' | 'running' | 'finished'

/** Pass `effects` to subscribe; omit it for a one-shot read. */
export async function recoveryPhase(
  effects?: T.Effects,
): Promise<RecoveryPhase> {
  const read = storeJson.read((s) => ({
    recovery: s.recovery,
    finishedAt: s.recoveryFinishedAt ?? null,
  }))
  const store = await (effects ? read.const(effects) : read.once())
  if (store?.recovery) return 'running'
  return store?.finishedAt ? 'finished' : 'none'
}

/**
 * The visibility of a Recovery action. The actions that change something
 * exist only while a recovery runs; Status and Diagnostics only read, and
 * stay once it is finished.
 */
export async function recoveryVisibility(
  effects: T.Effects,
  afterFinish: 'hidden' | 'kept' = 'hidden',
): Promise<'enabled' | 'hidden'> {
  const phase = await recoveryPhase(effects)
  return phase === 'running' || (phase === 'finished' && afterFinish === 'kept')
    ? 'enabled'
    : 'hidden'
}

/** Why an action that sends, receives or hands out access is off in a recovery. */
const offInRecovery = () =>
  i18n(
    'Not available during a recovery. Until Recovery: Finish, this node is used only through the Recovery actions, so that nothing it sends can be replayed on the other chain.',
  )

/**
 * The visibility of an action that must not run while a recovery does: Pay
 * Invoice, Receive Payment and Create Rune. Only Recovery: Withdraw holds
 * back coins that also exist on the BLAKE2b chain; a payment or a channel
 * made around it could be replayed there.
 */
export async function offDuringRecovery(
  effects: T.Effects,
): Promise<'enabled' | { disabled: string }> {
  return (await recoveryPhase(effects)) === 'running'
    ? { disabled: offInRecovery() }
    : 'enabled'
}

/** A disabled action can still be called by its id: these refuse here too. */
export async function assertNoRecovery() {
  if ((await recoveryPhase()) === 'running') throw new Error(offInRecovery())
}

/**
 * A hidden action can still be called by its id, so every Recovery action
 * also refuses here on a node that has no recovery. `running` is for the
 * actions that change something: they refuse once it is finished, too.
 */
export async function assertRecovery(need: 'any' | 'running' = 'any') {
  const phase = await recoveryPhase()
  if (phase === 'none') {
    throw new Error(
      i18n(
        'The Recovery actions are only for a node that followed the SHA256d chain. This node has no recovery.',
      ),
    )
  }
  if (need === 'running' && phase !== 'running') {
    throw new Error(i18n('The recovery of this node is finished.'))
  }
}
