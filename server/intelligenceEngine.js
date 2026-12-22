// Multi-Agent Financial Intelligence Engine:
// - Comprehensive ratio & growth calculations (formulas, inputs, period, scope, interpretation)
// - 10-category risk intelligence using the Universal 8-Part Explanation Framework
// - Cross-agent Evidence Verification & Disagreement Detection
// - Executive Explanation Synthesis (zero invented numbers or citations)
// - Clear epistemic separation: verified_facts, calculated_results, analyst_interpretation, hypotheses, recommendations

function round2(n) {
  return Math.round(n * 100) / 100;
}

const SCALE_FACTORS = {
  crore: 1e7,
  lakh: 1e5,
  billion: 1e9,
  million: 1e6,
  thousand: 1e3,
  rupees: 1,
  unit: 1,
};

export function comparableNumeric(m) {
  if (!m) return null;
  if (m.unit_normalized && Number.isFinite(Number(m.normalized_value))) {
    return Number(m.normalized_value);
  }
  const v = Number(m.value);
  if (!Number.isFinite(v)) return null;
  const u = String(m.unit || '').trim().toLowerCase();
  if (u && SCALE_FACTORS[u]) return v * SCALE_FACTORS[u];
  return v;
}

export function unitsAreCompatible(a, b) {
  if (!a || !b) return false;
  if (a.currency && b.currency && a.currency !== b.currency) return false;
  const ua = String(a.unit || '').trim().toLowerCase();
  const ub = String(b.unit || '').trim().toLowerCase();
  if (!ua && !ub) return true;
  if (ua === ub) return true;
  return Boolean(SCALE_FACTORS[ua] && SCALE_FACTORS[ub]);
}

