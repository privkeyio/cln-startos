import { sdk } from '../sdk'
import { experimental } from './config/experimental'
import { config } from './config/config'
import { plugins } from './config/plugins'
import { createRune } from './generateRune'
import { revokeRunes } from './revokeRunes'
import { clnrestConnection } from './clnrestConnection'
import { deleteGossipStore } from './deleteGossipStore'
import { resetPassword } from './resetPassword'
import { rescanBlockchain } from './rescanBlockchain'
import { nodeInfo } from './nodeInfo'
import { displaySeed } from './displaySeed'
import { clearnetVpn } from './clearnetVpn'
import { decodeInvoiceAction } from './decodeInvoice'
import { payInvoice } from './payInvoice'
import { receivePayment } from './receivePayment'
import { recoverySkip, recoveryStart } from './recovery/choose'
import { recoveryStatus } from './recovery/status'
import { recoveryDiagnostics } from './recovery/diagnostics'
import { recoverySnapshot } from './recovery/snapshot'
import { recoveryOffline } from './recovery/offline'
import { recoveryCloseAll } from './recovery/closeAll'
import { recoveryReplay } from './recovery/replay'
import { recoveryRepair } from './recovery/repair'
import { recoveryWithdraw } from './recovery/withdraw'
import { recoverySplit } from './recovery/split'
import { recoveryFinish } from './recovery/finish'

export const actions = sdk.Actions.of()
  .addAction(config)
  .addAction(displaySeed)
  .addAction(experimental)
  .addAction(plugins)
  .addAction(clnrestConnection)
  .addAction(createRune)
  .addAction(revokeRunes)
  .addAction(deleteGossipStore)
  .addAction(resetPassword)
  .addAction(rescanBlockchain)
  .addAction(nodeInfo)
  .addAction(clearnetVpn)
  .addAction(decodeInvoiceAction)
  .addAction(payInvoice)
  .addAction(receivePayment)
  .addAction(recoveryStart)
  .addAction(recoverySkip)
  .addAction(recoveryStatus)
  .addAction(recoveryDiagnostics)
  .addAction(recoverySnapshot)
  .addAction(recoveryOffline)
  .addAction(recoveryCloseAll)
  .addAction(recoveryReplay)
  .addAction(recoveryRepair)
  .addAction(recoveryWithdraw)
  .addAction(recoverySplit)
  .addAction(recoveryFinish)

// @TODO generate-lnlink
