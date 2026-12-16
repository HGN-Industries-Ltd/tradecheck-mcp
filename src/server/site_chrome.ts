import { CORPORATE_DISCLOSURE } from "../compliance/attributions.js";

export const COMPANY_INFO = {
  legalName: "HGN Industries Ltd",
  registrationPlace: "Scotland",
  companyNumber: "SC910709",
  registeredOffice: "Office 857, 18 Young Street, Unit LGE, Edinburgh, EH2 4JB, United Kingdom",
  contactEmail: "ops@hgn.industries",
  githubUrl: "https://github.com/HGN-Industries-Ltd/tradecheck-mcp",
  securityPolicyUrl: "https://github.com/HGN-Industries-Ltd/tradecheck-mcp/blob/main/SECURITY.md",
  glamaUrl: "https://glama.ai/mcp/connectors/io.github.HGN-ind/tradecheck-mcp",
} as const;

export type ActiveNavPath =
  | "/"
  | "/try"
  | "/uk-cbam-2027"
  | "/status"
  | "/support"
  | "/billing"
  | "/checkout"
  | "/privacy"
  | "/terms"
  | "/refunds";

const PRIMARY_NAV_ITEMS: ReadonlyArray<{
  readonly href: ActiveNavPath | string;
  readonly label: string;
  readonly external?: boolean;
}> = [
  { href: "/", label: "Overview" },
  { href: "/try", label: "Sandbox" },
  { href: "/uk-cbam-2027", label: "UK CBAM 2027" },
  { href: "/status", label: "Status" },
  { href: "/support", label: "Support" },
  { href: COMPANY_INFO.githubUrl, label: "GitHub", external: true },
];

export function renderTopNav(activePath: ActiveNavPath): string {
  const links = PRIMARY_NAV_ITEMS.map((item) => {
    const isCurrent = item.href === activePath;
    const currentAttr = isCurrent ? ' aria-current="page"' : "";
    const externalAttr = item.external ? ' rel="noopener noreferrer"' : "";
    return `<a class="nav-link" href="${item.href}"${currentAttr}${externalAttr}>${item.label}</a>`;
  }).join("");

  return `<nav class="top-nav" aria-label="Primary">
      <a class="nav-brand" href="/"><img src="/icon.svg" alt="" width="20" height="20"><span>Tariffbench MCP</span></a>
      <div class="nav-links">${links}</div>
    </nav>`;
}

export function renderSiteFooter(metaPrefixHtml?: string): string {
  const left = metaPrefixHtml ? `${metaPrefixHtml} &middot; ${CORPORATE_DISCLOSURE}` : CORPORATE_DISCLOSURE;

  return `<footer>
      <span>${left}</span>
      <span><a href="/">Overview</a> &middot; <a href="/try">Live Sandbox</a> &middot; <a href="/uk-cbam-2027">UK CBAM 2027</a> &middot; <a href="/status">Status</a> &middot; <a href="/llms.txt">/llms.txt</a> &middot; <a href="/billing">Manage Billing</a> &middot; <a href="/privacy">Privacy Policy</a> &middot; <a href="/terms">Terms</a> &middot; <a href="/refunds">Refunds</a> &middot; <a href="/support">Support</a> &middot; <a href="${COMPANY_INFO.glamaUrl}" rel="noopener noreferrer">Glama Connector</a> &middot; <a href="${COMPANY_INFO.securityPolicyUrl}" rel="noopener noreferrer">Security Policy</a></span>
    </footer>`;
}
