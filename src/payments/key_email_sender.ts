import nodemailer, { type Transporter } from "nodemailer";
import { CORPORATE_DISCLOSURE } from "../compliance/attributions.js";
import type { ApiKeyTier } from "./api_key_store.js";

export interface WelcomeEmailParams {
  readonly toEmail: string;
  readonly apiKey: string;
  readonly tier: ApiKeyTier;
  readonly callsRemaining: number;
  readonly mcpUrl: string;
}

export interface WelcomeEmailSender {
  sendApiKeyEmail(params: WelcomeEmailParams): Promise<void>;
}

export interface SmtpWelcomeEmailSenderOptions {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly fromEmail: string;
  readonly transporter?: Transporter;
}

export class SmtpWelcomeEmailSender implements WelcomeEmailSender {
  private readonly fromEmail: string;
  private readonly transporter: Transporter;

  constructor(options: SmtpWelcomeEmailSenderOptions) {
    this.fromEmail = options.fromEmail;
    this.transporter =
      options.transporter ??
      nodemailer.createTransport({
        host: options.host,
        port: options.port,
        secure: options.port === 465,
        requireTLS: options.port !== 465,
        auth: {
          user: options.username,
          pass: options.password,
        },
        connectionTimeout: 5_000,
        greetingTimeout: 5_000,
        socketTimeout: 10_000,
      });
  }

  async sendApiKeyEmail(params: WelcomeEmailParams): Promise<void> {
    const tierLabel = params.tier === "pro_monthly" ? "Pro Monthly" : "Credit Pack";
    const formattedCalls = params.callsRemaining.toLocaleString("en-US");
    const mcpConfigJson = JSON.stringify(
      {
        mcpServers: {
          tariffbench: {
            url: params.mcpUrl,
            headers: {
              Authorization: `Bearer ${params.apiKey}`,
            },
          },
        },
      },
      null,
      2
    );

    const publicOrigin = new URL(params.mcpUrl).origin;

    const text = [
      `Thank you for purchasing Tariffbench MCP (${tierLabel}).`,
      "",
      `Your Bearer API Key: ${params.apiKey}`,
      `Included Call Balance: ${formattedCalls} calls (1 call per single tool, 10 calls per bulk/batch tool)`,
      "",
      "Store this key securely in your password manager or environment variables.",
      "",
      "Claude Desktop / Cursor MCP Configuration:",
      mcpConfigJson,
      "",
      `MCP Endpoint: ${params.mcpUrl}`,
      "",
      `Manage Subscription or Cancel in 1 Click: ${publicOrigin}/billing`,
      `Privacy Policy: ${publicOrigin}/privacy`,
      `Terms of Service: ${publicOrigin}/terms`,
      `Refund & Cancellation Policy: ${publicOrigin}/refunds`,
      "",
      CORPORATE_DISCLOSURE,
    ].join("\n");

    await this.transporter.sendMail({
      from: this.fromEmail,
      to: params.toEmail,
      subject: `Your Tariffbench MCP ${tierLabel} API Key`,
      text,
    });
  }
}
