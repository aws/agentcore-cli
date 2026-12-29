export const E2E_PREFIX = "e2e";

export const TAGS = {
  BOX: "box",
  BOX_EGRESS: "box-egress",
  CANARY: "canary",
  HARNESS: "harness",
  RUNTIME: "runtime",
  // The model choices of the interactive create wizard (TUI), made through the wizard's code.
  TUI: "tui",
  PAYMENT: "payment",
  // The Box test that deploys a runtime with `--containment private-vpc`; it also carries BOX.
  PRIVATE_VPC: "private-vpc",
} as const;
