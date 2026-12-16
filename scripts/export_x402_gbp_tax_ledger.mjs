import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  formatX402TaxLedgerCsv,
  generateX402GbpTaxLedger,
  parseFxRatesCsv,
} from "../dist/payments/x402_tax_ledger.js";

function parseArgs(argv) {
  let ledgerPath = "";
  let fxPath = "";
  let outCsvPath = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--ledger" && argv[i + 1]) {
      ledgerPath = argv[++i];
    } else if (arg === "--fx" && argv[i + 1]) {
      fxPath = argv[++i];
    } else if (arg === "--out-csv" && argv[i + 1]) {
      outCsvPath = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: node scripts/export_x402_gbp_tax_ledger.mjs --ledger <jsonl> --fx <fx-csv> [--out-csv <out.csv>]\n"
      );
      process.exit(0);
    }
  }
  if (!ledgerPath || !fxPath) {
    throw new Error("Both --ledger and --fx paths are required.");
  }
  return {
    ledgerPath: resolve(ledgerPath),
    fxPath: resolve(fxPath),
    outCsvPath: outCsvPath ? resolve(outCsvPath) : "",
  };
}

function main() {
  const { ledgerPath, fxPath, outCsvPath } = parseArgs(process.argv.slice(2));
  const fxRatesByDate = parseFxRatesCsv(readFileSync(fxPath, "utf8"));
  const ledgerJsonl = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
  const report = generateX402GbpTaxLedger({ ledgerJsonl, fxRatesByDate });
  if (outCsvPath) {
    writeFileSync(outCsvPath, formatX402TaxLedgerCsv(report), "utf8");
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
