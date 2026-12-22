MarketPulse Stage 1.4.1 - Research Agent citation and completion validation

Files:
  backend/agents/research_agent.py
  backend/tests/test_research_agent.py

Apply only in the isolated project D:\111\MarketPulse_Master.
Do not copy to the active project until the isolated test suite passes and deployment is explicitly approved.

Changes:
- Requires source passage citations in the research prompt.
- Returns only citations whose IDs exist in included evidence.
- Marks answers incomplete when retrieved passages are uncited.
- Marks finish_reason='length' responses incomplete.
- Preserves evidence fitting and safe token budget logic.
- Adds regression tests for valid/invalid/missing citations and truncation.

Note: citation ID validation verifies that an ID exists in the supplied evidence; it does not prove semantic entailment.
