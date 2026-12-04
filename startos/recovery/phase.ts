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
