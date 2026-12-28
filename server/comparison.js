// Deterministic peer and period comparison engine.
// Builds canonical reporting-period identities from fiscal start/end dates, frequency, and source evidence.
// Strictly separates consolidated vs standalone scopes, excludes unknown scope by default,
// deduplicates exact metric aliases without losing source traceability, and never fabricates missing data.

const MONEY_FACTORS = {
  rupee: 1,
  rupees: 1,
  inr: 1,
  usd: 1,
  dollar: 1,
  dollars: 1,
  eur: 1,
  euro: 1,
  euros: 1,
  gbp: 1,
  pound: 1,
  pounds: 1,
  thousand: 1000,
  thousands: 1000,
  lakh: 100000,
  lakhs: 100000,
  lac: 100000,
  crore: 10000000,
  crores: 10000000,
  cr: 10000000,
  million: 1000000,
  millions: 1000000,
  mn: 1000000,
  billion: 1000000000,
  billions: 1000000000,
  bn: 1000000000,
};

const PERCENTAGE_METRICS = new Set([
  'profit_margin',
  'operating_margin',
  'net_profit_margin',
  'gross_margin',
  'ebitda_margin',
  'return_on_assets',
  'return_on_equity',
  'return_on_capital_employed',
]);

const RATIO_METRICS = new Set([
  ...PERCENTAGE_METRICS,
  'current_ratio',
  'quick_ratio',
  'debt_to_equity_ratio',
  'debt_to_equity',
  'interest_coverage',
  'interest_coverage_ratio',
]);

// Canonical metric aliases — only unambiguous accounting equivalents are merged.
// Ambiguous pairs like revenue vs operating_revenue are only merged when identical value, scope, period & evidence match.
const EXACT_METRIC_ALIASES = {
  net_profit: 'profit_after_tax',
  net_income: 'profit_after_tax',
  pat: 'profit_after_tax',
  profit_for_the_year: 'profit_after_tax',
  profit_for_the_period: 'profit_after_tax',
  revenue_from_operations: 'operating_revenue',
  total_equity: 'shareholders_equity',
  net_worth: 'shareholders_equity',
  debt_to_equity: 'debt_to_equity_ratio',
  cash_flow_from_operating_activities: 'operating_cash_flow',
  net_cash_from_operating_activities: 'operating_cash_flow',
  net_cash_generated_from_operating_activities: 'operating_cash_flow',
  net_cash_generated_by_operating_activities: 'operating_cash_flow',
  cash_flow_from_investing_activities: 'investing_cash_flow',
  cash_flow_from_financing_activities: 'financing_cash_flow',
  finance_costs: 'interest_expenses',
  interest_expense: 'interest_expenses',
};

const CONDITIONAL_EQUIVALENCE_PAIRS = [
  ['operating_revenue', 'revenue'],
];

const CORE_YOY_GROUPS = [
  { key: 'revenue', label: 'Revenue', names: ['operating_revenue', 'revenue'] },
  { key: 'expenses', label: 'Expenses', names: ['operating_expenses', 'total_expenses', 'expenses'] },
  { key: 'net_profit', label: 'Net Profit', names: ['profit_after_tax'] },
  { key: 'total_assets', label: 'Total Assets', names: ['total_assets'] },
  { key: 'total_liabilities', label: 'Total Liabilities', names: ['total_liabilities'] },
  { key: 'shareholders_equity', label: 'Equity', names: ['shareholders_equity'] },
  { key: 'cash_flow', label: 'Cash Flow', names: ['operating_cash_flow', 'free_cash_flow'] },
];

const INCOME_STATEMENT_METRICS = new Set([
  'operating_revenue',
  'revenue',
  'other_operating_revenue',
  'unbilled_revenue',
  'total_income',
  'cost_of_sales',
  'gross_profit',
  'ebitda',
  'ebit',
  'operating_profit',
  'profit_before_exceptional_items',
  'profit_before_tax',
  'profit_after_tax',
  'operating_expenses',
  'total_expenses',
  'expenses',
  'employee_expenses',
  'depreciation',
  'other_expenses',
  'interest_expenses',
  'eps',
  'diluted_eps',
]);

const BALANCE_SHEET_METRICS = new Set([
  'total_assets',
  'non_current_assets',
  'current_assets',
  'deferred_revenue',
  'total_liabilities',
  'non_current_liabilities',
  'current_liabilities',
  'shareholders_equity',
  'total_debt',
  'long_term_borrowings',
  'short_term_borrowings',
  'cash_and_cash_equivalents',
  'cash_and_bank_balances',
]);

const CASH_FLOW_METRICS = new Set([
  'operating_cash_flow',
  'cash_generated_from_operations',
  'investing_cash_flow',
  'financing_cash_flow',
  'free_cash_flow',
  'closing_cash_balance',
  'net_change_in_cash',
]);

const MIN_VALID_YEAR = 1990;
const MAX_VALID_YEAR = 2039;

const MONTH_NAME_TO_NUM = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

function lastDayOfMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function computeFiscalBoundsForEndDate(endYear, endMonth, endDay) {
  const startYear = endMonth === 12 && endDay === 31 ? endYear : endYear - 1;
  const startMonth = endMonth === 12 && endDay === 31 ? 1 : endMonth + 1;
  const startDate = `${startYear}-${pad2(startMonth)}-01`;
  const endDate = `${endYear}-${pad2(endMonth)}-${pad2(endDay)}`;
  return { startDate, endDate, fiscalYear: endYear };
}

