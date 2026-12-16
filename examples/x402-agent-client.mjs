/**
 * Demonstrates Tariffbench MCP's HTTP 402 payment discovery (x402 Base USDC + Stripe MPP + Bearer keys)
 * and executing a live deterministic compliance tool via Bearer trial/paid key or x402 client.
 *
 * Run:
 *   node examples/x402-agent-client.mjs
 *
 * For autonomous Base USDC settlement with an EVM wallet:
 *   npm install @x402/fetch @x402/evm viem
 *   Wrap fetch with wrapFetchWithPayment(...) and omit the Authorization header so
 *   Tariffbench MCP's HTTP 402 PAYMENT-REQUIRED header triggers automatic USDC settlement.
 */

const MCP_URL = "https://mcp.hgn.industries/mcp";

const cbamPayload = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: {
    name: "cbam_scope_check",
    arguments: { cnCode: "25231000", regime: "BOTH" },
  },
};

async function main() {
  // 1. Unauthenticated call returns standard HTTP 402 challenges for autonomous x402 / MPP wallets
  const challengeRes = await fetch(MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cbamPayload),
  });

  console.log("Unauthenticated HTTP status:", challengeRes.status);
  console.log("Has x402 PAYMENT-REQUIRED header:", Boolean(challengeRes.headers.get("payment-required")));
  console.log("Has Stripe MPP WWW-Authenticate header:", Boolean(challengeRes.headers.get("www-authenticate")));
  const challengeBody = await challengeRes.json();
  console.log("Advertised payment rails:", challengeBody.challenges.map((c) => c.rail));
  if (challengeBody.trialHint) {
    console.log("Trial hint:", challengeBody.trialHint);
  }

  // 2. Run live using the free trial token (5/day) or a paid TARIFFBENCH_API_KEY
  const token = process.env.TARIFFBENCH_API_KEY || "tariffbench_trial";
  const paidRes = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(cbamPayload),
  });

  console.log("\nAuthorized HTTP status:", paidRes.status);
  console.log("Settlement ID:", paidRes.headers.get("x-mcp-settlement-id"));
  console.log(
    "Remaining quota:",
    paidRes.headers.get("x-tariffbench-calls-remaining") ??
      paidRes.headers.get("x-tariffbench-trial-remaining")
  );
  const rpcResult = await paidRes.json();
  console.log("Deterministic output:", rpcResult.result?.content?.[0]?.text ?? rpcResult);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
