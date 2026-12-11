// Labeled classification cases for the Vensa Intelligence Engine. Severity lists every
// acceptable answer; a case passes a field when the prediction is in the accepted set.
import type { ReportAnalysis } from "../_shared/feedback-intelligence.ts";

export interface ClassificationCase {
  id: string;
  submission: { type: string; description: string; page_url?: string; expected_behavior?: string; reproduction_steps?: string };
  expect: {
    category: ReportAnalysis["category"][];
    severity: ReportAnalysis["severity"][];
    coreWorkflowBlocked: boolean;
  };
}

export const CLASSIFICATION_CASES: ClassificationCase[] = [
  {
    id: "login-blocked",
    submission: { type: "bug", description: "I can't log in at all. The sign in button spins forever and nobody on our team can access the app.", page_url: "https://app.example.com/login" },
    expect: { category: ["authentication"], severity: ["critical", "high"], coreWorkflowBlocked: true },
  },
  {
    id: "checkout-crash",
    submission: { type: "bug", description: "Checkout crashes with an error every time I click Pay. We cannot take any payments.", page_url: "https://app.example.com/checkout" },
    expect: { category: ["functionality"], severity: ["critical", "high"], coreWorkflowBlocked: true },
  },
  {
    id: "slow-dashboard",
    submission: { type: "bug", description: "The dashboard is really slow, it takes about 20 seconds to load and the page freezes while loading charts." },
    expect: { category: ["performance"], severity: ["medium", "high"], coreWorkflowBlocked: false },
  },
  {
    id: "typo",
    submission: { type: "general", description: "There is a typo on the pricing page: 'anual' should be 'annual'." },
    expect: { category: ["content"], severity: ["low"], coreWorkflowBlocked: false },
  },
  {
    id: "button-alignment",
    submission: { type: "bug", description: "The save button overlaps the cancel button on mobile, the layout looks broken but I can still tap it." },
    expect: { category: ["ui_ux"], severity: ["low", "medium"], coreWorkflowBlocked: false },
  },
  {
    id: "export-missing-rows",
    submission: { type: "bug", description: "The CSV export is missing rows. Data from last week does not appear in the exported file." },
    expect: { category: ["data", "functionality"], severity: ["medium", "high"], coreWorkflowBlocked: false },
  },
  {
    id: "dark-mode-request",
    submission: { type: "feature", description: "Please add a dark mode option, it would be great for working at night." },
    expect: { category: ["ui_ux", "other"], severity: ["low"], coreWorkflowBlocked: false },
  },
  {
    id: "password-reset-email",
    submission: { type: "bug", description: "Password reset email never arrives so I'm locked out of my account." },
    expect: { category: ["authentication"], severity: ["high", "critical"], coreWorkflowBlocked: true },
  },
];