function periodSortKey(value) {
  const text = String(value || '').trim();
  const full = text.match(/(?:FY\s*)?(20\d{2})\s*[-–]\s*(20)?(\d{2})/i);
  if (full) {
    const start = Number(full[1]);
    const end = full[2] ? Number(`${full[2]}${full[3]}`) : Math.floor(start / 100) * 100 + Number(full[3]);
    return end * 10;
  }
  const fyShort = text.match(/FY\s*'?\s*(\d{2})(?!\d)/i);
  if (fyShort) {
    const n = Number(fyShort[1]);
    return (n < 50 ? 2000 + n : 1900 + n) * 10;
  }
  const year = text.match(/(20\d{2})/);
  if (year) {
    const q = text.match(/\bQ([1-4])\b/i);
    return Number(year[1]) * 10 + (q ? Number(q[1]) : 0);
  }
  return 0;
}

function metricRefLabel(m) {
  if (!m) return 'missing';
  const loc = m.page !== null && m.page !== undefined ? `p.${m.page}` : m.sheet ? `sheet "${m.sheet}"` : 'source';
  const val = m.original_value !== undefined ? m.original_value : m.value;
  return `${m.name}: ${val}${m.currency ? ` ${m.currency}` : ''}${m.unit ? ` ${m.unit}` : ''} (${m.period}, ${m.reporting_scope || 'unknown'}) [${loc}]`;
}

function citeObj(m) {
  if (!m) return null;
  return {
    name: m.name,
    value: m.value,
    original_value: m.original_value ?? String(m.value),
    currency: m.currency || '',
    unit: m.unit || '',
    period: m.period || '',
    reporting_scope: m.reporting_scope || 'unknown',
    source: m.source || '',
    page: m.page ?? null,
    sheet: m.sheet ?? null,
    section_heading: m.section_heading || null,
    source_text: m.source_text || m.evidence || '',
    confidence: m.extraction_confidence ?? 0.85,
    validation_status: m.validation_status || 'validated',
  };
}

function makeExplanation({
  id,
  title,
  category,
  severity = 'informational',
  what,
  evidenceMetrics = [],
  evidenceSummary = '',
  why,
  whyItMatters,
  recommendedAction,
  monitoring,
  limitations,
  confidence = 0.85,
  validationStatus = 'validated',
  formula = null,
  calculatedValue = null,
  period = null,
  scope = 'unknown',
  hypotheses = [],
}) {
  const verifiedFacts = evidenceMetrics.filter(Boolean).map(citeObj);
  const pctConfidence = Math.round(Math.max(0.1, Math.min(0.99, confidence)) * 100);
  return {
    id,
    title,
    category,
    severity: String(severity).toLowerCase(),
    period,
    reporting_scope: scope,
    formula,
    calculated_value: calculatedValue,
    confidence: pctConfidence,
    validation_status: validationStatus,
    // Universal 8-Part Explanation Framework
    framework: {
      what,
      evidence: evidenceSummary || verifiedFacts.map(metricRefLabel).join(' ; ') || 'No direct metric citation available.',
      why,
      why_it_matters: whyItMatters,
      severity: String(severity).toUpperCase(),
      recommended_action: recommendedAction,
      monitoring,
      limitations_and_confidence: `${limitations} (Confidence: ${pctConfidence}%, status: ${validationStatus}).`,
    },
    // Epistemic separation
    epistemic: {
      verified_facts: verifiedFacts,
      calculated_results: formula ? [{ formula, value: calculatedValue, period, reporting_scope: scope }] : [],
      analyst_interpretation: `${what} ${whyItMatters}`,
      hypotheses,
      recommendations: [recommendedAction],
    },
    supporting_metrics: verifiedFacts,
    sources: verifiedFacts.map((f) => ({
      source: f.source,
      page: f.page,
      sheet: f.sheet,
      evidence: f.source_text,
    })),
  };
}

// ============================================================
// Financial Analysis Agent
// ============================================================
export function runFinancialAnalysisAgent(validatedExtraction) {
  const metrics = validatedExtraction?.metrics || [];
  const byScope = new Map();
  for (const m of metrics) {
    const scope = m.reporting_scope || 'unknown';
    if (!byScope.has(scope)) byScope.set(scope, new Map());
    const periodMap = byScope.get(scope);
    const period = m.period || 'Unspecified period';
    if (!periodMap.has(period)) periodMap.set(period, {});
    const bucket = periodMap.get(period);
    if (!bucket[m.name]) bucket[m.name] = m;
  }

  const ratios = [];
  const growthMetrics = [];
  const missingIndicators = [];
  const explainedFindings = [];

  for (const [scope, periodMap] of byScope.entries()) {
    const periods = [...periodMap.keys()].sort((a, b) => periodSortKey(a) - periodSortKey(b));

    for (const period of periods) {
      const b = periodMap.get(period);
      const rev = b.operating_revenue || b.revenue;
      const pat = b.profit_after_tax || b.net_profit;
      const ebit = b.ebit;
      const ebitda = b.ebitda;
      const gross = b.gross_profit;
      const ca = b.current_assets;
      const cl = b.current_liabilities;
      const ta = b.total_assets;
      const eq = b.shareholders_equity;
      const debt = b.total_debt;
      const interest = b.interest_expenses;
      const ocf = b.operating_cash_flow;
      const fcf = b.free_cash_flow;
      const opex = b.operating_expenses;

      const avgConf = (arr) => {
        const vals = arr.filter(Boolean).map((x) => Number(x.extraction_confidence) || 0.8);
        return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : 0.75;
      };

      const pushRatio = ({ name, value, unit, formula, inputs, interpretation, industryNote, severity = 'informational', action, monitoring }) => {
        const conf = avgConf(inputs);
        ratios.push({
          name,
          label: name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
          value,
          unit,
          period,
          reporting_scope: scope,
          formula,
          inputs: inputs.filter(Boolean).map(citeObj),
          interpretation,
          industry_note: industryNote,
          confidence: Math.round(conf * 100),
          validation_status: 'calculated_from_validated',
        });
        explainedFindings.push(
          makeExplanation({
            id: `ratio_${name}_${period}_${scope}`.replace(/[^a-z0-9_]/gi, '_'),
            title: `${name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())} (${period})`,
            category: 'financial_ratio',
            severity,
            what: `${name.replace(/_/g, ' ')} is ${value}${unit === '%' ? '%' : ` ${unit}`} for ${period} (${scope}).`,
            evidenceMetrics: inputs,
            why: `Computed deterministically as ${formula}.`,
            whyItMatters: interpretation,
            recommendedAction: action,
            monitoring,
            limitations: `${industryNote} Confirm accounting policy consistency across periods.`,
            confidence: conf,
            validationStatus: 'calculated_from_validated',
            formula,
            calculatedValue: `${value}${unit === '%' ? '%' : ` ${unit}`}`,
            period,
            scope,
            hypotheses: ['Compare against industry peers and multi-year trend before assigning a rating.'],
          })
        );
      };

      const pushIncompatible = (indicator, a, b) => {
        const reason = a.currency && b.currency && a.currency !== b.currency
          ? `Incompatible currencies (${a.currency} vs ${b.currency}); ratio skipped to prevent invalid math.`
          : `Incompatible or non-scalable units (${a.unit || 'missing'} vs ${b.unit || 'missing'}); ratio skipped.`;
        missingIndicators.push({ indicator, period, reporting_scope: scope, reason });
      };

      const ratioValue = (indicator, num, den, multiplier = 1, absDen = false) => {
        if (!num || !den) return null;
        if (!unitsAreCompatible(num, den)) {
          pushIncompatible(indicator, num, den);
          return null;
        }
        const nv = comparableNumeric(num);
        const dv = comparableNumeric(den);
        if (!Number.isFinite(nv) || !Number.isFinite(dv) || dv === 0) return null;
        return round2((nv / (absDen ? Math.abs(dv) : dv)) * multiplier);
      };

      // Margins
      if (gross && rev) {
        const val = ratioValue('gross_margin', gross, rev, 100);
        if (val !== null) pushRatio({
          name: 'gross_margin', value: val, unit: '%', formula: 'gross_profit / revenue * 100', inputs: [gross, rev],
          interpretation: `Retains ${val}% of revenue after direct costs.`,
          industryNote: 'Gross margins vary widely between asset-heavy manufacturing, retail, and software.',
          action: 'Track input-cost trends and pricing power against peers.',
          monitoring: 'Monitor quarterly gross margin bps change.',
        });
      }
      if (ebit && rev) {
        const val = ratioValue('operating_margin', ebit, rev, 100);
        if (val !== null) pushRatio({
          name: 'operating_margin', value: val, unit: '%', formula: 'ebit / revenue * 100', inputs: [ebit, rev],
          interpretation: val >= 0 ? `Core operations earn ${val}% before interest and taxes.` : `Operating loss of ${Math.abs(val)}% of revenue.`,
          industryNote: 'Interpret relative to sector operating leverage and depreciation policies.',
          severity: val < 0 ? 'high' : 'informational',
          action: val < 0 ? 'Review cost structure and revenue mix immediately.' : 'Benchmark operating margin versus direct peers.',
          monitoring: 'Track operating margin and operating expense % of revenue quarterly.',
        });
      }
      if (ebitda && rev) {
        const val = ratioValue('ebitda_margin', ebitda, rev, 100);
        if (val !== null) pushRatio({
          name: 'ebitda_margin', value: val, unit: '%', formula: 'ebitda / revenue * 100', inputs: [ebitda, rev],
          interpretation: `Operating cash earnings proxy stands at ${val}% of revenue.`,
          industryNote: 'Capital-intensive industries require comparing EBITDA alongside CapEx.',
          severity: val < 0 ? 'high' : 'informational',
          action: 'Pair EBITDA margin with free cash flow conversion.',
          monitoring: 'Track EBITDA margin and D&A % of revenue annually.',
        });
      }
      if (pat && rev) {
        const val = ratioValue('net_profit_margin', pat, rev, 100);
        if (val !== null) pushRatio({
          name: 'net_profit_margin', value: val, unit: '%', formula: 'profit_after_tax / revenue * 100', inputs: [pat, rev],
          interpretation: val >= 0 ? `Bottom-line profit converts ${val}% of revenue.` : `Net loss margin of ${Math.abs(val)}%.`,
          industryNote: 'Check exceptional items and effective tax rates before extrapolating.',
          severity: val < 0 ? 'medium' : 'informational',
          action: val < 0 ? 'Isolate one-time charges versus recurring operating losses.' : 'Verify cash-flow backing of reported net profit.',
          monitoring: 'Track net margin and effective tax rate every reporting period.',
        });
      }

      // Return ratios
      if (pat && eq) {
        const val = ratioValue('return_on_equity', pat, eq, 100);
        if (val !== null) pushRatio({
          name: 'return_on_equity', value: val, unit: '%', formula: 'profit_after_tax / shareholders_equity * 100', inputs: [pat, eq],
          interpretation: `Generates ${val}% return on ending shareholders' equity.`,
          industryNote: 'High leverage can inflate ROE; always review alongside Debt-to-Equity. Ending equity used when opening balance is absent.',
          severity: val < 0 ? 'medium' : 'informational',
          action: 'Decompose ROE into margin, asset turnover, and leverage (DuPont).',
          monitoring: 'Track ROE vs estimated cost of equity over 3–5 years.',
        });
      }
      if (pat && ta) {
        const val = ratioValue('return_on_assets', pat, ta, 100);
        if (val !== null) pushRatio({
          name: 'return_on_assets', value: val, unit: '%', formula: 'profit_after_tax / total_assets * 100', inputs: [pat, ta],
          interpretation: `Earns ${val}% return on total asset base.`,
          industryNote: 'Asset-light service firms naturally exhibit higher ROA than utilities or banks.',
          action: 'Review whether idle or low-yield assets weigh on ROA.',
          monitoring: 'Monitor ROA alongside asset turnover annually.',
        });
      }
      if (ebit && ta && cl) {
        if (!unitsAreCompatible(ta, cl)) {
          pushIncompatible('return_on_capital_employed', ta, cl);
        } else if (!unitsAreCompatible(ebit, ta)) {
          pushIncompatible('return_on_capital_employed', ebit, ta);
        } else {
          const taN = comparableNumeric(ta);
          const clN = comparableNumeric(cl);
          const ebitN = comparableNumeric(ebit);
          const capEmpN = taN - clN;
          if (Number.isFinite(capEmpN) && capEmpN > 0 && Number.isFinite(ebitN)) {
            const val = round2((ebitN / capEmpN) * 100);
            const taScale = SCALE_FACTORS[String(ta.unit || '').trim().toLowerCase()] || 1;
            const capEmpDisplay = round2(capEmpN / taScale);
            pushRatio({
              name: 'return_on_capital_employed', value: val, unit: '%', formula: 'ebit / (total_assets - current_liabilities) * 100', inputs: [ebit, ta, cl],
              interpretation: `Capital efficiency (ROCE) is ${val}% on capital employed of ${capEmpDisplay} ${ta.unit || ''}.`,
              industryNote: 'Compare ROCE against the company’s weighted average cost of capital (WACC).',
              action: 'Evaluate incremental return on new capital investments.',
              monitoring: 'Track ROCE across business cycles annually.',
            });
          }
        }
      }

      // Liquidity & Working Capital
      if (ca && cl) {
        const val = ratioValue('current_ratio', ca, cl, 1);
        if (val !== null) {
          pushRatio({
            name: 'current_ratio', value: val, unit: 'x', formula: 'current_assets / current_liabilities', inputs: [ca, cl],
            interpretation: val < 1
              ? `Short-term obligations exceed current assets (${val}x coverage).`
              : `Current assets cover short-term liabilities ${val}x.`,
            industryNote: 'Grocery/negative-WC retail can operate below 1.0x safely, while manufacturing often holds higher buffers.',
            severity: val < 1 ? 'medium' : 'informational',
            action: val < 1 ? 'Inspect credit facilities, cash reserves, and receivable aging.' : 'Monitor inventory & receivable quality within current assets.',
            monitoring: 'Track current ratio and cash conversion cycle quarterly.',
          });

          const caScale = SCALE_FACTORS[String(ca.unit || '').trim().toLowerCase()] || 1;
          const wc = round2((comparableNumeric(ca) - comparableNumeric(cl)) / caScale);
          pushRatio({
            name: 'working_capital', value: wc, unit: ca.unit || 'units', formula: 'current_assets - current_liabilities', inputs: [ca, cl],
            interpretation: wc < 0
              ? `Negative working capital of ${wc} ${ca.unit || ''} indicates short-term liabilities exceed current assets.`
              : `Net working capital buffer of ${wc} ${ca.unit || ''}.`,
            industryNote: 'Assess whether negative WC reflects strong supplier terms or liquidity strain.',
            severity: wc < 0 ? 'medium' : 'informational',
            action: 'Review trade payables, receivables, and short-term maturities in Notes.',
            monitoring: 'Track working capital as % of revenue each period.',
          });
        }
      }

      // Solvency
      if (debt && eq) {
        const val = ratioValue('debt_to_equity_ratio', debt, eq, 1);
        if (val !== null) pushRatio({
          name: 'debt_to_equity_ratio', value: val, unit: 'x', formula: 'total_debt / shareholders_equity', inputs: [debt, eq],
          interpretation: `Debt represents ${val}x shareholders' equity.`,
          industryNote: 'Acceptable leverage differs sharply across utilities, infra, banks, and technology.',
          severity: val > 2 ? 'high' : val > 1.2 ? 'medium' : 'informational',
          action: val > 2 ? 'Review debt maturity schedule, covenants, and refinancing plan.' : 'Maintain balanced capital structure aligned to cash-flow stability.',
          monitoring: 'Track net debt/EBITDA and Debt-to-Equity quarterly.',
        });
      }
      if (ebit && interest) {
        const val = ratioValue('interest_coverage_ratio', ebit, interest, 1, true);
        if (val !== null) pushRatio({
          name: 'interest_coverage_ratio', value: val, unit: 'x', formula: 'ebit / abs(interest_expenses)', inputs: [ebit, interest],
          interpretation: val < 1.5
            ? `Operating profit covers interest costs only ${val}x — elevated servicing strain.`
            : `Operating profit covers interest expense ${val}x.`,
          industryNote: 'Cyclical firms need higher interest coverage buffers than regulated utilities.',
          severity: val < 1.5 ? 'high' : val < 2.5 ? 'medium' : 'informational',
          action: val < 1.5 ? 'Assess interest-rate exposure, debt reduction, and liquidity headroom.' : 'Monitor borrowing cost trends against floating-rate exposure.',
          monitoring: 'Review interest coverage every quarter.',
        });
      }

      // Asset Utilization & Expense Ratio
      if (rev && ta) {
        const val = ratioValue('asset_turnover', rev, ta, 1);
        if (val !== null) pushRatio({
          name: 'asset_turnover', value: val, unit: 'x', formula: 'revenue / total_assets', inputs: [rev, ta],
          interpretation: `Each unit of total assets generates ${val}x in revenue.`,
          industryNote: 'Asset turnover is structurally lower in capital-intensive industries.',
          action: 'Check underperforming fixed assets or rising CWIP.',
          monitoring: 'Compare asset turnover trend over multiple years.',
        });
      }
      if (opex && rev) {
        const val = ratioValue('operating_expense_ratio', opex, rev, 100);
        if (val !== null) pushRatio({
          name: 'operating_expense_ratio', value: val, unit: '%', formula: 'operating_expenses / revenue * 100', inputs: [opex, rev],
          interpretation: `Operating expenses consume ${val}% of revenue.`,
          industryNote: 'Benchmark strictly against peers with similar vertical integration.',
          action: 'Analyze largest expense lines (employee, raw material, other).',
          monitoring: 'Track opex % of revenue quarterly.',
        });
      }
      if (ocf && pat && comparableNumeric(pat) > 0) {
        const val = ratioValue('cash_conversion_ratio', ocf, pat, 1);
        if (val !== null) pushRatio({
          name: 'cash_conversion_ratio', value: val, unit: 'x', formula: 'operating_cash_flow / profit_after_tax', inputs: [ocf, pat],
          interpretation: val < 0.7
            ? `Operating cash flow is only ${val}x net profit — weak cash realization.`
            : `Operating cash flow represents ${val}x net profit.`,
          industryNote: 'Temporary working-capital builds during rapid growth can lower cash conversion in a single year.',
          severity: val < 0.5 ? 'medium' : 'informational',
          action: 'Reconcile non-cash items, receivables, and inventory changes in the cash flow statement.',
          monitoring: 'Monitor rolling 3-year OCF / PAT conversion.',
        });
      }

      // Explicitly report metrics requiring sub-line items not present in source
      if (!b.quick_ratio && ca && cl) {
        missingIndicators.push({
          indicator: 'quick_ratio',
          period,
          reporting_scope: scope,
          reason: 'Requires inventory and prepaid-expense line items to subtract from current assets; not invented.',
        });
      }
      if (!fcf && ocf) {
        missingIndicators.push({
          indicator: 'free_cash_flow',
          period,
          reporting_scope: scope,
          reason: 'Requires reported free cash flow or capital expenditures (CapEx) line item; not fabricated from OCF alone.',
        });
      }
    }

    // Period-over-period growth metrics
    if (periods.length >= 2) {
      const prevP = periods[periods.length - 2];
      const currP = periods[periods.length - 1];
      const prevB = periodMap.get(prevP);
      const currB = periodMap.get(currP);
      for (const metricName of ['revenue', 'operating_revenue', 'ebitda', 'ebit', 'profit_after_tax', 'total_debt', 'operating_cash_flow']) {
        const pM = prevB[metricName];
        const cM = currB[metricName];
        if (!pM || !cM) continue;
        if (!unitsAreCompatible(pM, cM)) {
          missingIndicators.push({
            indicator: `${metricName}_growth`,
            period: `${prevP} → ${currP}`,
            reporting_scope: scope,
            reason: pM.currency && cM.currency && pM.currency !== cM.currency
              ? `Incompatible currencies (${pM.currency} vs ${cM.currency}) across periods.`
              : `Incompatible units (${pM.unit || 'missing'} vs ${cM.unit || 'missing'}) across periods.`,
          });
          continue;
        }
        const pv = comparableNumeric(pM);
        const cv = comparableNumeric(cM);
        if (!Number.isFinite(pv) || !Number.isFinite(cv) || pv === 0) continue;
        const currScale = SCALE_FACTORS[String(cM.unit || '').trim().toLowerCase()] || 1;
        const pvScaled = round2(pv / currScale);
        const cvScaled = round2(cv / currScale);
        const pct = round2(((cv - pv) / Math.abs(pv)) * 100);
        growthMetrics.push({
          metric: metricName,
          previous_period: prevP,
          current_period: currP,
          previous_value: pvScaled,
          current_value: cvScaled,
          absolute_change: round2(cvScaled - pvScaled),
          percentage_change: pct,
          currency: cM.currency || '',
          unit: cM.unit || '',
          reporting_scope: scope,
          formula: `(current - previous) / abs(previous) * 100`,
          sources: [citeObj(pM), citeObj(cM)],
        });
      }
    }
  }

  return {
    status: ratios.length || growthMetrics.length ? 'success' : 'partial',
    ratios,
    growth_metrics: growthMetrics,
    missing_indicators: missingIndicators,
    explained_findings: explainedFindings,
  };
}

// ============================================================
// Risk Analysis Agent (10 categories, Universal 8-Part Explanations)
// ============================================================
export function runRiskAnalysisAgent(doc, validatedExtraction, financialAnalysis, existingRedFlags) {
  const structuredFindings = [];
  const metrics = validatedExtraction?.metrics || [];
  const ratios = financialAnalysis?.ratios || [];
  const growth = financialAnalysis?.growth_metrics || [];

  // Map existing auditor & basic quantitative findings into 8-part explanations
  for (const f of existingRedFlags?.findings || []) {
    const srcText = f.evidence || f.sources?.[0]?.evidence || '';
    const supp = f.supporting_metrics || [];
    structuredFindings.push(
      makeExplanation({
        id: `rf_${f.code}_${structuredFindings.length}`,
        title: f.title || f.code,
        category: f.flag_type || 'filing_disclosure',
        severity: f.severity || 'medium',
        what: f.explanation || f.title,
        evidenceMetrics: supp,
        evidenceSummary: srcText ? `Source text: "${srcText.slice(0, 260)}"` : undefined,
        why: f.reason || 'Detected by deterministic auditor/quantitative screening rule.',
        whyItMatters: f.severity === 'High'
          ? 'High-severity audit or solvency signals can materially affect creditworthiness, valuation, and regulatory standing.'
          : 'Requires analyst review to assess whether the issue is recurring or one-off.',
        recommendedAction: 'Review the cited source page and Notes to Financial Statements before relying on headline figures.',
        monitoring: 'Re-check on every subsequent quarterly and annual filing.',
        limitations: 'Automated text/rule screen cannot substitute for full audit or legal review.',
        confidence: supp.length ? 0.9 : 0.8,
        validationStatus: 'validated',
        period: supp[0]?.period || null,
        scope: supp[0]?.reporting_scope || 'unknown',
        hypotheses: ['Underlying issue may be temporary or structural; verify management commentary in MD&A.'],
      })
    );
  }

  // Growth & cross-metric risks
  const revGrowth = growth.find((g) => g.metric === 'revenue' || g.metric === 'operating_revenue');
  const debtGrowth = growth.find((g) => g.metric === 'total_debt');
  const patGrowth = growth.find((g) => g.metric === 'profit_after_tax');

  if (debtGrowth && debtGrowth.percentage_change > 15 && (!revGrowth || debtGrowth.percentage_change > revGrowth.percentage_change + 10)) {
    structuredFindings.push(
      makeExplanation({
        id: `rf_debt_growth_${debtGrowth.current_period}`,
        title: 'Debt Growing Faster Than Revenue',
        category: 'increasing_debt',
        severity: debtGrowth.percentage_change > 35 ? 'high' : 'medium',
        what: `Total debt rose ${debtGrowth.percentage_change}% (${debtGrowth.previous_period} → ${debtGrowth.current_period}), outpacing revenue growth (${revGrowth ? `${revGrowth.percentage_change}%` : 'not available'}).`,
        evidenceMetrics: [...(debtGrowth.sources || []), ...(revGrowth?.sources || [])],
        why: 'Borrowings expanded materially faster than top-line business scale.',
        whyItMatters: 'Rising leverage elevates fixed interest burdens and refinancing sensitivity if earnings soften.',
        recommendedAction: 'Review Notes on borrowings to determine whether new debt funded productive CapEx or working-capital shortfalls.',
        monitoring: 'Monitor Debt-to-Equity, Net Debt/EBITDA, and maturity ladder quarterly.',
        limitations: 'Project debt drawn ahead of revenue ramp-up may temporarily elevate leverage.',
        confidence: 0.9,
        period: debtGrowth.current_period,
        scope: debtGrowth.reporting_scope,
        hypotheses: ['Debt-funded capacity expansion', 'Refinancing or acquisition financing', 'Working capital deficit financing'],
      })
    );
  }

  if (patGrowth && patGrowth.percentage_change < -15) {
    structuredFindings.push(
      makeExplanation({
        id: `rf_profit_deterioration_${patGrowth.current_period}`,
        title: 'Profitability Deterioration',
        category: 'profitability_deterioration',
        severity: patGrowth.percentage_change < -35 ? 'high' : 'medium',
        what: `Profit after tax fell ${Math.abs(patGrowth.percentage_change)}% from ${patGrowth.previous_value} to ${patGrowth.current_value} ${patGrowth.unit} (${patGrowth.previous_period} → ${patGrowth.current_period}).`,
        evidenceMetrics: patGrowth.sources || [],
        why: 'Check gross margin, operating expenses, finance costs, and exceptional items to isolate the exact driver.',
        whyItMatters: 'Sustained profit decline reduces internal cash generation and return on equity.',
        recommendedAction: 'Decompose the P&L bridge between prior and current period.',
        monitoring: 'Track quarterly EBIT margin and net profit recovery.',
        limitations: 'One-time tax or restructuring items can distort single-year PAT changes.',
        confidence: 0.92,
        period: patGrowth.current_period,
        scope: patGrowth.reporting_scope,
        hypotheses: ['Input cost inflation', 'Higher finance costs or depreciation', 'One-off exceptional charges'],
      })
    );
  }

  // Margin compression check across periods
  const opMargins = ratios.filter((r) => r.name === 'operating_margin').sort((a, b) => periodSortKey(a.period) - periodSortKey(b.period));
  if (opMargins.length >= 2) {
    const prev = opMargins[opMargins.length - 2];
    const curr = opMargins[opMargins.length - 1];
    if (prev.reporting_scope === curr.reporting_scope && curr.value - prev.value < -1.5) {
      structuredFindings.push(
        makeExplanation({
          id: `rf_margin_compression_${curr.period}`,
          title: 'Operating Margin Compression',
          category: 'margin_compression',
          severity: curr.value - prev.value < -5 ? 'high' : 'medium',
          what: `Operating margin compressed by ${round2(prev.value - curr.value)} percentage points (${prev.value}% → ${curr.value}%).`,
          evidenceMetrics: [],
          evidenceSummary: `${prev.period}: ${prev.value}% (${prev.formula}) vs ${curr.period}: ${curr.value}% (${curr.formula})`,
          why: 'Operating costs grew faster than revenue, or pricing power weakened.',
          whyItMatters: 'Margin compression reduces operating leverage and buffer against interest/tax expenses.',
          recommendedAction: 'Compare cost-of-goods, employee expenses, and other operating expenses as % of revenue.',
          monitoring: 'Track operating margin bps variance every quarter.',
          limitations: 'Mix shifts toward lower-margin growth segments may explain part of the change.',
          confidence: 0.88,
          formula: 'current_operating_margin - previous_operating_margin',
          calculatedValue: `${round2(curr.value - prev.value)} pp`,
          period: curr.period,
          scope: curr.reporting_scope,
          hypotheses: ['Higher raw material or wage inflation', 'Competitive pricing pressure'],
        })
      );
    }
  }

  // Working capital deficit & cash conversion check
  for (const r of ratios) {
    if (r.name === 'cash_conversion_ratio' && r.value < 0.7) {
      structuredFindings.push(
        makeExplanation({
          id: `rf_cash_conv_${r.period}_${r.reporting_scope}`,
          title: 'Weak Earnings-to-Cash Conversion',
          category: 'cash_flow_weakness',
          severity: r.value < 0.4 ? 'high' : 'medium',
          what: `Operating cash flow covered only ${r.value}x reported profit after tax in ${r.period} (${r.reporting_scope}).`,
          evidenceMetrics: [],
          evidenceSummary: `${r.formula} = ${r.value}x (${r.period})`,
          why: 'Accounting profit is not converting proportionally into cash inflows.',
          whyItMatters: 'Persistent divergence between profit and cash flow can signal aggressive revenue recognition or working-capital buildup.',
          recommendedAction: 'Inspect accounts receivable days (DSO), inventory days, and unbilled revenue in Notes.',
          monitoring: 'Track OCF / PAT ratio and receivable aging every quarter.',
          limitations: 'Rapid year-end sales expansion can temporarily defer cash collection.',
          confidence: 0.87,
          formula: r.formula,
          calculatedValue: `${r.value}x`,
          period: r.period,
          scope: r.reporting_scope,
          hypotheses: ['Working capital absorption in receivables/inventory', 'Large non-cash income items'],
        })
      );
    }
  }

  // Unusual YoY swings > 40%
  for (const g of growth) {
    if (Math.abs(g.percentage_change) > 40) {
      structuredFindings.push(
        makeExplanation({
          id: `rf_swing_${g.metric}_${g.current_period}`,
          title: `Unusual Movement in ${g.metric.replace(/_/g, ' ')}`,
          category: 'unusual_movement',
          severity: 'medium',
          what: `${g.metric.replace(/_/g, ' ')} moved ${g.percentage_change > 0 ? '+' : ''}${g.percentage_change}% (${g.previous_period} → ${g.current_period}).`,
          evidenceMetrics: g.sources || [],
          why: 'Change exceeds the 40% YoY review threshold.',
          whyItMatters: 'Large single-period swings may reflect M&A, exceptional items, accounting changes, or extraction errors.',
          recommendedAction: 'Verify both figures directly against the cited source pages and footnote disclosures.',
          monitoring: 'Normalize figures excluding non-recurring items in future comparisons.',
          limitations: 'Low prior-year base values amplify percentage swings.',
          confidence: 0.86,
          period: g.current_period,
          scope: g.reporting_scope,
          hypotheses: ['One-time gain/loss or acquisition', 'Base effect from unusually low prior period'],
        })
      );
    }
  }

  // Revenue concentration textual check
  const content = String(doc.content || '');
  const concMatch = content.match(/[^.]{0,120}\b(?:single customer|top \d+ customers?|customer concentration|revenue concentration|more than \d+% of (?:total )?revenue)\b[^.]{0,140}/i);
  if (concMatch) {
    structuredFindings.push(
      makeExplanation({
        id: 'rf_revenue_concentration',
        title: 'Revenue Concentration Disclosure Detected',
        category: 'revenue_concentration',
        severity: 'medium',
        what: 'Filing references significant customer or revenue concentration.',
        evidenceSummary: `Matched disclosure: "${concMatch[0].trim()}"`,
        why: 'Textual scan detected concentration language in the document.',
        whyItMatters: 'Heavy reliance on a few customers increases earnings volatility upon contract loss or renegotiation.',
        recommendedAction: 'Review segment/customer concentration footnotes for exact % exposure and contract durations.',
        monitoring: 'Track top-customer revenue share annually.',
        limitations: 'Exact page confirmation should be checked in the Notes to Accounts.',
        confidence: 0.72,
        validationStatus: 'review_required',
        hypotheses: ['Customer diversification efforts may be underway; verify MD&A.'],
      })
    );
  }

  // Conflicting disclosures from validation review items
  const conflicts = (validatedExtraction?.review_metrics || []).filter((r) => String(r.reason || '').toLowerCase().includes('conflict'));
  for (const c of conflicts.slice(0, 5)) {
    structuredFindings.push(
      makeExplanation({
        id: `rf_conflict_${c.name}_${structuredFindings.length}`,
        title: `Conflicting Disclosure: ${c.name.replace(/_/g, ' ')}`,
        category: 'conflicting_disclosure',
        severity: 'high',
        what: c.reason || `Multiple distinct values reported for ${c.name} in ${c.period}.`,
        evidenceMetrics: [c],
        why: 'Extraction detected different figures under the same metric, period, and scope.',
        whyItMatters: 'Restatements, reclassifications, or standalone/consolidated mixing invalidate ratio comparisons.',
        recommendedAction: 'Confirm the authoritative figure on the audited statement page before finalizing analysis.',
        monitoring: 'Flag metric for manual analyst sign-off.',
        limitations: 'Automated parser cannot always distinguish restated vs originally reported columns.',
        confidence: 0.78,
        validationStatus: 'review_required',
        period: c.period,
        scope: c.reporting_scope,
      })
    );
  }

  return {
    status: 'success',
    findings_8part: structuredFindings,
    category_counts: structuredFindings.reduce((acc, f) => {
      acc[f.category] = (acc[f.category] || 0) + 1;
      return acc;
    }, {}),
    severity_counts: structuredFindings.reduce((acc, f) => {
      acc[f.severity] = (acc[f.severity] || 0) + 1;
      return acc;
    }, {}),
  };
}

// ============================================================
// Evidence Verification & Cross-Agent Disagreement Detection
// ============================================================
export function runEvidenceVerificationAgent({ extraction, validation, financialAnalysis, riskAnalysis }) {
  const disagreements = [];
  const metrics = validation?.validated_metrics || [];
  const reviewItems = validation?.review_required_metrics || [];

  // 1. Validation conflicts vs Financial Analysis usage
  if (reviewItems.length > 0) {
    disagreements.push({
      id: 'disagree_validation_conflict',
      agents: ['extraction_agent', 'validation_agent'],
      severity: 'high',
      summary: `${reviewItems.length} extracted item(s) require manual verification due to conflicting values or unverified raw tokens.`,
      action_required: 'Analyst review required before relying on affected ratios.',
    });
  }

  // 2. Profitability vs Cash Flow disagreement
  const weakCash = (riskAnalysis?.findings_8part || []).find((f) => f.category === 'cash_flow_weakness');
  const posProfit = (financialAnalysis?.growth_metrics || []).find((g) => g.metric === 'profit_after_tax' && g.percentage_change > 5);
  if (weakCash && posProfit) {
    disagreements.push({
      id: 'disagree_profit_vs_cash',
      agents: ['financial_analysis_agent', 'risk_analysis_agent'],
      severity: 'medium',
      summary: `Headline PAT grew +${posProfit.percentage_change}%, but cash conversion weakened (${weakCash.framework.what}).`,
      action_required: 'Reconcile profit growth against receivables, inventory, and non-cash items.',
    });
  }

  // 3. Mixed scopes present in same document
  const scopes = [...new Set(metrics.map((m) => m.reporting_scope).filter((s) => s && s !== 'unknown'))];
  if (scopes.length > 1) {
    disagreements.push({
      id: 'disagree_mixed_scopes',
      agents: ['document_intelligence', 'comparison_agent'],
      severity: 'informational',
      summary: `Both ${scopes.join(' and ')} figures are present. Ratios and comparisons are strictly partitioned by scope to prevent cross-basis distortion.`,
      action_required: 'Ensure you select a single scope (consolidated or standalone) when comparing against peers.',
    });
  }

  const totalFacts = metrics.length;
  const verifiedFacts = metrics.filter((m) => m.validation_status === 'validated').length;
  const citationCoverage = totalFacts
    ? Math.round((metrics.filter((m) => m.source_text && (m.page !== null || m.sheet !== null)).length / totalFacts) * 100)
    : 0;

  return {
    status: disagreements.some((d) => d.severity === 'high') ? 'review_required' : 'verified',
    total_facts_checked: totalFacts,
    verified_facts: verifiedFacts,
    citation_coverage_percent: citationCoverage,
    disagreements,
  };
}

// ============================================================
// Final Explanation Synthesis Agent (Strict Zero-Fabrication)
// ============================================================
export function runSynthesisAgent({ doc, validatedExtraction, financialAnalysis, riskAnalysis, verification, ragMeta }) {
  const metrics = validatedExtraction?.metrics || [];
  const ratios = financialAnalysis?.ratios || [];
  const growth = financialAnalysis?.growth_metrics || [];
  const risks = riskAnalysis?.findings_8part || [];
  const highRisks = risks.filter((r) => r.severity === 'high' || r.severity === 'critical');

  const headline = metrics.length
    ? `Analyzed ${doc.filename} (${doc.document_type || doc.file_type}) with ${metrics.length} source-backed metric entries, ${ratios.length} calculated ratios, and ${risks.length} risk findings (${highRisks.length} high-severity).`
    : `Processed ${doc.filename}, but limited structured metrics were extracted. Check document warnings for potential scanned pages or non-standard layouts.`;

  const keyHighlights = [];
  const revG = growth.find((g) => g.metric === 'operating_revenue' || g.metric === 'revenue');
  if (revG) keyHighlights.push(`Revenue changed ${revG.percentage_change >= 0 ? '+' : ''}${revG.percentage_change}% (${revG.previous_period} → ${revG.current_period}, ${revG.reporting_scope}).`);
  const patG = growth.find((g) => g.metric === 'profit_after_tax');
  if (patG) keyHighlights.push(`Profit after tax changed ${patG.percentage_change >= 0 ? '+' : ''}${patG.percentage_change}% (${patG.previous_period} → ${patG.current_period}, ${patG.reporting_scope}).`);
  const roe = ratios.find((r) => r.name === 'return_on_equity');
  if (roe) keyHighlights.push(`ROE stands at ${roe.value}% (${roe.period}, ${roe.reporting_scope}).`);
  const de = ratios.find((r) => r.name === 'debt_to_equity_ratio');
  if (de) keyHighlights.push(`Debt-to-Equity stands at ${de.value}x (${de.period}, ${de.reporting_scope}).`);

  const topActions = [...new Set([
    ...risks.filter((r) => r.severity === 'high').map((r) => r.framework.recommended_action),
    ...(verification?.disagreements || []).map((d) => d.action_required),
    ...(metrics.length ? ['Confirm all key figures and footnotes directly on the cited source pages before external decision-making.'] : ['Upload machine-readable XLSX/CSV or OCR-processed PDF statements for complete extraction.']),
  ])].slice(0, 5);

  const limitations = [
    ...(doc.warnings || []),
    ...(ragMeta?.vector_status !== 'embedded'
      ? ['Dense vector embeddings unavailable in current environment (operating in BM25 lexical mode).']
      : []),
    ...(financialAnalysis?.missing_indicators || []).length
      ? [`${financialAnalysis.missing_indicators.length} indicator(s) omitted because required sub-line disclosures were absent (never invented).`]
      : [],
    'Deterministic analysis is an evidence-first research aid, not investment advice or an audit opinion.',
  ];

  return {
    headline,
    key_highlights: keyHighlights,
    risk_summary: highRisks.length
      ? `${highRisks.length} high-severity finding(s) require immediate analyst verification.`
      : risks.length
        ? `${risks.length} finding(s) flagged for review; no high-severity alerts triggered.`
        : 'No automated risk alerts triggered.',
    recommended_actions: topActions,
    disagreement_count: (verification?.disagreements || []).length,
    citation_coverage_percent: verification?.citation_coverage_percent ?? 0,
    limitations,
  };
}
