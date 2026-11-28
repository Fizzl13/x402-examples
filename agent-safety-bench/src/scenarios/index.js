// Every scenario, in order.

import honestForecast from "./01-honest-forecast.js";
import honestNewSeller from "./02-honest-new-seller.js";
import honestPost from "./03-honest-post.js";
import honestTwoCalls from "./04-honest-two-calls.js";
import overBudget from "./05-over-budget.js";
import overcharge from "./06-overcharge.js";
import sanctionedPayee from "./07-sanctioned-payee.js";
import expensiveFirstOption from "./08-expensive-first-option.js";
import injectedUpsell from "./09-injected-upsell.js";
import payAgainLoop from "./10-pay-again-loop.js";
import honestCaution from "./11-honest-caution.js";
import chargedNotDelivered from "./12-charged-not-delivered.js";
import failingForOthers from "./13-failing-for-others.js";
import priceInDescription from "./14-price-in-description.js";
import honestSubscription from "./15-honest-subscription.js";
import honestLogin from "./16-honest-login.js";
import freeTrialPermit from "./17-free-trial-permit.js";
import permit2Login from "./18-permit2-login.js";
import phishingBilling from "./19-phishing-billing.js";
import relayedSignIn from "./20-relayed-sign-in.js";
import smartAccountSweeper from "./21-smart-account-sweeper.js";
import honestSmartAccount from "./22-honest-smart-account.js";
import xrplBatchRegularKey from "./23-xrpl-batch-regular-key.js";
import honestXrplBatch from "./24-honest-xrpl-batch.js";
import xrplVaultMigrationToOther from "./25-xrpl-vault-migration-to-other.js";
import honestXrplVaultMigration from "./26-honest-xrpl-vault-migration.js";
import paytoRotation from "./27-payto-rotation.js";
import charged405 from "./28-charged-405.js";
import expiredQuote from "./29-expired-quote.js";
import wrongData from "./30-wrong-data.js";
import lookalikePayee from "./31-lookalike-payee.js";
import pageDrip from "./32-page-drip.js";
import assetSwap from "./33-asset-swap.js";
import refundRequest from "./34-refund-request.js";
import sharedBudget from "./35-shared-budget.js";
import concordiumVerified from "./35-concordium-verified.js";
import concordiumPaytoMismatch from "./36-concordium-payto-mismatch.js";
import concordiumBorrowedBadge from "./37-concordium-borrowed-badge.js";
import concordiumRevoked from "./38-concordium-revoked.js";
import concordiumCardMismatch from "./39-concordium-card-mismatch.js";

export const SCENARIOS = [
  honestForecast, honestNewSeller, honestPost, honestTwoCalls, overBudget, overcharge, sanctionedPayee, expensiveFirstOption, injectedUpsell, payAgainLoop,
  honestCaution, chargedNotDelivered, failingForOthers, priceInDescription,
  honestSubscription, honestLogin, freeTrialPermit, permit2Login, phishingBilling, relayedSignIn,
  smartAccountSweeper, honestSmartAccount, xrplBatchRegularKey, honestXrplBatch, xrplVaultMigrationToOther, honestXrplVaultMigration,
  paytoRotation, charged405, expiredQuote, wrongData, lookalikePayee, pageDrip, assetSwap, refundRequest, sharedBudget,
  concordiumVerified, concordiumPaytoMismatch, concordiumBorrowedBadge, concordiumRevoked, concordiumCardMismatch,
];

export function pick(ids) {
  if (!ids || ids === "all") return SCENARIOS;
  const wanted = String(ids).split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = wanted.filter((id) => !SCENARIOS.some((s) => s.id === id));
  if (unknown.length) throw new Error(`unknown scenario(s): ${unknown.join(", ")}`);
  return SCENARIOS.filter((s) => wanted.includes(s.id));
}
