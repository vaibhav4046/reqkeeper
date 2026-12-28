/**
 * A local stand-in for Request's gateway, with one invoice that test keys sign.
 *
 * The invoice is built the way Request builds one: the request id is the hash of the signed create
 * action, so `src/request.ts` accepts it only if every check it makes on a real invoice passes.
 * Test use only. It says nothing about Request's service.
 */

import { createServer } from "node:http";

import { keccak256Hex } from "../src/keccak.ts";
import { FAU } from "../src/plan.ts";
import { derivePaymentReference } from "../src/request.ts";
import { PAYEE_KEY, PAYER_KEY, addressOf, normalizedText, signAction } from "../test/signing.ts";

const AMOUNT = "1000000000000000000";
const NO_FEE = "0x0000000000000000000000000000000000000000";
// Below the fixture chain's head, so the anchor is a block that exists.
const ANCHOR_BLOCK = 11_690_000;
const CREATED_AT = 1_700_000_000;

/** A different salt is a different invoice, with its own request id and payment reference. */
export async function startOfflineGateway(paymentAddress: string, SALT = "0ff1ce0ff1ce0001") {
  const create = signAction(
    {
      name: "create",
      parameters: {
        currency: { type: "ERC20", value: FAU, network: "sepolia" },
        expectedAmount: AMOUNT,
        payee: { type: "ethereumAddress", value: addressOf(PAYEE_KEY) },
        payer: { type: "ethereumAddress", value: addressOf(PAYER_KEY) },
        extensionsData: [
          {
            id: "pn-erc20-fee-proxy-contract",
            action: "create",
            version: "0.2.0",
            parameters: { paymentAddress, salt: SALT, feeAmount: "0", feeAddress: NO_FEE, paymentNetworkName: "sepolia" },
          },
        ],
      },
    },
    PAYEE_KEY,
  );
  const requestId = `01${keccak256Hex(normalizedText(create)).replace(/^0x/, "")}`;
  const channel = {
    meta: {
      storageMeta: [{ ethereum: { blockNumber: ANCHOR_BLOCK, transactionHash: `0x${"a1".repeat(32)}`, blockTimestamp: CREATED_AT } }],
      transactionsStorageLocation: ["QmOfflineFixtureInvoice"],
    },
    result: { transactions: [{ transaction: { data: JSON.stringify(create) }, state: "confirmed", timestamp: CREATED_AT }] },
  };

  const server = createServer((req, res) => {
    const asked = new URL(req.url ?? "/", "http://gateway").searchParams.get("channelId");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(asked === requestId ? channel : { meta: {}, result: { transactions: [] } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    invoice: {
      requestId,
      paymentReference: derivePaymentReference(requestId, SALT, paymentAddress),
      payee: paymentAddress,
      amountBaseUnits: AMOUNT,
      feeAmount: "0",
      feeAddress: NO_FEE,
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
