/**
 * Real network adapter STUB — fails closed.
 *
 * Every method throws a typed NOT_CONNECTED error. Until the organizer
 * NOID allocation and SDK access exist there is no endpoint to talk to, so
 * this adapter must never pretend to work, never fabricate a receipt and
 * never fall back to the simulator silently.
 *
 * Deliberately contains: no endpoint URLs, no API keys, no signing code,
 * no network calls of any kind.
 */
import { ChainError } from "./errors.ts";
import type {
  Address,
  CallPreview,
  CallReceipt,
  ChainAdapter,
  FundReceipt,
  FundReceiptInput,
  MicroNoid,
  ObjectInstance,
  Receipt,
  RefundablePaymentTerms,
} from "./adapter.ts";

const NOT_CONNECTED =
  "real chain adapter is not connected: no endpoint, SDK or NOID allocation is " +
  "available yet; the simulator (packages/chain ChainSimulator) is the only " +
  "working implementation. This stub fails closed on purpose.";

/**
 * Shape-compatible stub for the future real adapter. Replace the bodies with
 * real chain calls when integration becomes possible; until then every use
 * is a loud, typed failure.
 */
export class RealChainAdapter implements ChainAdapter {
  createObject(_terms: RefundablePaymentTerms): string {
    throw new ChainError("NOT_CONNECTED", `createObject: ${NOT_CONNECTED}`);
  }

  getObjectInstances(_objectId: string): ObjectInstance[] {
    throw new ChainError("NOT_CONNECTED", `getObjectInstances: ${NOT_CONNECTED}`);
  }

  previewObjectCall(_instanceId: string, _actor: Address, _height: number): CallPreview {
    throw new ChainError("NOT_CONNECTED", `previewObjectCall: ${NOT_CONNECTED}`);
  }

  walletFundObject(_objectId: string, _amount: MicroNoid): FundReceipt {
    throw new ChainError("NOT_CONNECTED", `walletFundObject: ${NOT_CONNECTED}`);
  }

  walletFundObjects(_entries: readonly FundReceiptInput[]): FundReceipt {
    throw new ChainError("NOT_CONNECTED", `walletFundObjects: ${NOT_CONNECTED}`);
  }

  walletCallObject(_instanceId: string, _actor: Address): CallReceipt {
    throw new ChainError("NOT_CONNECTED", `walletCallObject: ${NOT_CONNECTED}`);
  }

  exportReceipt(_receipt: Receipt): string {
    throw new ChainError("NOT_CONNECTED", `exportReceipt: ${NOT_CONNECTED}`);
  }

  verifyReceipt(_exported: string): Receipt {
    throw new ChainError("NOT_CONNECTED", `verifyReceipt: ${NOT_CONNECTED}`);
  }
}
