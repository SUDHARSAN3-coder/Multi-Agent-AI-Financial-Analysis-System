// config.js — MarketPulse feature flags and configuration
// Import this file from any module that needs feature flags.
// It has no imports — avoids circular dependencies.

export const FEATURES = {
  research_workspace: true,   // Week 1 — live
  financial_analysis: false,  // Milestone 3
  financial_health:   false,  // Milestone 3
  risk_intelligence:  false,  // Milestone 4
  ai_agents:          false,  // Milestone 2
  annual_comparison:  true,   // Source-validated year-over-year comparison
  peer_comparison:    false,  // Legacy compatibility
  reports:            false,  // Milestone 5
};