function detectEvidenceFrequency(evidenceText) {
  const text = String(evidenceText || '').toLowerCase();
  if (!text) return null;
  if (/\b(?:three|3)\s+months?\s+ended\b|\bquarter\s+ended\b|\bquarterly\b|\bunaudited\s+(?:quarterly|q[1-4])\b/.test(text)) {
    return 'quarterly';
  }
  if (/\b(?:six|6)\s+months?\s+ended\b|\bhalf[\s-]year\s+ended\b|\bsemi[\s-]annual\b/.test(text)) {
    return 'half_year';
  }
  if (/\b(?:one|1)\s+month\s+ended\b|\bmonth\s+ended\b|\bmonthly\b/.test(text)) {
    return 'monthly';
  }
  if (/\b(?:year\s+ended|years?\s+ended|twelve\s+months?\s+ended|12\s+months?\s+ended|annual\s+(?:report|results?|financial|statement)|fy\s*(?:20\d{2}|'?\d{2})|fiscal\s+year)\b/.test(text)) {
    return 'annual';
  }
  return null;
}

function makeInvalidPeriod(raw, reason) {
  return {
    valid: false,
    raw: String(raw ?? '').trim(),
    canonical_id: null,
    display_label: null,
    fiscal_year: null,
    subperiod: null,
    frequency: 'invalid',
    start_date: null,
    end_date: null,
    specificity: 0,
    reason,
  };
}

function expandTwoDigitYear(startYear, twoDigit) {
  const n = Number(twoDigit);
  if (startYear !== null) {
    const century = Math.floor(startYear / 100) * 100;
    return century + n;
  }
  return n < 50 ? 2000 + n : 1900 + n;
}

/**
 * Resolves a raw reporting-period label + optional source evidence into a canonical
 * reporting-period identity so equivalent labels such as "FY 2025", "2025",
 * "March 31, 2025", and "2024-25" map to the exact same underlying fiscal period.
 */
export function resolveReportingPeriod(rawLabel, evidence = '') {
  const raw = String(rawLabel ?? '').trim();
  if (!raw) return makeInvalidPeriod(raw, 'Empty reporting period label.');

  const lower = raw.toLowerCase();
  if (/^(?:unspecified(?:\s+period)?|unknown|n\/?a|none|null|undefined|-+|—+|tbd|total)$/i.test(raw)) {
    return makeInvalidPeriod(raw, 'Placeholder or unspecified reporting period.');
  }

  // Reject footnote/page/note/table references and malformed fragments
  if (/\b(?:page|pg\.?|p\.|note|notes|fn\.?|footnote|table|schedule|annexure|section|clause|para|ref)\b/i.test(raw)) {
    return makeInvalidPeriod(raw, 'Reference label (page/note/footnote/table) is not a reporting period.');
  }
  if (/^\d{1,3}$/.test(raw) || /^\(\d{1,3}\)$/.test(raw)) {
    return makeInvalidPeriod(raw, 'Numeric reference is not a valid reporting period.');
  }
  if (/\b(?:crore|crores|cr\.?|lakh|lakhs|million|billion|thousand|rupees?|inr|usd|eur|gbp|%|percent)\b/i.test(raw)) {
    return makeInvalidPeriod(raw, 'Monetary or percentage expression is not a reporting period.');
  }

  const evidenceFreq = detectEvidenceFrequency(evidence);

  // 1. Quarterly labels: Q1 FY2025, Q4 FY24, Q2 2024, Q1 2024-25
  const qRangeMatch = raw.match(/\bQ([1-4])\s*[-/,\s]*(?:FY\s*)?(20\d{2}|19\d{2})\s*[-–/]\s*(20\d{2}|19\d{2}|\d{2})\b/i);
  if (qRangeMatch) {
    const q = Number(qRangeMatch[1]);
    const startYear = Number(qRangeMatch[2]);
    const endYear = qRangeMatch[3].length === 4 ? Number(qRangeMatch[3]) : expandTwoDigitYear(startYear, qRangeMatch[3]);
    if (endYear !== startYear + 1 || endYear < MIN_VALID_YEAR || endYear > MAX_VALID_YEAR) {
      return makeInvalidPeriod(raw, 'Invalid fiscal range on quarterly period.');
    }
    const qStartMonth = [4, 7, 10, 1][q - 1];
    const qYear = q === 4 ? endYear : startYear;
    const endMonth = qStartMonth + 2;
    return {
      valid: true,
      raw,
      canonical_id: `quarterly:FY${endYear}-Q${q}`,
      display_label: `Q${q} FY${endYear}`,
      fiscal_year: endYear,
      subperiod: q,
      frequency: 'quarterly',
      start_date: `${qYear}-${pad2(qStartMonth)}-01`,
      end_date: `${qYear}-${pad2(endMonth)}-${pad2(lastDayOfMonth(qYear, endMonth))}`,
      specificity: 5,
      reason: null,
    };
  }

  const qMatch = raw.match(/\bQ([1-4])\s*[-/,\s]*(?:FY\s*'?)?(20\d{2}|19\d{2}|\d{2})\b/i);
  if (qMatch) {
    const q = Number(qMatch[1]);
    const rawYear = qMatch[2];
    const fy = rawYear.length === 4 ? Number(rawYear) : expandTwoDigitYear(null, rawYear);
    if (fy < MIN_VALID_YEAR || fy > MAX_VALID_YEAR) {
      return makeInvalidPeriod(raw, 'Quarterly period year out of valid range.');
    }
    const qStartMonth = [4, 7, 10, 1][q - 1];
    const qYear = q === 4 ? fy : fy - 1;
    const endMonth = qStartMonth + 2;
    return {
      valid: true,
      raw,
      canonical_id: `quarterly:FY${fy}-Q${q}`,
      display_label: `Q${q} FY${fy}`,
      fiscal_year: fy,
      subperiod: q,
      frequency: 'quarterly',
      start_date: `${qYear}-${pad2(qStartMonth)}-01`,
      end_date: `${qYear}-${pad2(endMonth)}-${pad2(lastDayOfMonth(qYear, endMonth))}`,
      specificity: 5,
      reason: null,
    };
  }

  // 2. Half-year labels: H1 FY2025, H2 2024
  const hMatch = raw.match(/\bH([1-2])\s*[-/,\s]*(?:FY\s*'?)?(20\d{2}|19\d{2}|\d{2})\b/i);
  if (hMatch) {
    const h = Number(hMatch[1]);
    const rawYear = hMatch[2];
    const fy = rawYear.length === 4 ? Number(rawYear) : expandTwoDigitYear(null, rawYear);
    if (fy < MIN_VALID_YEAR || fy > MAX_VALID_YEAR) {
      return makeInvalidPeriod(raw, 'Half-year period out of valid range.');
    }
    return {
      valid: true,
      raw,
      canonical_id: `half_year:FY${fy}-H${h}`,
      display_label: `H${h} FY${fy}`,
      fiscal_year: fy,
      subperiod: h,
      frequency: 'half_year',
      start_date: h === 1 ? `${fy - 1}-04-01` : `${fy - 1}-10-01`,
      end_date: h === 1 ? `${fy - 1}-09-30` : `${fy}-03-31`,
      specificity: 5,
      reason: null,
    };
  }

  // 3. Fiscal range: FY 2024-25, FY2024–2025, 2024-25, 2024/25, FY 24-25
  const fullRange = raw.match(/^(?:(?:for\s+the\s+)?(?:fiscal|financial)?\s*year\s+)?(?:FY\s*'?)?(20\d{2}|19\d{2}|\d{2})\s*[-–/]\s*(20\d{2}|19\d{2}|\d{2})$/i);
  if (fullRange) {
    const startYear = fullRange[1].length === 4 ? Number(fullRange[1]) : expandTwoDigitYear(null, fullRange[1]);
    const endYear = fullRange[2].length === 4 ? Number(fullRange[2]) : expandTwoDigitYear(startYear, fullRange[2]);
    if (endYear < MIN_VALID_YEAR || endYear > MAX_VALID_YEAR || endYear !== startYear + 1) {
      return makeInvalidPeriod(raw, 'Multi-year span or invalid fiscal range is not a single annual period.');
    }
    const freq = evidenceFreq && evidenceFreq !== 'annual' ? evidenceFreq : 'annual';
    return {
      valid: true,
      raw,
      canonical_id: `${freq}:FY${endYear}`,
      display_label: `FY${endYear}`,
      fiscal_year: endYear,
      subperiod: 0,
      frequency: freq,
      start_date: `${startYear}-04-01`,
      end_date: `${endYear}-03-31`,
      specificity: 5,
      reason: null,
    };
  }

  // 4. Explicit FY label: FY 2025, FY2025, FY'25, FY 25, Fiscal Year 2025
  const fyMatch = raw.match(/^(?:(?:for\s+the\s+)?(?:fiscal|financial)\s+year\s+|FY\s*'?\s*)(20\d{2}|19\d{2}|\d{2})$/i);
  if (fyMatch) {
    const rawYear = fyMatch[1];
    const fy = rawYear.length === 4 ? Number(rawYear) : expandTwoDigitYear(null, rawYear);
    if (fy < MIN_VALID_YEAR || fy > MAX_VALID_YEAR) {
      return makeInvalidPeriod(raw, 'Fiscal year out of valid range.');
    }
    const freq = evidenceFreq && evidenceFreq !== 'annual' ? evidenceFreq : 'annual';
    return {
      valid: true,
      raw,
      canonical_id: `${freq}:FY${fy}`,
      display_label: `FY${fy}`,
      fiscal_year: fy,
      subperiod: 0,
      frequency: freq,
      start_date: `${fy - 1}-04-01`,
      end_date: `${fy}-03-31`,
      specificity: rawYear.length === 4 ? 5 : 4,
      reason: null,
    };
  }

  // 5. Explicit date ending: "March 31, 2025", "31 March 2025", "31st March 2025", "Year ended March 31, 2025"
  const dateMDY = raw.match(/^(?:(?:year|years|period|quarter|three\s+months|six\s+months|month)\s+ended\s+|as\s+(?:at|of)\s+|for\s+the\s+year\s+ended\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?[,\s]+(20\d{2}|19\d{2})$/i);
  const dateDMY = raw.match(/^(?:(?:year|years|period|quarter|three\s+months|six\s+months|month)\s+ended\s+|as\s+(?:at|of)\s+|for\s+the\s+year\s+ended\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[,\s]+(20\d{2}|19\d{2})$/i);

  const parsedDate = dateMDY
    ? { month: MONTH_NAME_TO_NUM[dateMDY[1].toLowerCase()], day: Number(dateMDY[2]), year: Number(dateMDY[3]) }
    : dateDMY
      ? { day: Number(dateDMY[1]), month: MONTH_NAME_TO_NUM[dateDMY[2].toLowerCase()], year: Number(dateDMY[3]) }
      : null;

  if (parsedDate && parsedDate.month && parsedDate.year >= MIN_VALID_YEAR && parsedDate.year <= MAX_VALID_YEAR) {
    const maxDay = lastDayOfMonth(parsedDate.year, parsedDate.month);
    if (parsedDate.day < 1 || parsedDate.day > maxDay) {
      return makeInvalidPeriod(raw, 'Calendar date is invalid.');
    }
    const isStandardYearEnd =
      (parsedDate.month === 3 && parsedDate.day === 31) ||
      (parsedDate.month === 12 && parsedDate.day === 31) ||
      (parsedDate.month === 6 && parsedDate.day === 30) ||
      (parsedDate.month === 9 && parsedDate.day === 30);

    const explicitFreqFromLabel =
      /three\s+months|quarter\s+ended/i.test(lower) ? 'quarterly'
        : /six\s+months/i.test(lower) ? 'half_year'
          : /month\s+ended/i.test(lower) ? 'monthly'
            : /year\s+ended/i.test(lower) ? 'annual'
              : null;

    if (!isStandardYearEnd && !explicitFreqFromLabel && !evidenceFreq) {
      return makeInvalidPeriod(raw, 'Arbitrary calendar date does not represent a standard fiscal reporting period.');
    }

    const freq = explicitFreqFromLabel || (evidenceFreq && evidenceFreq !== 'annual' ? evidenceFreq : 'annual');
    const bounds = computeFiscalBoundsForEndDate(parsedDate.year, parsedDate.month, parsedDate.day);

    if (freq === 'quarterly') {
      // Map standard fiscal quarter end dates to FY quarters (Apr-Mar year-end)
      const qMap = { 6: 1, 9: 2, 12: 3, 3: 4 };
      const q = qMap[parsedDate.month];
      if (q && isStandardYearEnd) {
        const fy = parsedDate.month === 3 ? parsedDate.year : parsedDate.year + 1;
        return {
          valid: true,
          raw,
          canonical_id: `quarterly:FY${fy}-Q${q}`,
          display_label: `Q${q} FY${fy}`,
          fiscal_year: fy,
          subperiod: q,
          frequency: 'quarterly',
          start_date: null,
          end_date: bounds.endDate,
          specificity: 3,
          reason: null,
        };
      }
      return {
        valid: true,
        raw,
        canonical_id: `quarterly:${bounds.endDate}`,
        display_label: `Q ending ${bounds.endDate}`,
        fiscal_year: parsedDate.year,
        subperiod: 0,
        frequency: 'quarterly',
        start_date: null,
        end_date: bounds.endDate,
        specificity: 2,
        reason: null,
      };
    }

    if (freq === 'half_year' || freq === 'monthly') {
      return {
        valid: true,
        raw,
        canonical_id: `${freq}:${bounds.endDate}`,
        display_label: `${freq === 'half_year' ? 'H' : 'M'} ending ${bounds.endDate}`,
        fiscal_year: parsedDate.year,
        subperiod: 0,
        frequency: freq,
        start_date: null,
        end_date: bounds.endDate,
        specificity: 2,
        reason: null,
      };
    }

    if (!isStandardYearEnd && !explicitFreqFromLabel) {
      return makeInvalidPeriod(raw, 'Date is not a recognized fiscal year-end date.');
    }

    // Standard fiscal year end (e.g., March 31, 2025 -> annual:FY2025)
    return {
      valid: true,
      raw,
      canonical_id: `annual:FY${bounds.fiscalYear}`,
      display_label: `FY${bounds.fiscalYear}`,
      fiscal_year: bounds.fiscalYear,
      subperiod: 0,
      frequency: 'annual',
      start_date: bounds.startDate,
      end_date: bounds.endDate,
      specificity: 3,
      reason: null,
    };
  }

  // 6. Bare 4-digit fiscal year: "2024", "2025"
  const bareYear = raw.match(/^(20\d{2}|19\d{2})$/);
  if (bareYear) {
    const fy = Number(bareYear[1]);
    if (fy < MIN_VALID_YEAR || fy > MAX_VALID_YEAR) {
      return makeInvalidPeriod(raw, 'Year is outside valid financial reporting range.');
    }
    const freq = evidenceFreq && evidenceFreq !== 'annual' ? evidenceFreq : 'annual';
    return {
      valid: true,
      raw,
      canonical_id: `${freq}:FY${fy}`,
      display_label: `FY${fy}`,
      fiscal_year: fy,
      subperiod: 0,
      frequency: freq,
      start_date: `${fy - 1}-04-01`,
      end_date: `${fy}-03-31`,
      specificity: 2,
      reason: null,
    };
  }

  // 7. Reject bare month + year (e.g., "May 2025") unless clearly flagged as monthly
  const monthYear = raw.match(/^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(20\d{2}|19\d{2})$/i);
  if (monthYear) {
    return makeInvalidPeriod(raw, 'Monthly label is excluded from annual reporting period comparisons.');
  }

  return makeInvalidPeriod(raw, 'Unrecognized or malformed reporting period format.');
}

export function isSameReportingPeriod(a, b, evidenceA = '', evidenceB = '') {
  const pa = typeof a === 'object' && a !== null ? a : resolveReportingPeriod(a, evidenceA);
  const pb = typeof b === 'object' && b !== null ? b : resolveReportingPeriod(b, evidenceB);
  if (!pa.valid || !pb.valid) return false;
  return pa.canonical_id === pb.canonical_id;
}

export function periodKey(value) {
  const resolved = resolveReportingPeriod(value);
  if (!resolved.valid) return null;
  return [resolved.fiscal_year, resolved.subperiod || 0];
}

function comparePeriodIdentities(a, b) {
  if (a.end_date && b.end_date && a.end_date !== b.end_date) {
    return a.end_date.localeCompare(b.end_date);
  }
  if (a.fiscal_year !== b.fiscal_year) return a.fiscal_year - b.fiscal_year;
  if ((a.subperiod || 0) !== (b.subperiod || 0)) return (a.subperiod || 0) - (b.subperiod || 0);
  return String(a.canonical_id || '').localeCompare(String(b.canonical_id || ''));
}

function unitInfo(name, unit, currency) {
  const normCurrency = String(currency || '').trim().toUpperCase();
  const normalized = String(unit || '').toLowerCase().trim();
  if (['%', 'percent', 'percentage'].includes(normalized)) {
    return { canonical: 'percentage', factor: 1, baseUnit: '%' };
  }
  if (['ratio', 'times', 'x'].includes(normalized)) {
    return PERCENTAGE_METRICS.has(name)
      ? { canonical: 'percentage', factor: 100, baseUnit: '%' }
      : { canonical: 'ratio', factor: 1, baseUnit: 'ratio' };
  }
  if (['per share', 'share', 'shares'].includes(normalized)) {
    return { canonical: `per_share:${normCurrency || 'UNKNOWN'}`, factor: 1, baseUnit: `${normCurrency || ''} per share`.trim() };
  }
  if (normalized in MONEY_FACTORS) {
    return {
      canonical: `money:${normCurrency || 'UNKNOWN'}`,
      factor: MONEY_FACTORS[normalized],
      baseUnit: normCurrency || normalized,
    };
  }
  if (normCurrency) {
    return { canonical: `money:${normCurrency}`, factor: 1, baseUnit: normCurrency };
  }
  return { canonical: normalized ? `unit:${normalized}` : 'unit:unknown', factor: 1, baseUnit: normalized || '' };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function inferStatementType(metric) {
  const explicit = String(metric.statement_type || '').toLowerCase().trim();
  if (explicit) return explicit;
  const section = String(metric.section_type || metric.section_heading || '').toLowerCase();
  if (/balance\s+sheet|statement\s+of\s+financial\s+position/.test(section)) return 'balance_sheet';
  if (/profit\s+and\s+loss|income\s+statement|statement\s+of\s+profit/.test(section)) return 'income_statement';
  if (/cash\s+flow/.test(section)) return 'cash_flow_statement';
  const canon = canonicalizeMetricName(metric.name);
  if (RATIO_METRICS.has(canon)) return 'ratio';
  if (INCOME_STATEMENT_METRICS.has(canon)) return 'income_statement';
  if (BALANCE_SHEET_METRICS.has(canon)) return 'balance_sheet';
  if (CASH_FLOW_METRICS.has(canon)) return 'cash_flow_statement';
  return 'unspecified';
}

export function canonicalizeMetricName(name) {
  const key = String(name || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  return EXACT_METRIC_ALIASES[key] || key;
}

function buildSourceRef(m) {
  return {
    original_metric_name: m.original_metric_name || m.name,
    source: m.source || null,
    page: m.page ?? null,
    sheet: m.sheet ?? null,
    reporting_period: m.raw_period || m.period || null,
    reporting_scope: m.reporting_scope || 'unknown',
    value: m.value,
    currency: m.currency || '',
    unit: m.unit || '',
    evidence: m.source_text || m.evidence || '',
  };
}

function gatherMetrics(execution) {
  const validated = execution?.validated_extraction || execution?.extraction || {};
  const list = Array.isArray(validated.metrics) ? [...validated.metrics] : [];
  for (const calc of validated.calculations || []) {
    if (!calc || !calc.name) continue;
    const mappedName = canonicalizeMetricName(calc.name);
    const firstSource = (calc.sources || [])[0] || {};
    const calcStatus = calc.validation_status || calc.calculation_status || 'calculated_from_validated';
    list.push({
      name: mappedName,
      original_metric_name: calc.name,
      original_label: calc.label || calc.name,
      value: calc.value,
      period: calc.period,
      currency: '',
      unit: calc.unit || (PERCENTAGE_METRICS.has(mappedName) ? '%' : 'ratio'),
      reporting_scope: calc.reporting_scope || 'unknown',
      statement_type: 'ratio',
      source: firstSource.source || execution.filename || 'Calculated',
      page: firstSource.page ?? null,
      sheet: firstSource.sheet ?? null,
      evidence: calc.formula || 'Calculated indicator',
      source_text: calc.formula || 'Calculated indicator',
      derived: true,
      source_kind: 'derived',
      derivation_formula: calc.formula || null,
      source_components: Array.isArray(calc.sources)
        ? calc.sources.map((s) => s?.name || s?.canonical_metric).filter(Boolean)
        : null,
      validation_status: calcStatus,
      anomaly_reasons: Array.isArray(calc.anomaly_reasons) ? calc.anomaly_reasons : [],
      extraction_confidence: Number.isFinite(Number(calc.confidence)) ? Number(calc.confidence) / 100 : undefined,
    });
  }

  return list.map((m) => {
    const rawName = m.original_metric_name || m.name;
    const canonicalMetric = canonicalizeMetricName(rawName);
    const rawPeriod = m.reporting_period || m.period || '';
    const evidenceText = m.source_text || m.evidence || '';
    const periodInfo = resolveReportingPeriod(rawPeriod, evidenceText);
    const scopeRaw = String(m.reporting_scope || 'unknown').toLowerCase().trim();
    const reportingScope = ['consolidated', 'standalone'].includes(scopeRaw) ? scopeRaw : 'unknown';
    const currency = String(m.currency || '').trim().toUpperCase();
    const unit = String(m.unit || '').trim();
    const statementType = inferStatementType({ ...m, name: canonicalMetric });
    const isDerived = Boolean(m.derived);

    return {
      ...m,
      name: canonicalMetric,
      canonical_metric: canonicalMetric,
      original_metric_name: rawName,
      original_label: m.original_label || null,
      raw_period: String(rawPeriod || '').trim(),
      period: periodInfo.valid ? periodInfo.display_label : String(rawPeriod || '').trim(),
      period_info: periodInfo,
      reporting_scope: reportingScope,
      scope_source: m.scope_source || null,
      currency,
      unit,
      statement_type: statementType,
      derived: isDerived,
      source_kind: isDerived ? 'derived' : (m.source_kind || 'extracted'),
      derivation_formula: m.derivation_formula || null,
      source_components: m.source_components || null,
      authority_score: Number.isFinite(Number(m.authority_score)) ? Number(m.authority_score) : null,
      source: m.source || execution?.filename || 'Uploaded document',
      page: m.page ?? null,
      sheet: m.sheet ?? null,
    };
  });
}

const PRIMARY_STATEMENT_TYPES = new Set([
  'profit_and_loss',
  'income_statement',
  'balance_sheet',
  'cash_flow_statement',
]);
const SECONDARY_STATEMENT_TYPES = new Set([
  'notes_to_accounts',
  'auditor_report',
  'brsr_report',
  'table_of_contents',
]);

function rankComparisonCandidate(m) {
  let score = 0;
  const st = String(m.validation_status || '').toLowerCase().trim();
  if (['validated', 'verified', 'normalized', 'calculated_from_validated'].includes(st)) score += 100;
  else if (EXPLICIT_REJECTED_STATUSES.has(st)) score -= 80;
  if (m.has_duplicate_conflict) score -= 120;
  if (m.footnote_contaminated) score -= 120;
  if (m.unit_ambiguous) score -= 40;
  // Prefer directly extracted figures over derived approximations when authority/status match
  if (!m.derived) score += 25;
  if (Number.isFinite(Number(m.authority_score))) score += Number(m.authority_score);
  const stType = String(m.statement_type || '').toLowerCase().trim();
  if (PRIMARY_STATEMENT_TYPES.has(stType)) score += 40;
  else if (stType === 'ratio') score += 10;
  else if (SECONDARY_STATEMENT_TYPES.has(stType)) score -= 30;
  const src = String(m.scope_source || '').toLowerCase().trim();
  if (src === 'column_header') score += 20;
  else if (src === 'statement_header') score += 16;
  else if (src === 'group_continuation_backfill' || src === 'statement_footer') score += 10;
  score += (Number(m.period_info?.specificity) || 0) * 3;
  if (m.page !== null && m.page !== undefined) score += 2;
  score += (Number(m.extraction_confidence) || 0) * 5;
  return score;
}

// Pick the highest-authority representative when duplicate aliases or date-labelled duplicates map
// to the same (canonical_metric, canonical_period_id, reporting_scope). Preserves all original names,
// superseded candidate details & source refs! Differing values are STILL flagged has_duplicate_conflict
// so comparisons never silently average or discard conflicting figures.
function deduplicateMetrics(metrics) {
  const groups = new Map();
  const invalidPeriodMetrics = [];
  const mergedAliases = [];

  for (const m of metrics) {
    if (!m.period_info.valid) {
      invalidPeriodMetrics.push(m);
      continue;
    }
    const key = `${m.canonical_metric}|${m.period_info.canonical_id}|${m.reporting_scope}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }

  const deduped = [];
  for (const list of groups.values()) {
    const scored = [...list].sort((a, b) => rankComparisonCandidate(b) - rankComparisonCandidate(a));

    const primary = scored[0];
    const distinctOriginalNames = [...new Set(list.map((item) => item.original_metric_name))];
    const distinctRawPeriods = [...new Set(list.map((item) => item.raw_period).filter(Boolean))];
    const sourceRefs = list.map(buildSourceRef);
    const supersededCandidates = scored.slice(1).map((item) => ({
      original_metric_name: item.original_metric_name,
      value: item.original_value ?? item.value,
      currency: item.currency || '',
      unit: item.unit || '',
      page: item.page ?? null,
      sheet: item.sheet ?? null,
      statement_type: item.statement_type || 'unspecified',
      source_kind: item.source_kind || (item.derived ? 'derived' : 'extracted'),
      derived: Boolean(item.derived),
      authority_score: item.authority_score ?? null,
      validation_status: item.validation_status || null,
      scope_source: item.scope_source || null,
      rank_score: round2(rankComparisonCandidate(item)),
    }));

    if (list.length > 1) {
      mergedAliases.push({
        canonical_metric: primary.canonical_metric,
        period_id: primary.period_info.canonical_id,
        display_period: primary.period_info.display_label,
        reporting_scope: primary.reporting_scope,
        merged_count: list.length,
        original_metric_names: distinctOriginalNames,
        raw_period_labels: distinctRawPeriods,
        values: [...new Set(list.map((item) => Number(item.value)).filter(Number.isFinite))],
      });
    }

    // Track if conflicting numeric values existed across duplicates in the exact same canonical bucket
    const normValues = list
      .filter((item) => Number.isFinite(Number(item.value)))
      .map((item) => round2(Number(item.value) * unitInfo(item.canonical_metric, item.unit, item.currency).factor));
    const hasConflict = new Set(normValues).size > 1;
    const conflictingValues = hasConflict
      ? list.map((item) => ({
          value: item.original_value ?? item.value,
          currency: item.currency || '',
          unit: item.unit || '',
          page: item.page ?? null,
          sheet: item.sheet ?? null,
          source: item.source || '',
          statement_type: item.statement_type || 'unspecified',
          source_kind: item.source_kind || (item.derived ? 'derived' : 'extracted'),
        }))
      : null;

    deduped.push({
      ...primary,
      authority_rank_score: round2(rankComparisonCandidate(primary)),
      original_metric_names: distinctOriginalNames,
      raw_period_labels: distinctRawPeriods,
      source_references: sourceRefs,
      superseded_candidates: supersededCandidates,
      alias_merged: distinctOriginalNames.length > 1 || distinctRawPeriods.length > 1,
      has_duplicate_conflict: hasConflict,
      conflicting_values: conflictingValues,
    });
  }

  // Conditionally merge pairs like operating_revenue + revenue when values, period, scope, unit & currency agree
  const byBucket = new Map();
  for (const m of deduped) {
    const bucketKey = `${m.period_info.canonical_id}|${m.reporting_scope}`;
    if (!byBucket.has(bucketKey)) byBucket.set(bucketKey, []);
    byBucket.get(bucketKey).push(m);
  }

  const dropped = new Set();
  for (const bucket of byBucket.values()) {
    for (const [primaryName, aliasName] of CONDITIONAL_EQUIVALENCE_PAIRS) {
      const p = bucket.find((m) => m.canonical_metric === primaryName);
      const a = bucket.find((m) => m.canonical_metric === aliasName);
      if (!p || !a || dropped.has(a)) continue;
      const pUnit = unitInfo(p.canonical_metric, p.unit, p.currency);
      const aUnit = unitInfo(a.canonical_metric, a.unit, a.currency);
      if (pUnit.canonical !== aUnit.canonical) continue;
      const pv = Number(p.value) * pUnit.factor;
      const av = Number(a.value) * aUnit.factor;
      if (Number.isFinite(pv) && Number.isFinite(av) && Math.abs(pv - av) < 1e-6) {
        p.original_metric_names = [...new Set([...(p.original_metric_names || [p.original_metric_name]), ...(a.original_metric_names || [a.original_metric_name])])];
        p.source_references = [...(p.source_references || []), ...(a.source_references || [])];
        p.raw_period_labels = [...new Set([...(p.raw_period_labels || []), ...(a.raw_period_labels || [])])];
        p.alias_merged = true;
        dropped.add(a);
        mergedAliases.push({
          canonical_metric: p.canonical_metric,
          period_id: p.period_info.canonical_id,
          display_period: p.period_info.display_label,
          reporting_scope: p.reporting_scope,
          merged_count: 2,
          original_metric_names: p.original_metric_names,
          raw_period_labels: p.raw_period_labels,
          values: [Number(p.value)],
          note: 'Merged identical value alias with matching scope, period, and unit.',
        });
      }
    }
  }

  return {
    metrics: deduped.filter((m) => !dropped.has(m)),
    invalidPeriodMetrics,
    mergedAliases,
  };
}

const EXPLICIT_REJECTED_STATUSES = new Set([
  'rejected',
  'unverified',
  'needs_review',
  'review_required',
  'failed',
  'error',
]);

const MAJOR_SCALE_METRICS = new Set([
  'operating_revenue',
  'revenue',
  'total_assets',
  'total_liabilities',
  'shareholders_equity',
]);

export function checkMajorSwingImplausibility(metricName, lNorm, rNorm) {
  const name = String(metricName || '').toLowerCase();
  if (!MAJOR_SCALE_METRICS.has(name)) return { implausible: false };
  if (!Number.isFinite(lNorm) || !Number.isFinite(rNorm) || lNorm <= 0 || rNorm < 0) {
    return { implausible: false };
  }
  const pctChange = ((rNorm - lNorm) / Math.abs(lNorm)) * 100;
  if (lNorm >= 1e7 && pctChange < -85) {
    return {
      implausible: true,
      pct_change: round2(pctChange),
      reason: `Implausible single-year decline (${round2(pctChange)}%) for ${name.replace(/_/g, ' ')} — likely conflicting extraction, footnote value, scale mismatch, or wrong column.`,
    };
  }
  if (lNorm >= 1e7 && rNorm / lNorm > 10) {
    return {
      implausible: true,
      pct_change: round2(pctChange),
      reason: `Implausible single-year jump (${round2(rNorm / lNorm)}x / +${round2(pctChange)}%) for ${name.replace(/_/g, ' ')} — likely conflicting extraction, scale mismatch, or wrong column.`,
    };
  }
  return { implausible: false };
}

function checkPairCompatibility(left, right, { allowUnknownScope = false } = {}) {
  if (!left || !right) {
    return { ok: false, reason_code: 'missing_value', reason: 'Value not available for both selected reporting periods.' };
  }
  if (!left.period_info?.valid || !right.period_info?.valid) {
    return { ok: false, reason_code: 'invalid_period', reason: 'One or both records have invalid or malformed reporting periods.' };
  }
  if (left.has_duplicate_conflict || right.has_duplicate_conflict) {
    const side = left.has_duplicate_conflict ? left : right;
    const vals = (side.conflicting_values || [])
      .map((c) => `${c.value}${c.currency ? ` ${c.currency}` : ''}${c.unit ? ` ${c.unit}` : ''}${c.page ? ` (p.${c.page})` : ''}`)
      .slice(0, 4)
      .join(' vs ');
    return {
      ok: false,
      reason_code: 'conflicting_values',
      reason: `Conflicting values found for ${side.canonical_metric.replace(/_/g, ' ')} in ${side.period} (${side.reporting_scope})${vals ? `: ${vals}` : ''}. Excluded rather than guessing or averaging.`,
    };
  }
  const lStatus = String(left.validation_status || '').toLowerCase().trim();
  const rStatus = String(right.validation_status || '').toLowerCase().trim();
  if (EXPLICIT_REJECTED_STATUSES.has(lStatus) || EXPLICIT_REJECTED_STATUSES.has(rStatus)) {
    const bad = EXPLICIT_REJECTED_STATUSES.has(lStatus) ? left : right;
    return {
      ok: false,
      reason_code: 'unverified_record',
      reason: `Excluded unverified record for ${bad.canonical_metric.replace(/_/g, ' ')} in ${bad.period} (status: ${bad.validation_status}).`,
    };
  }
  if (left.footnote_contaminated || right.footnote_contaminated) {
    return {
      ok: false,
      reason_code: 'footnote_contaminated',
      reason: 'Excluded record contaminated by a footnote or page reference.',
    };
  }
  if (left.unit_ambiguous || right.unit_ambiguous) {
    return {
      ok: false,
      reason_code: 'ambiguous_unit',
      reason: 'Excluded record with ambiguous or unverified unit scale.',
    };
  }
  if (left.canonical_metric !== right.canonical_metric) {
    return { ok: false, reason_code: 'metric_mismatch', reason: `Different canonical metrics (${left.canonical_metric} vs ${right.canonical_metric}).` };
  }
  if (left.period_info.frequency !== right.period_info.frequency) {
    return {
      ok: false,
      reason_code: 'frequency_mismatch',
      reason: `Cannot compare ${left.period_info.frequency} period (${left.raw_period}) with ${right.period_info.frequency} period (${right.raw_period}).`,
    };
  }
  if (left.period_info.canonical_id === right.period_info.canonical_id) {
    return {
      ok: false,
      reason_code: 'same_reporting_period',
      reason: `"${left.raw_period}" and "${right.raw_period}" resolve to the same reporting period (${left.period_info.display_label}).`,
    };
  }
  if (left.reporting_scope !== right.reporting_scope) {
    return {
      ok: false,
      reason_code: 'scope_mismatch',
      reason: `Reporting scope mismatch (${left.reporting_scope} vs ${right.reporting_scope}). Consolidated and standalone figures cannot be mixed.`,
    };
  }
  if (left.reporting_scope === 'unknown' && !allowUnknownScope) {
    return {
      ok: false,
      reason_code: 'unknown_scope',
      reason: 'Reporting scope is unknown. Unknown scope is excluded from default comparisons unless explicitly selected for review.',
    };
  }
  if (
    left.statement_type !== 'unspecified' &&
    right.statement_type !== 'unspecified' &&
    left.statement_type !== right.statement_type
  ) {
    return {
      ok: false,
      reason_code: 'statement_mismatch',
      reason: `Incompatible source statement classifications (${left.statement_type} vs ${right.statement_type}).`,
    };
  }

  const lv = Number(left.value);
  const rv = Number(right.value);
  if (!Number.isFinite(lv) || !Number.isFinite(rv)) {
    return { ok: false, reason_code: 'missing_value', reason: 'Non-numeric or missing financial value.' };
  }

  const lUnit = unitInfo(left.canonical_metric, left.unit, left.currency);
  const rUnit = unitInfo(right.canonical_metric, right.unit, right.currency);
  if (lUnit.canonical === 'money:UNKNOWN' || rUnit.canonical === 'money:UNKNOWN') {
    if (left.currency !== right.currency || lUnit.canonical !== rUnit.canonical) {
      return { ok: false, reason_code: 'currency_mismatch', reason: `Currency missing or inconsistent (${left.currency || 'unknown'} vs ${right.currency || 'unknown'}).` };
    }
  }
  if (lUnit.canonical !== rUnit.canonical) {
    return {
      ok: false,
      reason_code: 'unit_mismatch',
      reason: `Incompatible currency or unit (${left.currency} ${left.unit} vs ${right.currency} ${right.unit}).`,
    };
  }

  const lNorm = lv * lUnit.factor;
  const rNorm = rv * rUnit.factor;
  const swing = checkMajorSwingImplausibility(left.canonical_metric, lNorm, rNorm);
  if (swing.implausible) {
    return {
      ok: false,
      reason_code: 'implausible_magnitude_swing',
      reason: `${swing.reason} (${left.period}: ${left.original_value ?? left.value} ${left.currency} ${left.unit}${left.page ? ` p.${left.page}` : ''} vs ${right.period}: ${right.original_value ?? right.value} ${right.currency} ${right.unit}${right.page ? ` p.${right.page}` : ''}).`,
    };
  }

  return { ok: true, lUnit, rUnit };
}

function buildCalculationFormula(lNorm, rNorm, absChange, pctChange, unitLabel) {
  const fmt = (n) => Number.isFinite(n) ? Number(n.toFixed(2)).toString() : String(n);
  if (lNorm === 0) {
    return `Abs = ${fmt(rNorm)} - 0 = ${fmt(absChange)} ${unitLabel || ''}; % change undefined (previous value is 0)`.trim();
  }
  return `((${fmt(rNorm)} - ${fmt(lNorm)}) / |${fmt(lNorm)}|) × 100 = ${pctChange}%`;
}

function buildPeriodRegistry(metrics, { frequencyFilter = null } = {}) {
  const map = new Map();
  for (const m of metrics) {
    if (!m.period_info?.valid) continue;
    if (frequencyFilter && m.period_info.frequency !== frequencyFilter) continue;
    const p = m.period_info;
    if (!map.has(p.canonical_id)) {
      map.set(p.canonical_id, {
        ...p,
        aliases: new Set([m.raw_period || p.display_label]),
        scopes: new Set([m.reporting_scope]),
      });
    } else {
      const entry = map.get(p.canonical_id);
      if (m.raw_period) entry.aliases.add(m.raw_period);
      entry.scopes.add(m.reporting_scope);
    }
  }
  return [...map.values()]
    .sort(comparePeriodIdentities)
    .map((entry) => ({
      canonical_id: entry.canonical_id,
      display_label: entry.display_label,
      fiscal_year: entry.fiscal_year,
      subperiod: entry.subperiod,
      frequency: entry.frequency,
      start_date: entry.start_date,
      end_date: entry.end_date,
      aliases: [...entry.aliases],
      scopes: [...entry.scopes].sort(),
    }));
}

function countComparablePairs(metrics, idA, idB, scopeFilter, allowUnknownScope = false) {
  const subset = scopeFilter ? metrics.filter((m) => m.reporting_scope === scopeFilter) : metrics;
  const keys = new Set(subset.map((m) => `${m.canonical_metric}|${m.reporting_scope}`));
  let count = 0;
  for (const key of keys) {
    const [metric, scope] = key.split('|');
    const l = subset.find((m) => m.canonical_metric === metric && m.reporting_scope === scope && m.period_info.canonical_id === idA);
    const r = subset.find((m) => m.canonical_metric === metric && m.reporting_scope === scope && m.period_info.canonical_id === idB);
    if (checkPairCompatibility(l, r, { allowUnknownScope }).ok) count++;
  }
  return count;
}

export function compareLatestYears(execution, options = {}) {
  const rawMetrics = gatherMetrics(execution);
  const { metrics: allMetrics, invalidPeriodMetrics, mergedAliases } = deduplicateMetrics(rawMetrics);

  // Build rejected period diagnostics (malformed, footnote/page refs, arbitrary dates)
  const rejectedPeriodsMap = new Map();
  for (const m of invalidPeriodMetrics) {
    const key = m.raw_period || '(empty)';
    if (!rejectedPeriodsMap.has(key)) {
      rejectedPeriodsMap.set(key, {
        raw_period: key,
        reason: m.period_info.reason,
        metric_count: 1,
      });
    } else {
      rejectedPeriodsMap.get(key).metric_count += 1;
    }
  }
  const rejectedPeriods = [...rejectedPeriodsMap.values()];

  const allScopes = [...new Set(allMetrics.map((m) => m.reporting_scope).filter(Boolean))].sort();
  const explicitScopes = allScopes.filter((s) => s === 'consolidated' || s === 'standalone');
  const hasUnknownScope = allScopes.includes('unknown');
  const unknownScopeCount = allMetrics.filter((m) => m.reporting_scope === 'unknown').length;

  // Determine requested scope (never silently coerce 'unknown' to 'consolidated')
  const requestedScopeRaw = options.scope ? String(options.scope).toLowerCase().trim() : null;
  const requestedScope = requestedScopeRaw && allScopes.includes(requestedScopeRaw) ? requestedScopeRaw : null;
  const allowUnknownScope = requestedScope === 'unknown';

  // Annual periods registry (default comparison operates on valid annual periods only)
  const annualPeriods = buildPeriodRegistry(allMetrics, { frequencyFilter: 'annual' });
  const allValidPeriods = buildPeriodRegistry(allMetrics);

  const companyName =
    execution?.document_metadata?.company_name ||
    execution?.document_metadata?.company ||
    execution?.company_name ||
    execution?.filename ||
    'Uploaded document';

  const scopeWarnings = [];
  if (explicitScopes.length > 1) {
    scopeWarnings.push('This document contains both consolidated and standalone statements. Select one scope at a time so parent+subsidiary and parent-only figures are never mixed.');
  }
  if (hasUnknownScope && !allowUnknownScope) {
    scopeWarnings.push(`${unknownScopeCount} metric(s) have an unknown reporting scope and were excluded from automatic comparison. Review source statements or select "unknown" explicitly for manual review.`);
  }

  const scopeExplanation = explicitScopes.length > 1
    ? 'Consolidated statements include the parent company and all subsidiaries; standalone statements cover only the parent entity. MarketPulse strictly separates both bases and excludes unknown scope unless explicitly reviewed.'
    : explicitScopes.length === 1
      ? `Explicit reporting basis detected: ${explicitScopes[0]} (${explicitScopes[0] === 'consolidated' ? 'parent + subsidiaries' : 'parent entity only'}). Unknown-scope records are never treated as ${explicitScopes[0]}.`
      : hasUnknownScope
        ? 'No explicit consolidated or standalone scope was verified. Unknown scope is excluded by default rather than assumed consolidated.'
        : 'No verified reporting scope was detected.';

  // Search candidate annual comparable period pairs in explicit scopes only (unless analyst requested unknown)
  const scopesToSearch = requestedScope
    ? [requestedScope]
    : [...explicitScopes].sort((a, b) => (a === 'consolidated' ? -1 : b === 'consolidated' ? 1 : a.localeCompare(b)));

  const periodPairs = [];
  for (const sc of scopesToSearch) {
    const scAnnual = buildPeriodRegistry(
      allMetrics.filter((m) => m.reporting_scope === sc),
      { frequencyFilter: 'annual' }
    );
    for (let i = scAnnual.length - 1; i >= 1; i--) {
      for (let j = i - 1; j >= 0; j--) {
        const prev = scAnnual[j];
        const curr = scAnnual[i];
        if (prev.canonical_id === curr.canonical_id) continue;
        const overlap = countComparablePairs(allMetrics, prev.canonical_id, curr.canonical_id, sc, allowUnknownScope);
        if (overlap > 0) {
          periodPairs.push({
            previous_period: prev.display_label,
            current_period: curr.display_label,
            previous_period_id: prev.canonical_id,
            current_period_id: curr.canonical_id,
            reporting_scope: sc,
            frequency: 'annual',
            comparable_count: overlap,
          });
        }
      }
    }
  }

  // Sort pairs: prefer consolidated scope when no explicit scope requested, then latest end_date/fiscal_year, then overlap
  const scopeRank = (sc) => (sc === 'consolidated' ? 0 : sc === 'standalone' ? 1 : 2);
  periodPairs.sort((a, b) => {
    if (!requestedScope) {
      const scCmp = scopeRank(a.reporting_scope) - scopeRank(b.reporting_scope);
      if (scCmp !== 0) return scCmp;
    }
    const pa = annualPeriods.find((p) => p.canonical_id === a.current_period_id);
    const pb = annualPeriods.find((p) => p.canonical_id === b.current_period_id);
    const currCmp = pa && pb ? comparePeriodIdentities(pb, pa) : 0;
    if (currCmp !== 0) return currCmp;
    const prevA = annualPeriods.find((p) => p.canonical_id === a.previous_period_id);
    const prevB = annualPeriods.find((p) => p.canonical_id === b.previous_period_id);
    const prevCmp = prevA && prevB ? comparePeriodIdentities(prevB, prevA) : 0;
    if (prevCmp !== 0) return prevCmp;
    return b.comparable_count - a.comparable_count;
  });

  // Resolve requested periods (accept canonical_id OR raw/display labels)
  const reqPrevRaw = options.previousPeriod ? String(options.previousPeriod).trim() : null;
  const reqCurrRaw = options.currentPeriod ? String(options.currentPeriod).trim() : null;
  const findPeriodByInput = (input) => {
    if (!input) return null;
    const byId = allValidPeriods.find((p) => p.canonical_id === input || p.display_label.toLowerCase() === input.toLowerCase());
    if (byId) return byId;
    const resolved = resolveReportingPeriod(input);
    if (!resolved.valid) return resolved;
    return allValidPeriods.find((p) => p.canonical_id === resolved.canonical_id) || resolved;
  };

  let prevIdentity = reqPrevRaw ? findPeriodByInput(reqPrevRaw) : null;
  let currIdentity = reqCurrRaw ? findPeriodByInput(reqCurrRaw) : null;
  let selectedScope = requestedScope;

  if (!prevIdentity || !currIdentity) {
    if (periodPairs.length) {
      const best = periodPairs[0];
      prevIdentity = annualPeriods.find((p) => p.canonical_id === best.previous_period_id) || null;
      currIdentity = annualPeriods.find((p) => p.canonical_id === best.current_period_id) || null;
      if (!selectedScope) selectedScope = best.reporting_scope;
    } else if (annualPeriods.length >= 2) {
      prevIdentity = annualPeriods[annualPeriods.length - 2];
      currIdentity = annualPeriods[annualPeriods.length - 1];
      if (!selectedScope) selectedScope = scopesToSearch[0] || null;
    } else if (annualPeriods.length === 1) {
      prevIdentity = annualPeriods[0];
      currIdentity = null;
      if (!selectedScope) selectedScope = scopesToSearch[0] || null;
    }
  } else if (!selectedScope && prevIdentity.canonical_id && currIdentity.canonical_id) {
    const matchPair = periodPairs.find(
      (p) => p.previous_period_id === prevIdentity.canonical_id && p.current_period_id === currIdentity.canonical_id
    );
    selectedScope = matchPair?.reporting_scope || scopesToSearch[0] || null;
  }

  // Handle selector-level NOT_COMPARABLE cases (invalid, same period, frequency mismatch, missing explicit scope, <2 annual periods)
  const buildNotComparableResponse = (reasonCode, reasonText) => ({
    status: 'NOT_COMPARABLE',
    company_name: companyName,
    filename: execution?.filename || 'Uploaded document',
    previous_period: prevIdentity?.display_label || reqPrevRaw || null,
    current_period:
      currIdentity?.display_label && currIdentity?.canonical_id !== prevIdentity?.canonical_id
        ? currIdentity.display_label
        : (reqCurrRaw && (!prevIdentity || reqCurrRaw !== reqPrevRaw) ? reqCurrRaw : null),
    previous_period_identity: prevIdentity && prevIdentity.canonical_id ? prevIdentity : null,
    current_period_identity: currIdentity && currIdentity.canonical_id ? currIdentity : null,
    selected_scope: selectedScope || null,
    available_periods: annualPeriods.map((p) => p.display_label),
    available_period_details: annualPeriods,
    available_scopes: explicitScopes,
    has_unknown_scope: hasUnknownScope,
    excluded_unknown_scope_count: unknownScopeCount,
    rejected_periods: rejectedPeriods,
    merged_aliases: mergedAliases,
    period_pairs: periodPairs.slice(0, 12),
    scope_warnings: scopeWarnings,
    scope_explanation: scopeExplanation,
    comparisons: [],
    core_metric_coverage: CORE_YOY_GROUPS.map((g) => ({
      key: g.key,
      label: g.label,
      available: false,
      status: 'NOT_COMPARABLE',
      reason: reasonText,
    })),
    excluded_metrics: [
      {
        metric: null,
        status: 'NOT_COMPARABLE',
        reason_code: reasonCode,
        reason: reasonText,
      },
    ],
    scopes: [],
    insights: [],
    summary_text: reasonText,
  });

  if (reqPrevRaw && prevIdentity && !prevIdentity.canonical_id) {
    return buildNotComparableResponse('invalid_period', `Previous period "${reqPrevRaw}" is not a valid reporting period (${prevIdentity.reason}).`);
  }
  if (reqCurrRaw && currIdentity && !currIdentity.canonical_id) {
    return buildNotComparableResponse('invalid_period', `Current period "${reqCurrRaw}" is not a valid reporting period (${currIdentity.reason}).`);
  }
  if (prevIdentity && currIdentity && prevIdentity.canonical_id === currIdentity.canonical_id) {
    return buildNotComparableResponse(
      'same_reporting_period',
      `Selected labels "${reqPrevRaw || prevIdentity.display_label}" and "${reqCurrRaw || currIdentity.display_label}" resolve to the same underlying fiscal reporting period (${prevIdentity.display_label}). Please select two distinct annual periods.`
    );
  }
  if (prevIdentity && currIdentity && prevIdentity.frequency !== currIdentity.frequency) {
    return buildNotComparableResponse(
      'frequency_mismatch',
      `Cannot compare a ${prevIdentity.frequency} period (${prevIdentity.display_label}) against a ${currIdentity.frequency} period (${currIdentity.display_label}).`
    );
  }
  if (!selectedScope && explicitScopes.length === 0) {
    return buildNotComparableResponse(
      'unknown_scope',
      'No verified consolidated or standalone reporting scope was identified. Unknown scope is excluded from automatic comparison—explicitly select "unknown" scope if analyst review is intended.'
    );
  }
  if (!prevIdentity || !currIdentity || annualPeriods.length < 2) {
    return buildNotComparableResponse(
      'insufficient_periods',
      annualPeriods.length < 2
        ? 'At least two genuinely distinct valid annual reporting periods are required for Year-over-Year comparison. No values were fabricated.'
        : 'Please select two distinct valid annual reporting periods to compare.'
    );
  }

  // Ensure earlier period is always left when auto-selected
  if (!reqPrevRaw && !reqCurrRaw && comparePeriodIdentities(prevIdentity, currIdentity) > 0) {
    const tmp = prevIdentity;
    prevIdentity = currIdentity;
    currIdentity = tmp;
  }

  const previousPeriod = prevIdentity.display_label;
  const currentPeriod = currIdentity.display_label;
  const prevId = prevIdentity.canonical_id;
  const currId = currIdentity.canonical_id;

  const scopedMetrics = selectedScope ? allMetrics.filter((m) => m.reporting_scope === selectedScope) : allMetrics;

  // Detect scope conflicts across the two chosen periods
  const prevScopes = [...new Set(allMetrics.filter((m) => m.period_info.canonical_id === prevId).map((m) => m.reporting_scope))];
  const currScopes = [...new Set(allMetrics.filter((m) => m.period_info.canonical_id === currId).map((m) => m.reporting_scope))];
  if (prevScopes.length && currScopes.length && !prevScopes.some((s) => currScopes.includes(s))) {
    scopeWarnings.push(`Scope mismatch detected: ${previousPeriod} only has ${prevScopes.join('/')} data while ${currentPeriod} only has ${currScopes.join('/')} data. Consolidated and standalone statements cannot be mixed.`);
  }

  const comparisons = [];
  const excluded = [];
  const scopeCounts = new Map();
  const metricKeys = new Set(scopedMetrics.map((m) => `${m.canonical_metric}|${m.reporting_scope}`));

  // Track excluded invalid periods / unknown scope records clearly
  for (const r of rejectedPeriods) {
    excluded.push({
      metric: 'Reporting period filter',
      reporting_scope: null,
      status: 'NOT_COMPARABLE',
      reason_code: 'invalid_period',
      reason: `Excluded period "${r.raw_period}" (${r.metric_count} record(s)): ${r.reason}`,
    });
  }
  if (hasUnknownScope && !allowUnknownScope) {
    excluded.push({
      metric: 'Unknown reporting scope',
      reporting_scope: 'unknown',
      status: 'NOT_COMPARABLE',
      reason_code: 'unknown_scope',
      reason: `${unknownScopeCount} record(s) with unknown reporting scope were excluded (never assumed consolidated).`,
    });
  }

  for (const key of metricKeys) {
    const [metric, scope] = key.split('|');
    const left = scopedMetrics.find((m) => m.canonical_metric === metric && m.reporting_scope === scope && m.period_info.canonical_id === prevId);
    const right = scopedMetrics.find((m) => m.canonical_metric === metric && m.reporting_scope === scope && m.period_info.canonical_id === currId);
    const compat = checkPairCompatibility(left, right, { allowUnknownScope });
    if (!compat.ok) {
      excluded.push({
        metric,
        canonical_metric: metric,
        original_metric_name: left?.original_metric_name || right?.original_metric_name || metric,
        reporting_scope: scope,
        status: 'NOT_COMPARABLE',
        reason_code: compat.reason_code,
        reason: compat.reason,
      });
      continue;
    }

    const { lUnit, rUnit } = compat;
    const lNorm = Number(left.value) * lUnit.factor;
    const rNorm = Number(right.value) * rUnit.factor;
    const unitNormalized = lUnit.factor !== rUnit.factor;
    const absChange = unitNormalized ? round2(rNorm - lNorm) : round2(Number(right.value) - Number(left.value));
    const absChangeBase = round2(rNorm - lNorm);
    const pctChange = lNorm !== 0 ? round2(((rNorm - lNorm) / Math.abs(lNorm)) * 100) : null;
    const direction = absChangeBase > 0 ? 'increased' : absChangeBase < 0 ? 'decreased' : 'unchanged';
    const calcUnit = unitNormalized
      ? (lUnit.canonical.startsWith('money:') ? (left.currency || lUnit.baseUnit) : lUnit.baseUnit)
      : (left.unit || right.unit || lUnit.baseUnit);

    const calcFormula = unitNormalized
      ? buildCalculationFormula(lNorm, rNorm, absChangeBase, pctChange, calcUnit)
      : buildCalculationFormula(Number(left.value), Number(right.value), absChange, pctChange, calcUnit);

    const mergedNames = [
      ...new Set([
        ...(left.original_metric_names || [left.original_metric_name]),
        ...(right.original_metric_names || [right.original_metric_name]),
      ]),
    ];

    const validationStatus =
      left.has_duplicate_conflict || right.has_duplicate_conflict
        ? 'review_required'
        : lNorm === 0
          ? 'zero_base_denominator'
          : unitNormalized
            ? 'normalized'
            : 'validated';

    comparisons.push({
      metric,
      canonical_metric: metric,
      original_metric_name: mergedNames[0] || metric,
      original_metric_names: mergedNames,
      reporting_scope: scope,
      frequency: prevIdentity.frequency,
      statement_type: left.statement_type !== 'unspecified' ? left.statement_type : right.statement_type,
      currency: left.currency || right.currency || '',
      unit: unitNormalized ? calcUnit : (left.unit || right.unit || ''),
      canonical_unit: lUnit.canonical,
      unit_normalized: unitNormalized,
      calculation_unit: calcUnit,
      calculation_formula: calcFormula,
      validation_status: validationStatus,
      derived_comparison: Boolean(left.derived || right.derived),
      left: {
        ...left,
        label: previousPeriod,
        canonical_period_id: prevId,
        display_period: previousPeriod,
        start_date: prevIdentity.start_date,
        end_date: prevIdentity.end_date,
        normalized_value: lNorm,
        source_references: left.source_references || [buildSourceRef(left)],
      },
      right: {
        ...right,
        label: currentPeriod,
        canonical_period_id: currId,
        display_period: currentPeriod,
        start_date: currIdentity.start_date,
        end_date: currIdentity.end_date,
        normalized_value: rNorm,
        source_references: right.source_references || [buildSourceRef(right)],
      },
      absolute_change: absChange,
      absolute_change_base: absChangeBase,
      percentage_change: pctChange,
      direction,
      status: unitNormalized ? 'normalized' : 'comparable',
    });
    scopeCounts.set(scope, (scopeCounts.get(scope) || 0) + 1);
  }

  const coreMetricCoverage = CORE_YOY_GROUPS.map((g) => {
    const matched = comparisons.find((r) => g.names.includes(r.canonical_metric));
    return matched
      ? { key: g.key, label: g.label, available: true, status: matched.status, metric: matched.canonical_metric, comparison: matched }
      : { key: g.key, label: g.label, available: false, status: 'NOT_COMPARABLE', reason: `Not available for both ${previousPeriod} and ${currentPeriod} (${selectedScope} scope).` };
  });

  const priorityOrder = CORE_YOY_GROUPS.flatMap((g) => g.names);
  comparisons.sort((a, b) => {
    const ia = priorityOrder.indexOf(a.canonical_metric);
    const ib = priorityOrder.indexOf(b.canonical_metric);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.canonical_metric.localeCompare(b.canonical_metric);
  });

  return {
    status: comparisons.length ? 'success' : 'NOT_COMPARABLE',
    company_name: companyName,
    filename: execution?.filename || 'Uploaded document',
    previous_period: previousPeriod,
    current_period: currentPeriod,
    previous_period_identity: prevIdentity,
    current_period_identity: currIdentity,
    selected_scope: selectedScope,
    available_periods: annualPeriods.map((p) => p.display_label),
    available_period_details: annualPeriods,
    available_scopes: explicitScopes,
    has_unknown_scope: hasUnknownScope,
    excluded_unknown_scope_count: unknownScopeCount,
    rejected_periods: rejectedPeriods,
    merged_aliases: mergedAliases,
    period_pairs: periodPairs.slice(0, 12),
    scope_warnings: scopeWarnings,
    scope_explanation: scopeExplanation,
    comparisons,
    core_metric_coverage: coreMetricCoverage,
    excluded_metrics: excluded,
    scopes: [...scopeCounts.entries()].map(([reporting_scope, comparison_count]) => ({
      reporting_scope,
      comparison_count,
    })),
    insights: comparisons.slice(0, 6).map((row) => ({
      finding: `${row.canonical_metric.replace(/_/g, ' ')} ${row.direction} from ${row.left.value} ${row.left.unit || ''} to ${row.right.value} ${row.right.unit || ''} (${row.percentage_change === null ? '% change unavailable' : `${row.percentage_change}%`}).`,
    })),
    summary_text: comparisons.length
      ? `Compared ${comparisons.length} validated, canonicalized metric(s) for ${companyName} between ${previousPeriod} and ${currentPeriod} (${selectedScope} scope).`
      : `NOT_COMPARABLE: No compatible metrics found between ${previousPeriod} and ${currentPeriod} (${selectedScope} scope).`,
  };
}

export function compareFinancialResults({ mode, left, right, period, previousPeriod, currentPeriod, scope }) {
  const leftDedup = deduplicateMetrics(gatherMetrics(left.result));
  const rightDedup = deduplicateMetrics(gatherMetrics((right || left).result));
  const leftAll = leftDedup.metrics;
  const rightAll = rightDedup.metrics;

  const requestedScope = scope ? String(scope).toLowerCase().trim() : null;
  const allowUnknownScope = requestedScope === 'unknown';
  const leftMetrics = leftAll.filter((m) => !requestedScope || m.reporting_scope === requestedScope);
  const rightMetrics = rightAll.filter((m) => !requestedScope || m.reporting_scope === requestedScope);

  const comparisons = [];
  const excluded = [];
  const warnings = [];

  if (!left.identity.human_confirmed || (right && !right.identity.human_confirmed)) {
    warnings.push('Company identity was not confirmed from document metadata; review names carefully.');
  }

  const leftScopes = [...new Set(leftAll.map((m) => m.reporting_scope).filter((s) => s === 'consolidated' || s === 'standalone'))];
  const rightScopes = [...new Set(rightAll.map((m) => m.reporting_scope).filter((s) => s === 'consolidated' || s === 'standalone'))];
  if (requestedScope) {
    if (leftScopes.length && !leftScopes.includes(requestedScope) && !allowUnknownScope) {
      warnings.push(`${left.identity.company_name || left.label} only contains ${leftScopes.join('/')} data; no ${requestedScope} figures available. Do not mix consolidated and standalone statements.`);
    }
    if (right && rightScopes.length && !rightScopes.includes(requestedScope) && !allowUnknownScope) {
      warnings.push(`${right.identity.company_name || right.label} only contains ${rightScopes.join('/')} data; no ${requestedScope} figures available. Do not mix consolidated and standalone statements.`);
    }
  } else if (leftScopes.length && rightScopes.length && !leftScopes.some((s) => rightScopes.includes(s))) {
    warnings.push(`Incompatible reporting scopes detected (${leftScopes.join('/')} vs ${rightScopes.join('/')}). Consolidated and standalone statements cannot be compared directly.`);
  }

  const leftTargetResolved = resolveReportingPeriod(mode === 'companies' ? period : previousPeriod);
  const rightTargetResolved = resolveReportingPeriod(mode === 'companies' ? period : currentPeriod);
  const leftTargetPeriod = leftTargetResolved.valid ? leftTargetResolved.display_label : (mode === 'companies' ? period : previousPeriod);
  const rightTargetPeriod = rightTargetResolved.valid ? rightTargetResolved.display_label : (mode === 'companies' ? period : currentPeriod);

  if (mode === 'periods' && leftTargetResolved.valid && rightTargetResolved.valid && leftTargetResolved.canonical_id === rightTargetResolved.canonical_id) {
    warnings.push(`Selected periods "${previousPeriod}" and "${currentPeriod}" resolve to the same reporting period (${leftTargetResolved.display_label}).`);
    return {
      status: 'NOT_COMPARABLE',
      mode,
      subjects: [
        { company: left.identity.company_name || left.label, label: left.label, period: leftTargetPeriod },
        { company: (right || left).identity.company_name || (right || left).label, label: (right || left).label, period: rightTargetPeriod },
      ],
      summary: { comparable_metrics: 0, excluded_metrics: 1, human_review_metrics: warnings.length, coverage_percent: 0 },
      scope_explanation: 'Consolidated statements include parent and subsidiaries; standalone statements cover only the parent entity. Comparisons strictly separate both scopes.',
      comparisons: [],
      excluded_metrics: [{ metric: null, status: 'NOT_COMPARABLE', reason_code: 'same_reporting_period', reason: 'Cannot compare a reporting period against itself.' }],
      trends: [],
      warnings,
      insights: [],
      disclaimer: 'Deterministic comparison of validated facts only. Currencies are never converted. Not investment advice.',
    };
  }

  const metricNames = new Set([...leftMetrics, ...rightMetrics].map((m) => m.canonical_metric));
  for (const metric of metricNames) {
    const l = leftTargetResolved.valid
      ? leftMetrics.find((m) => m.canonical_metric === metric && m.period_info.canonical_id === leftTargetResolved.canonical_id)
      : null;
    const r = rightTargetResolved.valid
      ? rightMetrics.find((m) => m.canonical_metric === metric && m.period_info.canonical_id === rightTargetResolved.canonical_id)
      : null;

    if (!l || !r) {
      excluded.push({
        metric,
        status: 'NOT_COMPARABLE',
        reason_code: 'missing_value',
        reason: `Metric not available for both selected subjects/periods (${leftTargetPeriod} vs ${rightTargetPeriod}).`,
      });
      continue;
    }

    // For peer comparisons (mode === 'companies'), same reporting period is expected — check scope, freq, currency, unit & statement
    let lUnit;
    let rUnit;
    if (mode === 'companies') {
      if (l.has_duplicate_conflict || r.has_duplicate_conflict) {
        const side = l.has_duplicate_conflict ? l : r;
        excluded.push({
          metric,
          status: 'NOT_COMPARABLE',
          reason_code: 'conflicting_values',
          reason: `Conflicting duplicate values found for ${side.canonical_metric.replace(/_/g, ' ')} in ${side.period} (${side.reporting_scope}). Excluded rather than guessing or averaging.`,
        });
        continue;
      }
      const lStatus = String(l.validation_status || '').toLowerCase().trim();
      const rStatus = String(r.validation_status || '').toLowerCase().trim();
      if (EXPLICIT_REJECTED_STATUSES.has(lStatus) || EXPLICIT_REJECTED_STATUSES.has(rStatus)) {
        const bad = EXPLICIT_REJECTED_STATUSES.has(lStatus) ? l : r;
        excluded.push({
          metric,
          status: 'NOT_COMPARABLE',
          reason_code: 'unverified_record',
          reason: `Excluded unverified record for ${bad.canonical_metric.replace(/_/g, ' ')} in ${bad.period} (status: ${bad.validation_status}).`,
        });
        continue;
      }
      if (l.footnote_contaminated || r.footnote_contaminated) {
        excluded.push({
          metric,
          status: 'NOT_COMPARABLE',
          reason_code: 'footnote_contaminated',
          reason: 'Excluded record contaminated by a footnote or page reference.',
        });
        continue;
      }
      if (l.unit_ambiguous || r.unit_ambiguous) {
        excluded.push({
          metric,
          status: 'NOT_COMPARABLE',
          reason_code: 'ambiguous_unit',
          reason: 'Excluded record with ambiguous or unverified unit scale.',
        });
        continue;
      }
      if (l.reporting_scope !== r.reporting_scope) {
        excluded.push({ metric, status: 'NOT_COMPARABLE', reason_code: 'scope_mismatch', reason: `Reporting scope mismatch (${l.reporting_scope} vs ${r.reporting_scope}).` });
        continue;
      }
      if (l.reporting_scope === 'unknown' && !allowUnknownScope) {
        excluded.push({ metric, status: 'NOT_COMPARABLE', reason_code: 'unknown_scope', reason: 'Unknown reporting scope is excluded unless explicitly reviewed.' });
        continue;
      }
      if (l.period_info.frequency !== r.period_info.frequency) {
        excluded.push({ metric, status: 'NOT_COMPARABLE', reason_code: 'frequency_mismatch', reason: `Frequency mismatch (${l.period_info.frequency} vs ${r.period_info.frequency}).` });
        continue;
      }
      if (
        l.statement_type !== 'unspecified' &&
        r.statement_type !== 'unspecified' &&
        l.statement_type !== r.statement_type
      ) {
        excluded.push({
          metric,
          status: 'NOT_COMPARABLE',
          reason_code: 'statement_mismatch',
          reason: `Incompatible source statement classifications (${l.statement_type} vs ${r.statement_type}).`,
        });
        continue;
      }
      lUnit = unitInfo(metric, l.unit, l.currency);
      rUnit = unitInfo(metric, r.unit, r.currency);
      if (lUnit.canonical !== rUnit.canonical || (lUnit.canonical === 'money:UNKNOWN' && l.currency !== r.currency)) {
        excluded.push({ metric, status: 'NOT_COMPARABLE', reason_code: 'unit_mismatch', reason: `Incompatible currencies or units (${l.currency} ${l.unit} vs ${r.currency} ${r.unit}).` });
        continue;
      }
    } else {
      const compat = checkPairCompatibility(l, r, { allowUnknownScope });
      if (!compat.ok) {
        excluded.push({ metric, status: 'NOT_COMPARABLE', reason_code: compat.reason_code, reason: compat.reason });
        continue;
      }
      lUnit = compat.lUnit;
      rUnit = compat.rUnit;
    }

    const lv = Number(l.value);
    const rv = Number(r.value);
    if (!Number.isFinite(lv) || !Number.isFinite(rv)) continue;

    const lNorm = lv * lUnit.factor;
    const rNorm = rv * rUnit.factor;
    const absChange = round2(rNorm - lNorm);
    const pctChange = lNorm !== 0 ? round2(((rNorm - lNorm) / Math.abs(lNorm)) * 100) : null;
    const unitNormalized = lUnit.factor !== rUnit.factor;
    const calcUnit = lUnit.canonical.startsWith('money:') ? (l.currency || lUnit.baseUnit) : lUnit.baseUnit;

    comparisons.push({
      metric,
      canonical_metric: metric,
      original_metric_name: l.original_metric_name || metric,
      reporting_scope: requestedScope || l.reporting_scope || 'unknown',
      frequency: l.period_info.frequency,
      currency: l.currency || r.currency || '',
      unit: unitNormalized ? calcUnit : (l.unit || r.unit || ''),
      canonical_unit: lUnit.canonical,
      unit_normalized: unitNormalized,
      conversion_note: unitNormalized ? `Normalized ${l.unit} & ${r.unit} to base units` : null,
      calculation_unit: calcUnit,
      calculation_formula: buildCalculationFormula(lNorm, rNorm, absChange, pctChange, calcUnit),
      validation_status: lNorm === 0 ? 'zero_base_denominator' : unitNormalized ? 'normalized' : 'validated',
      derived_comparison: Boolean(l.derived || r.derived),
      left: { ...l, label: left.identity.company_name || left.label, normalized_value: lNorm },
      right: { ...r, label: (right || left).identity.company_name || (right || left).label, normalized_value: rNorm },
      absolute_change: absChange,
      percentage_change: pctChange,
      direction: absChange > 0 ? 'higher' : absChange < 0 ? 'lower' : 'equal',
      status: unitNormalized ? 'normalized' : 'comparable',
    });
  }

  // Multi-year trends when 3+ distinct canonical annual periods exist for a metric
  const trends = [];
  const combined = mode === 'periods' ? leftMetrics.filter((m) => m.period_info.frequency === 'annual' && (allowUnknownScope || m.reporting_scope !== 'unknown')) : [];
  const byMetric = new Map();
  for (const m of combined) {
    if (!byMetric.has(m.canonical_metric)) byMetric.set(m.canonical_metric, []);
    byMetric.get(m.canonical_metric).push(m);
  }
  for (const [metric, list] of byMetric.entries()) {
    const distinct = new Map();
    for (const m of list) {
      if (!distinct.has(m.period_info.canonical_id)) distinct.set(m.period_info.canonical_id, m);
    }
    if (distinct.size >= 3) {
      const points = [...distinct.values()]
        .sort((a, b) => comparePeriodIdentities(a.period_info, b.period_info))
        .map((m) => {
          const info = unitInfo(metric, m.unit, m.currency);
          return {
            period: m.period_info.display_label,
            canonical_period_id: m.period_info.canonical_id,
            value: m.value,
            normalized_value: Number(m.value) * info.factor,
            unit: m.unit,
            currency: m.currency || '',
            source: m.source,
            page: m.page,
            evidence: m.evidence,
          };
        });
      trends.push({
        metric,
        currency: points[0]?.currency || '',
        unit: points[0]?.unit || '',
        reporting_scope: requestedScope || list[0]?.reporting_scope || 'unknown',
        points,
      });
    }
  }

  const total = comparisons.length + excluded.length;
  const coverage = total ? Math.round((comparisons.length / total) * 100) : 0;

  return {
    status: comparisons.length ? 'success' : 'NOT_COMPARABLE',
    mode,
    subjects: [
      { company: left.identity.company_name || left.label, label: left.label, period: leftTargetPeriod },
      { company: (right || left).identity.company_name || (right || left).label, label: (right || left).label, period: rightTargetPeriod },
    ],
    summary: {
      comparable_metrics: comparisons.length,
      excluded_metrics: excluded.length,
      human_review_metrics: warnings.length,
      coverage_percent: coverage,
    },
    scope_explanation: 'Consolidated statements include parent and subsidiaries; standalone statements cover only the parent entity. Comparisons strictly separate both scopes.',
    comparisons,
    excluded_metrics: excluded,
    trends,
    warnings,
    insights: comparisons.slice(0, 6).map((row) => ({
      finding: `${row.canonical_metric.replace(/_/g, ' ')}: ${row.left.label} reported ${row.left.value} ${row.unit || ''} vs ${row.right.label} ${row.right.value} ${row.unit || ''}.`,
      why_it_matters: 'Review reporting scope, accounting policies, and exact footnote disclosures before drawing conclusions.',
      sources: [
        { source: row.left.source, page: row.left.page },
        { source: row.right.source, page: row.right.page },
      ],
      review_status: row.status === 'normalized' ? 'unit_normalized' : 'source_verified',
    })),
    disclaimer: 'Deterministic comparison of validated facts only. Currencies are never converted. Not investment advice.',
  };
}
