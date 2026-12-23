// Advanced Document Intelligence, Indian Financial Statement Extraction,
// Evidence Validation, Red Flag Screening, Evaluation Scoring, and Semantic Chunking.
import path from 'node:path';
import * as XLSX from 'xlsx';
import { extractText, getDocumentProxy } from 'unpdf';
import { vectorStore } from './vectorStore.js';
import { complete, hasConfiguredProvider } from './aiRouter.js';
import {
  runFinancialAnalysisAgent,
  runRiskAnalysisAgent,
  runEvidenceVerificationAgent,
  runSynthesisAgent,
} from './intelligenceEngine.js';

// ============================================================
// Upload Security & Magic-Byte Validation
// ============================================================
export function validateUploadedBuffer(buffer, originalName) {
  const safeName = path.basename(String(originalName || '').trim());
  if (!safeName || safeName.includes('\0') || safeName.includes('..')) {
    throw new Error('Invalid filename.');
  }
  const ext = path.extname(safeName).toLowerCase();
  if (!['.pdf', '.xlsx', '.csv'].includes(ext)) {
    throw new Error('Only PDF, XLSX and CSV files are supported.');
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Uploaded file is empty.');
  }
  if (buffer.length > 25 * 1024 * 1024) {
    throw new Error('File exceeds the 25 MB limit.');
  }

  if (ext === '.pdf') {
    const header = buffer.subarray(0, 1024).toString('latin1');
    if (!header.includes('%PDF-')) {
      throw new Error('Invalid PDF file signature.');
    }
  } else if (ext === '.xlsx') {
    const b0 = buffer[0];
    const b1 = buffer[1];
    const b2 = buffer[2];
    const b3 = buffer[3];
    const isZip = b0 === 0x50 && b1 === 0x4b && (b2 === 0x03 || b2 === 0x05 || b2 === 0x07);
    const isOle = b0 === 0xd0 && b1 === 0xcf && b2 === 0x11 && b3 === 0xe0;
    if (!isZip && !isOle) {
      throw new Error('Invalid XLSX file signature.');
    }
  } else if (ext === '.csv') {
    if (buffer.subarray(0, 4096).includes(0)) {
      throw new Error('Invalid CSV file: binary null bytes detected.');
    }
  }

  return { safeName, ext };
}

// ============================================================
// Financial Metric Patterns (17 core + supporting indicators)
// Order matters: more specific labels before generic ones.
// ============================================================
const METRIC_PATTERNS = [
  ['operating_revenue', /\b(?:revenue from operations?|operating revenue|income from operations?)\b/i, 0.95],
  ['revenue', /\b(?:total revenue|total income|revenue|sales|turnover)\b/i, 0.9],
  ['ebitda', /\b(?:ebitda|operating profit before depreciation(?: and amorti[sz]ation)?|earnings before interest[,\s]+tax(?:es)?[,\s]+depreciation(?: and amorti[sz]ation)?)\b/i, 0.96],
  ['ebit', /\b(?:ebit|earnings before interest and tax(?:es)?|operating profit|profit from operations?)\b/i, 0.94],
  ['gross_profit', /\bgross profit\b/i, 0.92],
  ['profit_before_tax', /\b(?:profit before tax(?:es)?|\bpbt\b|income before tax(?:es)?|earnings before tax(?:es)?|\bebt\b|profit before exceptional items and tax)\b/i, 0.96],
  ['profit_after_tax', /\b(?:profit after tax|\bpat\b|net profit|net income|profit for the (?:year|period)|profit attributable to shareholders)\b/i, 0.95],
  ['interest_expenses', /\b(?:interest expense(?:s)?|finance costs?|interest and finance charges|borrowing costs?)\b/i, 0.93],
  ['employee_expenses', /\b(?:employee benefits? expense|employee expenses?)\b/i, 0.92],
  ['depreciation', /\bdepreciation(?: and amorti[sz]ation)?(?: expense)?\b/i, 0.92],
  ['other_expenses', /\bother expenses?\b/i, 0.88],
  ['operating_expenses', /\b(?:operating expenses?|total operating expenses?|total expenses?|total expenditure)\b/i, 0.91],
  ['current_assets', /\b(?:total )?current assets?\b/i, 0.94],
  ['total_assets', /\btotal assets?\b/i, 0.95],
  ['current_liabilities', /\b(?:total )?current liabilities\b/i, 0.94],
  ['total_liabilities', /\btotal liabilities\b/i, 0.95],
  ['shareholders_equity', /\b(?:shareholders'? equity|total shareholders'? equity|total equity|equity attributable to owners|net worth)\b/i, 0.94],
  ['total_debt', /\b(?:total debt|total borrowings?|long[- ]term borrowings?|short[- ]term borrowings?|borrowings)\b/i, 0.92],
  ['operating_cash_flow', /\b(?:operating cash flow|net cash (?:generated )?from operating activities|cash flow from operating activities|cash generated from operations)\b/i, 0.95],
  ['investing_cash_flow', /\b(?:investing cash flow|net cash (?:used in|from) investing activities|cash flow from investing activities)\b/i, 0.95],
  ['financing_cash_flow', /\b(?:financing cash flow|net cash (?:used in|from) financing activities|cash flow from financing activities)\b/i, 0.95],
  ['free_cash_flow', /\bfree cash flow\b/i, 0.93],
  ['eps', /\b(?:basic )?(?:earnings per share|\beps\b)\b/i, 0.92],
  ['profit_margin', /\b(?:net )?profit margin\b/i, 0.9],
  ['operating_margin', /\boperating margin\b/i, 0.9],
  ['current_ratio', /\bcurrent ratio\b/i, 0.9],
  ['debt_to_equity_ratio', /\bdebt[\s/-]?(?:to[\s/-]?)?equity(?: ratio)?\b/i, 0.9],
];

const RATIO_NAMES = new Set(['profit_margin', 'operating_margin', 'current_ratio', 'debt_to_equity_ratio']);

const AUDITOR_PATTERNS = [
  ['qualified_opinion', /(?<!un)\bqualified opinion\b/gi, 'High'],
  ['adverse_opinion', /\badverse opinion\b/gi, 'High'],
  ['disclaimer_of_opinion', /\bdisclaimer of opinion\b/gi, 'High'],
  ['material_weakness', /\bmaterial weakness(?:es)?\b/gi, 'High'],
  ['going_concern', /\bsubstantial doubt about (?:the entity.s )?ability to continue as a going concern\b/gi, 'High'],
  ['restatement', /\b(?:restated|restatement of) (?:the )?(?:financial statements|prior-period results)\b/gi, 'High'],
  ['auditor_resignation', /\b(?:auditor|independent accountant) (?:has )?(?:resigned|resignation)\b/gi, 'Medium'],
];

const NEGATION_RE = /\b(?:no|not|without|never|unqualified|did not)\b(?:\s+\w+){0,5}\s*$/i;

const EXPECTED_CATEGORIES = [
  'revenue',
  'operating_revenue',
  'operating_expenses',
  'ebitda',
  'ebit',
  'profit_before_tax',
  'profit_after_tax',
  'total_assets',
  'total_liabilities',
  'shareholders_equity',
  'current_assets',
  'current_liabilities',
  'operating_cash_flow',
  'investing_cash_flow',
  'financing_cash_flow',
  'total_debt',
  'interest_expenses',
];

// ============================================================
// Section Classification & Indian Financial Helpers
// ============================================================
function classifySectionType(text) {
  const sample = String(text || '').slice(0, 1200).toLowerCase();
  if (/independent auditor|auditor.?s report|key audit matters|emphasis of matter/.test(sample)) return 'auditor_report';
  if (/balance sheet|statement of financial position|assets and liabilities/.test(sample)) return 'balance_sheet';
  if (/statement of profit and loss|income statement|profit & loss|p&l/.test(sample)) return 'profit_and_loss';
  if (/cash flow statement|statement of cash flows/.test(sample)) return 'cash_flow_statement';
  if (/notes to (?:the )?(?:standalone |consolidated )?financial statements|significant accounting policies|note \d+/.test(sample)) return 'notes_to_accounts';
  if (/quarterly|three months ended|q[1-4]\s*fy|unaudited financial results/.test(sample)) return 'quarterly_statement';
  if (/annual report|board.?s report|management discussion|director.?s report/.test(sample)) return 'annual_report';
  return 'general';
}

function classifyDocumentType(fullText) {
  const lower = String(fullText || '').slice(0, 6000).toLowerCase();
  if (/annual report|integrated report/.test(lower)) return 'annual_report';
  if (/quarterly|three months ended|unaudited financial results/.test(lower)) return 'quarterly_statement';
  if (/balance sheet/.test(lower) && !/profit and loss|cash flow/.test(lower)) return 'balance_sheet';
  if (/profit and loss|income statement/.test(lower) && !/balance sheet/.test(lower)) return 'profit_and_loss';
  if (/cash flow statement/.test(lower) && !/balance sheet/.test(lower)) return 'cash_flow_statement';
  return 'financial_report';
}

function detectCurrency(text) {
  if (/\bINR\b|₹|\bRs\.?\b|\brupees?\b/i.test(text)) return 'INR';
  if (/\bUSD\b|\$|\bUS\s*dollars?\b/i.test(text)) return 'USD';
  if (/\bEUR\b|€|\beuros?\b/i.test(text)) return 'EUR';
  if (/\bGBP\b|£|\bpounds?\b/i.test(text)) return 'GBP';
  return '';
}

function detectUnit(text, metricName) {
  if (metricName === 'eps') return 'per share';
  if (['profit_margin', 'operating_margin'].includes(metricName)) return '%';
  if (['current_ratio', 'debt_to_equity_ratio'].includes(metricName)) return 'ratio';
  if (/\b(?:crores?|in\s+cr\.?|cr\.?)\b/i.test(text)) return 'crore';
  if (/\b(?:lakhs?|lacs?)\b/i.test(text)) return 'lakh';
  if (/\bbillions?\b/i.test(text)) return 'billion';
  if (/\bmillions?\b/i.test(text)) return 'million';
  if (/\bthousands?\b/i.test(text)) return 'thousand';
  return detectCurrency(text) === 'INR' ? 'rupees' : '';
}

function detectScope(text) {
  const sample = String(text || '');
  const hasStandalone = /\bstandalone\b/i.test(sample);
  const hasConsolidated = /\bconsolidated\b/i.test(sample);
  if (hasStandalone && !hasConsolidated) return 'standalone';
  if (hasConsolidated && !hasStandalone) return 'consolidated';
  return null;
}

function detectHeading(lines) {
  for (const raw of lines.slice(0, 12)) {
    const line = String(raw || '').trim();
    if (!line || line.length < 4 || line.length > 100) continue;
    if (/^(?:standalone|consolidated|statement of|balance sheet|cash flow|notes to|independent auditor|financial highlights|quarter ended|year ended|profit and loss)/i.test(line)) {
      return line;
    }
    if (line === line.toUpperCase() && /[A-Z]{4,}/.test(line) && !/\d{4,}/.test(line)) {
      return line;
    }
  }
  return '';
}

const PERIOD_CONTEXT_BEFORE_RE = /\b(?:fy|fiscal|year(?:\s+ended|\s+ending|\s+of)?|yr|period|ended|ending|as\s+(?:at|of)|for|march|mar|december|dec|june|jun|september|sept?|quarter|q[1-4]|annual|report|results?|comparative|prior|previous|current|vs\.?|compared|and|to|between|in|from|since)\s*[:,-]?\s*$/i;
const MONETARY_UNIT_AFTER_RE = /^\s*(?:crores?|cr\.?|lakhs?|lacs?|billions?|bn\.?|millions?|mn\.?|thousands?|'000s?|rupees?|rs\.?|inr|usd|eur|gbp|dollars?|pounds?|euros?|%|percent|per\s+share|x\b|units?|shares?)/i;
const CURRENCY_BEFORE_RE = /(?:₹|\$|€|£|\brs\.?|\binr|\busd|\beur|\bgbp|\brupees?|\bdollars?|\bamount|\bvalue|\btotal|\bcost|\bexpense|\bprofit|\bloss|\brevenue|\bdebt|\bassets?|\bliabilit(?:y|ies)|\bequity|\bcash|\bmargin|\bebitda|\bebit|\beps)\s*[:=-]?\s*$/i;

function isMetricDataLine(line) {
  if (!line) return false;
  if (!METRIC_PATTERNS.some(([, re]) => re.test(line))) return false;
  // A line matching a metric label is considered a data row if it also contains a numeric cell/value
  return /(?:\|\s*[-+(]?\s*[₹$€£]?\s*\d|\t\s*[-+(]?\s*[₹$€£]?\s*\d|:\s*(?:fy\s*)?[-+(]?\s*[₹$€£]?\s*\d|\d[\d,]*\.\d+)/i.test(line);
}

export function extractPeriods(text) {
  const matches = new Set();
  const source = String(text || '');
  if (!source) return [];

  // 1. Explicit, unambiguous reporting period expressions
  const explicitRe = /\b(?:FY\s*20\d{2}\s*[-–]\s*(?:20)?\d{2}|FY\s*20\d{2}|FY\s*'?\d{2}|20\d{2}\s*[-–]\s*(?:20)?\d{2}|(?:31(?:st)?\s+March|March\s+31|31\s+Dec(?:ember)?|Dec(?:ember)?\s+31|30\s+June|June\s+30|30\s+Sept(?:ember)?|Sept(?:ember)?\s+30)[,\s]+20\d{2}|Q[1-4]\s*(?:FY\s*)?20\d{2})\b/gi;
  const coveredRanges = [];
  let m;
  while ((m = explicitRe.exec(source)) !== null) {
    matches.add(m[0].replace(/\s+/g, ' ').trim());
    coveredRanges.push([m.index, m.index + m[0].length]);
  }

  // 2. Bare 4-digit years (2000-2039) with context checks so monetary/numeric values (e.g. 2000 crore, | 2000 |) are excluded
  const lines = source.split(/\r?\n/);
  let offset = 0;
  for (const line of lines) {
    const metricRow = isMetricDataLine(line);
    const bareYearRe = /\b(20[0-3]\d)\b/g;
    let ym;
    while ((ym = bareYearRe.exec(line)) !== null) {
      const absStart = offset + ym.index;
      const absEnd = absStart + ym[0].length;
      if (coveredRanges.some(([s, e]) => absStart >= s && absEnd <= e)) continue;

      const before = line.slice(Math.max(0, ym.index - 28), ym.index);
      const after = line.slice(ym.index + ym[0].length, ym.index + ym[0].length + 28);

      // Never treat currency-prefixed or unit-suffixed figures as years
      if (MONETARY_UNIT_AFTER_RE.test(after)) continue;
      if (CURRENCY_BEFORE_RE.test(before)) continue;

      // Inside a pipe/tab-delimited metric data row (e.g. "Total assets | 2000 | 2300"),
      // a bare 4-digit number is a financial figure, not a reporting year.
      if (metricRow && !PERIOD_CONTEXT_BEFORE_RE.test(before)) continue;
      if (metricRow && /[|\t]\s*$/.test(before) && /^\s*(?:[|\t]|$)/.test(after)) continue;

      // In general free text, allow bare 20xx when flanked by pipe/tab header delimiters,
      // date/period words, punctuation like "2023:" or "(2024)", or non-numeric prose.
      const looksLikePeriodHeader = /^\s*(?:[|\t):,)]|$)/.test(after) || /(?:^|[|\t(\s])/.test(before);
      const hasPeriodKeyword = PERIOD_CONTEXT_BEFORE_RE.test(before);
      const decimalAttached = /^\.\d/.test(after) || /\d,$/.test(before) || /^,\d{2,3}/.test(after);
      if (decimalAttached) continue;
      if (hasPeriodKeyword || looksLikePeriodHeader) {
        matches.add(ym[1]);
      }
    }
    offset += line.length + 1;
  }

  return [...matches];
}

// Unit scale factors to base currency units (e.g., INR rupees, USD dollars).
// Never double-scales: metrics track unit_normalized explicitly.
export const UNIT_SCALE_FACTORS = {
  crore: 1e7,
  lakh: 1e5,
  billion: 1e9,
  million: 1e6,
  thousand: 1e3,
  rupees: 1,
  unit: 1,
};

export function normalizeUnitValue(value, unit, alreadyNormalized = false) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return { normalized_value: null, normalization_factor: null, unit_normalized: false, unit_ambiguous: true };
  }
  if (alreadyNormalized) {
    return { normalized_value: numeric, normalization_factor: 1, unit_normalized: true, unit_ambiguous: false };
  }
  const u = String(unit || '').trim().toLowerCase();
  if (!u) {
    return { normalized_value: null, normalization_factor: null, unit_normalized: false, unit_ambiguous: true };
  }
  if (u === '%' || u === 'ratio' || u === 'per share') {
    return { normalized_value: numeric, normalization_factor: 1, unit_normalized: true, unit_ambiguous: false };
  }
  const factor = UNIT_SCALE_FACTORS[u];
  if (!factor) {
    return { normalized_value: null, normalization_factor: null, unit_normalized: false, unit_ambiguous: true };
  }
  return {
    normalized_value: numeric * factor,
    normalization_factor: factor,
    unit_normalized: true,
    unit_ambiguous: false,
  };
}

function detectInlineCurrency(text) {
  if (/(?:₹|\bRs\.?(?=\s|\d|$)|\bINR\b|\brupees?\b)/i.test(text)) return 'INR';
  if (/(?:\$|\bUSD\b|\bUS\s*dollars?\b)/i.test(text)) return 'USD';
  if (/(?:€|\bEUR\b|\beuros?\b)/i.test(text)) return 'EUR';
  if (/(?:£|\bGBP\b|\bpounds?\b)/i.test(text)) return 'GBP';
  return '';
}

function detectInlineUnit(text) {
  if (/(?:^|[\s(])(?:crores?|in\s+cr\.?|cr\.?)(?=[\s),;:]|$)/i.test(text)) return 'crore';
  if (/(?:^|[\s(])(?:lakhs?|lacs?|in\s+lakhs?|in\s+lacs?)(?=[\s),;:]|$)/i.test(text)) return 'lakh';
  if (/(?:^|[\s(])(?:billions?|bn\.?)(?=[\s),;:]|$)/i.test(text)) return 'billion';
  if (/(?:^|[\s(])(?:millions?|mn\.?)(?=[\s),;:]|$)/i.test(text)) return 'million';
  if (/(?:^|[\s(])(?:thousands?|'000s?)(?=[\s),;:]|$)/i.test(text)) return 'thousand';
  return '';
}

// Handles BOTH international (1,234,567.89) AND Indian (12,34,567.89) numbering formats,
// plus accounting parentheses for negatives (45,678.90), currency prefixes (Rs., INR, ₹),
// and trailing Cr. / Crore / Lakh markers without failing on trailing dots before whitespace.
export function parseFinancialNumber(rawToken) {
  const original = String(rawToken || '').trim();
  if (!original) return null;

  const detectedCurrency = detectInlineCurrency(original);
  const detectedUnit = detectInlineUnit(original);
  const hasMultipleUnits =
    /(?:crores?|cr\.?)/i.test(original) && /(?:lakhs?|lacs?|millions?|billions?|thousands?)/i.test(original);

  // Strip surrounding accounting parentheses while remembering negative sign
  const strippedOuter = original.trim();
  const isNegativeParens = /^\(\s*[-+]?\s*(?:[₹$€£]|Rs\.?|INR|USD|EUR|GBP)?\s*[\d,]+(?:\.\d+)?\s*(?:crores?|cr\.?|lakhs?|lacs?|mn\.?|bn\.?)?\s*\)$/i.test(strippedOuter);

  const cleaned = strippedOuter
    .replace(/[()]/g, '')
    .replace(/[₹$€£%x]/gi, '')
    .replace(/(?:^|[\s])(?:Rs\.?|INR|USD|EUR|GBP|crores?|cr\.?|lakhs?|lacs?|millions?|mn\.?|billions?|bn\.?|thousands?|rupees?)(?=[\s,;:)]|$)/gi, ' ')
    .replace(/,/g, '')
    .trim();

  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value)) return null;

  const signedValue = isNegativeParens ? -Math.abs(value) : value;
  const norm = normalizeUnitValue(signedValue, detectedUnit, false);

  return {
    value: signedValue,
    original_value: original,
    detected_currency: detectedCurrency || '',
    detected_unit: detectedUnit || '',
    normalized_value: norm.normalized_value,
    normalization_factor: norm.normalization_factor,
    unit_normalized: norm.unit_normalized,
    unit_ambiguous: hasMultipleUnits || !detectedUnit,
  };
}

function detectCompanyName(text, filename) {
  const firstLines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 25);
  for (const line of firstLines) {
    if (/\b(?:Limited|Ltd\.?|Inc\.?|Corporation|Corp\.?|PLC|Holdings|Group|Technologies|Industries|Enterprises|Company)\b/i.test(line) && line.length < 95) {
      return line.replace(/^(?:annual report(?: of)?|financial statements?(?: of)?|unaudited financial results(?: of)?)\s*[-:–]?\s*/i, '').trim();
    }
  }
  const stem = path.basename(filename || '', path.extname(filename || '')).replace(/[_-]+/g, ' ').trim();
  const cleaned = stem.replace(/\b(?:annual|report|financial|statements?|fy\s*\d{2,4}|20\d{2}|standalone|consolidated)\b/gi, '').replace(/\s+/g, ' ').trim();
  return cleaned.length >= 2 ? cleaned : null;
}

// Detects structured multi-column tables from PDF page text
function extractTablesFromText(text, pageNum) {
  const lines = String(text || '').split(/\r?\n/);
  const tables = [];
  let currentRows = [];

  const splitRow = (line) => {
    if (line.includes('|')) return line.split('|').map((c) => c.trim());
    if (line.includes('\t')) return line.split(/\t+/).map((c) => c.trim());
    const spaced = line.split(/\s{2,}/).map((c) => c.trim());
    if (spaced.length >= 2) return spaced;
    // Fallback for PDFs where unpdf collapsed column gaps to single spaces:
    // detect a label followed by 2+ numeric columns at the end of the line.
    const collapsed = line.match(/^([A-Za-z][A-Za-z0-9&(),./'\-\s]{2,80}?)\s+((?:\(\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?[₹$€£]?[\d,]+(?:\.\d+)?)(?:\s+(?:\(\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?[₹$€£]?[\d,]+(?:\.\d+)?))+)$/);
    if (collapsed) {
      const label = collapsed[1].trim();
      const nums = collapsed[2].match(/\(\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?[₹$€£]?[\d,]+(?:\.\d+)?/g) || [];
      if (nums.length >= 2) return [label, ...nums.map((n) => n.trim())];
    }
    return spaced;
  };

  const flush = () => {
    if (currentRows.length >= 2) {
      const headers = currentRows[0];
      const periods = extractPeriods(headers.join(' '));
      tables.push({
        page: pageNum,
        sheet_name: null,
        headers,
        rows: currentRows.slice(1),
        row_count: currentRows.length - 1,
        column_count: Math.max(...currentRows.map((r) => r.length)),
        detected_periods: periods,
        scope: detectScope(currentRows.map((r) => r.join(' ')).join(' ')),
      });
    }
    currentRows = [];
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    const cols = splitRow(trimmed);
    const hasNumeric = cols.some((c) => /\d/.test(c));
    if (cols.length >= 2 && (hasNumeric || currentRows.length === 0)) {
      currentRows.push(cols);
    } else {
      flush();
    }
  }
  flush();
  return tables;
}

// ============================================================
// Document Parsing (PDF + XLSX + CSV)
// ============================================================
export async function parseDocumentBuffer(buffer, originalName) {
  const { safeName, ext } = validateUploadedBuffer(buffer, originalName);
  const pages = [];
  const sheets = [];
  const tables = [];
  const warnings = [];
  let content = '';

  if (ext === '.pdf') {
    const uint8 = new Uint8Array(buffer);
    const pdf = await getDocumentProxy(uint8);
    const { text } = await extractText(pdf, { mergePages: false });
    const pageTexts = Array.isArray(text) ? text : [String(text || '')];
    let lowTextPages = 0;

    for (let i = 0; i < pageTexts.length; i++) {
      const pageNum = i + 1;
      const pageText = String(pageTexts[i] || '').trim();
      const lines = pageText.split(/\r?\n/);
      const sectionHeading = detectHeading(lines);
      const sectionType = classifySectionType(pageText);
      const scope = detectScope(pageText);
      const currency = detectCurrency(pageText);
      const unit = detectUnit(pageText, 'revenue');
      const periods = extractPeriods(pageText);
      const pageTables = extractTablesFromText(pageText, pageNum);
      tables.push(...pageTables);

      const currencyHeadings = [];
      if (currency) currencyHeadings.push({ currency, unit });
      if (pageText.length < 40) lowTextPages += 1;

      pages.push({
        page: pageNum,
        text: pageText,
        character_count: pageText.length,
        section_heading: sectionHeading,
        section_type: sectionType,
        reporting_scope: scope,
        detected_periods: periods,
        currency_headings: currencyHeadings,
        table_count: pageTables.length,
        low_text_warning: pageText.length < 40,
      });
    }

    content = pages.map((p) => p.text).join('\n\n');
    const ocrRequired = !content.trim() || lowTextPages > 0;
    if (!content.trim()) {
      warnings.push('No selectable text could be extracted from this PDF. It appears to be scanned/image-only and requires OCR (OCR is not currently available in this deployment).');
    } else if (lowTextPages > 0) {
      warnings.push(`${lowTextPages} of ${pages.length} page(s) contained very little selectable text (< 40 chars); scanned tables on those pages may be incomplete because OCR is not available.`);
    }
    var docOcrRequired = ocrRequired;
  } else if (ext === '.xlsx' || ext === '.csv') {
    var docOcrRequired = false;
    const workbook = ext === '.csv'
      ? XLSX.read(buffer.toString('utf8'), { type: 'string', raw: true })
      : XLSX.read(buffer, { type: 'buffer' });
    for (const sheetName of workbook.SheetNames) {
      const ws = workbook.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' })
        .filter((row) => Array.isArray(row) && row.some((cell) => String(cell).trim() !== ''));
      const joined = rows.map((r) => r.join(' | ')).join('\n');
      sheets.push({
        sheet_name: sheetName,
        rows,
        section_heading: sheetName,
        section_type: classifySectionType(`${sheetName}\n${joined}`),
        reporting_scope: detectScope(`${sheetName}\n${joined}`),
        detected_periods: extractPeriods(joined),
      });
      if (rows.length) {
        tables.push({
          page: null,
          sheet_name: sheetName,
          headers: rows[0].map(String),
          rows: rows.slice(1).map((r) => r.map(String)),
          row_count: rows.length - 1,
          column_count: rows[0].length,
          detected_periods: extractPeriods(rows.slice(0, 6).map((r) => r.join(' ')).join(' ')),
          scope: detectScope(`${sheetName}\n${joined}`),
        });
      }
    }
    content = sheets
      .map((s) => `Sheet: ${s.sheet_name}\n` + s.rows.map((r) => r.join(' | ')).join('\n'))
      .join('\n\n');
  }

  const companyName = detectCompanyName(content, safeName);
  const periods = extractPeriods(content);
  const scope = detectScope(content);
  const currency = detectCurrency(content);
  const documentType = classifyDocumentType(content);

  return {
    filename: safeName,
    file_type: ext.replace('.', '').toUpperCase(),
    document_type: documentType,
    content,
    semantic_content: content,
    character_count: content.length,
    pages,
    sheets,
    tables,
    table_count: tables.length,
    warnings,
    document_metadata: {
      company_name: companyName || undefined,
      document_type: documentType,
      detected_periods: periods.slice(0, 16),
      reporting_scope: scope || undefined,
      scopes_present: [...new Set([
        ...(scope ? [scope] : []),
        ...pages.map((p) => p.reporting_scope).filter(Boolean),
        ...sheets.map((s) => s.reporting_scope).filter(Boolean),
      ])],
      currency: currency || undefined,
      numbering_format: /\b\d{1,2},\d{2},\d{3}\b/.test(content) ? 'indian_grouping' : 'international',
      ocr_required: Boolean(docOcrRequired),
      ocr_available: false,
    },
  };
}

// ============================================================
// Metric Extraction with Full Evidence Metadata Schema
// ============================================================
function parseInlinePeriodValuePairs(afterText) {
  const pairs = [];
  const pairRe = /\b(FY\s*20\d{2}\s*[-–]\s*(?:20)?\d{2}|FY\s*20\d{2}|FY\s*'?\d{2}|Q[1-4]\s*(?:FY\s*)?20\d{2}|20[0-3]\d)\s*[:=-]?\s*(\(\s*[-+]?\s*[₹$€£]?\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?\s*(?:[₹$€£]|Rs\.?|INR|USD|EUR|GBP)?\s*[\d,]+(?:\.\d+)?)(?:\s*(crores?|cr\.?|lakhs?|lacs?|billions?|bn\.?|millions?|mn\.?|thousands?|'000s?|%|percent))?/gi;
  let pm;
  while ((pm = pairRe.exec(afterText)) !== null) {
    const periodLabel = pm[1].replace(/\s+/g, ' ').trim();
    const rawValue = `${pm[2] || ''}${pm[3] ? ` ${pm[3]}` : ''}`.trim();
    const parsed = parseFinancialNumber(rawValue);
    if (!parsed || !Number.isFinite(parsed.value)) continue;
    // Avoid mistaking another bare year token immediately adjacent (e.g. "2023 2024") as a metric value
    const hasCurrencyOrUnit = Boolean(parsed.detected_currency || parsed.detected_unit || pm[3] || /[,.)]/.test(pm[2]));
    if (!hasCurrencyOrUnit && /^20[0-3]\d$/.test(periodLabel) && parsed.value >= 2000 && parsed.value <= 2039) continue;
    pairs.push({ period: periodLabel, parsed });
  }
  return pairs;
}

function stripExplicitPeriodTokens(text) {
  return String(text || '').replace(
    /\b(?:FY\s*20\d{2}\s*[-–]\s*(?:20)?\d{2}|FY\s*20\d{2}|FY\s*'?\d{2}|(?:31(?:st)?\s+March|March\s+31|31\s+Dec(?:ember)?|Dec(?:ember)?\s+31|30\s+June|June\s+30|30\s+Sept(?:ember)?|Sept(?:ember)?\s+30)[,\s]+20\d{2}|Q[1-4]\s*(?:FY\s*)?20\d{2})\b/gi,
    ' '
  );
}

function extractMetricsFromLines(lines, contextMeta) {
  const extracted = [];
  const seen = new Set();
  let activeScope = contextMeta.scope || 'unknown';
  let activeHeading = contextMeta.sectionHeading || '';
  let activeCurrency = contextMeta.currency || '';
  let activeUnit = contextMeta.unit || '';
  let activePeriods = contextMeta.headerPeriods?.length
    ? contextMeta.headerPeriods
    : contextMeta.docPeriods?.length
      ? contextMeta.docPeriods
      : [];

  for (const rawLine of lines) {
    const line = String(rawLine || '').trim();
    if (!line || line.length < 4) continue;

    // Update running section heading & scope context as we scan top-to-bottom
    const lineScope = detectScope(line);
    if (lineScope && line.length < 110 && !/\d{3,}/.test(line)) {
      activeScope = lineScope;
    }
    if (/^(?:standalone|consolidated|balance sheet|statement of profit|cash flow|notes to)/i.test(line) && line.length < 110) {
      activeHeading = line;
    }
    const lineCur = detectCurrency(line);
    if (lineCur && /(?:in\s+crores?|in\s+lakhs?|in\s+millions?|in\s+billions?|in\s+thousands?|₹|INR|USD|EUR|GBP)/i.test(line) && line.length < 120) {
      activeCurrency = lineCur;
      const detectedU = detectUnit(line, 'revenue');
      if (detectedU) activeUnit = detectedU;
    }

    const matchesMetricLabel = METRIC_PATTERNS.some(([, re]) => re.test(line));
    const rowPeriods = extractPeriods(line);
    // Only treat a line as a column header row when it does NOT carry a financial metric label + numeric values
    if (rowPeriods.length >= 2 && !matchesMetricLabel && !/\d[\d,]*\.\d{2}/.test(line.replace(/20\d{2}/g, ''))) {
      activePeriods = rowPeriods;
      continue;
    }

    for (const [metricName, regex, baseConfidence] of METRIC_PATTERNS) {
      if (!regex.test(line)) continue;

      let pairedEntries = [];
      let parsedTokens = [];
      if (line.includes('|')) {
        const cells = line.split('|').map((c) => c.trim());
        const labelIdx = cells.findIndex((c) => regex.test(c));
        if (labelIdx >= 0) {
          parsedTokens = cells.slice(labelIdx + 1).map(parseFinancialNumber).filter(Boolean);
        }
      } else if (line.includes('\t')) {
        const cells = line.split(/\t+/).map((c) => c.trim());
        const labelIdx = cells.findIndex((c) => regex.test(c));
        if (labelIdx >= 0) {
          parsedTokens = cells.slice(labelIdx + 1).map(parseFinancialNumber).filter(Boolean);
        }
      } else {
        const match = line.match(regex);
        const after = match ? line.slice(match.index + match[0].length) : line;
        // First try explicit inline period-value pairs (e.g. "FY2024 2500 crore, FY2023 2100 crore")
        pairedEntries = parseInlinePeriodValuePairs(after);
        if (!pairedEntries.length) {
          const cleanedAfter = stripExplicitPeriodTokens(after);
          // Match Indian & international grouped numbers or parenthesized negatives
          const numMatches = cleanedAfter.match(/\(\s*[-+]?\s*[₹$€£]?\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?[₹$€£]?\s*\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|[-+]?[₹$€£]?\s*\d+(?:\.\d+)?/g) || [];
          parsedTokens = numMatches
            .map(parseFinancialNumber)
            .filter((p) => {
              if (!p) return false;
              const strVal = String(Math.trunc(Math.abs(p.value)));
              if (rowPeriods.includes(strVal) && !p.detected_unit && !p.detected_currency) return false;
              if (p.value >= 1990 && p.value <= 2039 && numMatches.length > 2 && !p.detected_unit && !p.detected_currency) return false;
              return true;
            });
        }
      }

      const workItems = pairedEntries.length
        ? pairedEntries.slice(0, 4)
        : parsedTokens.slice(0, Math.min(parsedTokens.length, Math.max(1, activePeriods.length || 1), 3)).map((parsed, i) => ({
            period: rowPeriods[i] || activePeriods[i] || activePeriods[0] || 'Unspecified period',
            parsed,
          }));

      if (!workItems.length) continue;

      for (const item of workItems) {
        const parsed = item.parsed;
        if (!Number.isFinite(parsed.value)) continue;
        if (parsed.value === 0 && !['profit_after_tax', 'profit_before_tax', 'net_profit'].includes(metricName)) continue;

        const period = item.period || 'Unspecified period';
        const resolvedUnit = parsed.detected_unit || detectUnit(line, metricName) || activeUnit || (metricName === 'eps' ? 'per share' : '');
        const resolvedCurrency = RATIO_NAMES.has(metricName)
          ? ''
          : (parsed.detected_currency || detectCurrency(line) || activeCurrency || contextMeta.currency || '');
        const scope = activeScope || 'unknown';
        const dedupKey = `${metricName}|${period}|${scope}|${contextMeta.page ?? ''}|${contextMeta.sheet ?? ''}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        const norm = RATIO_NAMES.has(metricName)
          ? { normalized_value: parsed.value, normalization_factor: 1, unit_normalized: true, unit_ambiguous: false }
          : normalizeUnitValue(parsed.value, resolvedUnit, false);
        const unitAmbiguous = !RATIO_NAMES.has(metricName) && (!resolvedUnit || !norm.unit_normalized || (parsed.unit_ambiguous && !activeUnit));

        // Calibrated extraction confidence score
        let confidence = baseConfidence;
        if (period === 'Unspecified period') confidence -= 0.15;
        if (scope === 'unknown') confidence -= 0.08;
        if (!RATIO_NAMES.has(metricName) && !resolvedCurrency) confidence -= 0.07;
        if (!RATIO_NAMES.has(metricName) && !resolvedUnit) confidence -= 0.12;
        else if (unitAmbiguous) confidence -= 0.06;
        confidence = Math.max(0.3, Math.min(0.99, Math.round(confidence * 100) / 100));

        const record = {
          name: metricName,
          value: parsed.value,
          original_value: parsed.original_value,
          currency: resolvedCurrency,
          unit: resolvedUnit,
          normalized_value: norm.normalized_value,
          normalization_factor: norm.normalization_factor,
          unit_normalized: norm.unit_normalized,
          unit_ambiguous: unitAmbiguous,
          reporting_period: period,
          period,
          reporting_scope: scope,
          document_id: contextMeta.documentId,
          source: contextMeta.filename,
          page: contextMeta.page ?? null,
          sheet: contextMeta.sheet ?? null,
          section_heading: activeHeading || null,
          source_text: line.slice(0, 320),
          evidence: line.slice(0, 320),
          extraction_confidence: confidence,
          validation_status: unitAmbiguous ? 'review_required' : 'pending',
          validation_notes: unitAmbiguous ? ['Unit missing or ambiguous; verify scale before cross-statement comparison.'] : [],
        };
        extracted.push(record);

        // Emit backward-compatible net_profit alias when profit_after_tax is extracted
        if (metricName === 'profit_after_tax') {
          const aliasKey = `net_profit|${period}|${scope}|${contextMeta.page ?? ''}|${contextMeta.sheet ?? ''}`;
          if (!seen.has(aliasKey)) {
            seen.add(aliasKey);
            extracted.push({ ...record, name: 'net_profit' });
          }
        }
      }
      break;
    }
  }

  return extracted;
}

function runExtraction(doc, documentId) {
  const docPeriods = extractPeriods(doc.content);
  const docScope = detectScope(doc.content) || 'unknown';
  const docCurrency = detectCurrency(doc.content) || '';
  const docUnit = detectUnit(doc.content, 'revenue') || '';
  const metrics = [];

  if (doc.sheets && doc.sheets.length) {
    for (const sheet of doc.sheets) {
      const headerPeriods = [];
      for (const row of sheet.rows.slice(0, 10)) {
        const rowLine = row.join(' | ');
        if (isMetricDataLine(rowLine)) continue;
        const found = extractPeriods(rowLine);
        if (found.length >= 2) {
          headerPeriods.push(...found);
          break;
        }
      }
      const lines = sheet.rows.map((r) => r.join(' | '));
      metrics.push(
        ...extractMetricsFromLines(lines, {
          documentId,
          filename: doc.filename,
          sheet: sheet.sheet_name,
          page: null,
          sectionHeading: sheet.section_heading || sheet.sheet_name,
          headerPeriods: headerPeriods.length ? headerPeriods : docPeriods,
          docPeriods,
          scope: sheet.reporting_scope || docScope,
          currency: detectCurrency(lines.join('\n')) || docCurrency,
          unit: detectUnit(lines.join('\n'), 'revenue') || docUnit,
        })
      );
    }
  } else if (doc.pages && doc.pages.length) {
    for (const page of doc.pages) {
      const lines = String(page.text || '').split(/\r?\n/);
      const pagePeriods = page.detected_periods?.length ? page.detected_periods : docPeriods;
      metrics.push(
        ...extractMetricsFromLines(lines, {
          documentId,
          filename: doc.filename,
          page: page.page,
          sheet: null,
          sectionHeading: page.section_heading || '',
          headerPeriods: pagePeriods,
          docPeriods,
          scope: page.reporting_scope || docScope,
          currency: detectCurrency(page.text) || docCurrency,
          unit: detectUnit(page.text, 'revenue') || docUnit,
        })
      );
    }
  } else if (doc.content) {
    metrics.push(
      ...extractMetricsFromLines(doc.content.split(/\r?\n/), {
        documentId,
        filename: doc.filename,
        page: null,
        sheet: null,
        sectionHeading: '',
        headerPeriods: docPeriods,
        docPeriods,
        scope: docScope,
        currency: docCurrency,
        unit: docUnit,
      })
    );
  }

  // Deduplicate keeping highest confidence match per (name, period, scope)
  const uniqueMap = new Map();
  const reviewMetrics = [];
  for (const m of metrics) {
    const key = `${m.name}|${m.period}|${m.reporting_scope}`;
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, m);
    } else {
      const prev = uniqueMap.get(key);
      if (prev.value !== m.value) {
        reviewMetrics.push({
          ...m,
          validation_status: 'review_required',
          reason: `Conflicting value found for ${m.name} (${m.period}, ${m.reporting_scope}): ${prev.original_value} vs ${m.original_value}`,
        });
      }
    }
  }
  const dedupedMetrics = [...uniqueMap.values()];
  const calculations = computeCalculations(dedupedMetrics);
  const foundNames = new Set(dedupedMetrics.map((m) => m.name));
  const missingMetrics = EXPECTED_CATEGORIES.filter((c) => !foundNames.has(c));

  return {
    status: dedupedMetrics.length ? 'success' : 'partial',
    source: doc.filename,
    metrics: dedupedMetrics,
    calculations,
    missing_metrics: missingMetrics,
    failed_sections: (doc.pages || [])
      .filter((p) => p.low_text_warning)
      .map((p) => ({ source: doc.filename, page: p.page, error: 'Low selectable text (< 40 characters); may be scanned image.' })),
    review_metrics: reviewMetrics,
  };
}

function round2(val) {
  return Math.round(val * 100) / 100;
}

function comparableValuePair(a, b) {
  if (!a || !b) return null;
  if (a.currency && b.currency && a.currency !== b.currency) return null;
  if (a.unit_normalized && b.unit_normalized && Number.isFinite(Number(a.normalized_value)) && Number.isFinite(Number(b.normalized_value))) {
    return [Number(a.normalized_value), Number(b.normalized_value)];
  }
  const na = normalizeUnitValue(a.value, a.unit, false);
  const nb = normalizeUnitValue(b.value, b.unit, false);
  if (na.unit_normalized && nb.unit_normalized && na.normalized_value !== null && nb.normalized_value !== null) {
    return [na.normalized_value, nb.normalized_value];
  }
  // Only allow unnormalized division when both have identical explicit (non-empty) units
  if (a.unit && b.unit && a.unit === b.unit) {
    return [Number(a.value), Number(b.value)];
  }
  // If both units are empty in the same statement/page, still allow with ambiguous flag handled upstream
  if (!a.unit && !b.unit) {
    return [Number(a.value), Number(b.value)];
  }
  return null;
}

function computeCalculations(metrics) {
  const byBucket = new Map();
  for (const m of metrics) {
    const key = `${m.period}|${m.reporting_scope}`;
    if (!byBucket.has(key)) byBucket.set(key, {});
    const bucket = byBucket.get(key);
    if (!bucket[m.name]) bucket[m.name] = m;
  }

  const calcs = [];
  for (const bucket of byBucket.values()) {
    const rev = bucket.revenue || bucket.operating_revenue;
    const pat = bucket.profit_after_tax || bucket.net_profit;
    const ebit = bucket.ebit;
    let pair;
    if ((pair = comparableValuePair(pat, rev)) && pair[1] !== 0) {
      calcs.push({
        name: 'profit_margin',
        value: round2((pair[0] / pair[1]) * 100),
        period: rev.period,
        unit: '%',
        reporting_scope: rev.reporting_scope,
        formula: 'profit_after_tax / revenue * 100',
        unit_normalized: Boolean(pat.unit_normalized && rev.unit_normalized),
        sources: [pat, rev],
      });
    }
    if ((pair = comparableValuePair(ebit, rev)) && pair[1] !== 0) {
      calcs.push({
        name: 'operating_margin',
        value: round2((pair[0] / pair[1]) * 100),
        period: rev.period,
        unit: '%',
        reporting_scope: rev.reporting_scope,
        formula: 'ebit / revenue * 100',
        unit_normalized: Boolean(ebit.unit_normalized && rev.unit_normalized),
        sources: [ebit, rev],
      });
    }
    if ((pair = comparableValuePair(bucket.ebitda, rev)) && pair[1] !== 0) {
      calcs.push({
        name: 'ebitda_margin',
        value: round2((pair[0] / pair[1]) * 100),
        period: rev.period,
        unit: '%',
        reporting_scope: rev.reporting_scope,
        formula: 'ebitda / revenue * 100',
        unit_normalized: Boolean(bucket.ebitda.unit_normalized && rev.unit_normalized),
        sources: [bucket.ebitda, rev],
      });
    }
    if ((pair = comparableValuePair(bucket.current_assets, bucket.current_liabilities)) && pair[1] !== 0) {
      calcs.push({
        name: 'current_ratio',
        value: round2(pair[0] / pair[1]),
        period: bucket.current_assets.period,
        unit: 'ratio',
        reporting_scope: bucket.current_assets.reporting_scope,
        formula: 'current_assets / current_liabilities',
        unit_normalized: Boolean(bucket.current_assets.unit_normalized && bucket.current_liabilities.unit_normalized),
        sources: [bucket.current_assets, bucket.current_liabilities],
      });
    }
    if ((pair = comparableValuePair(bucket.total_debt, bucket.shareholders_equity)) && pair[1] !== 0) {
      calcs.push({
        name: 'debt_to_equity',
        value: round2(pair[0] / pair[1]),
        period: bucket.total_debt.period,
        unit: 'ratio',
        reporting_scope: bucket.total_debt.reporting_scope,
        formula: 'total_debt / shareholders_equity',
        unit_normalized: Boolean(bucket.total_debt.unit_normalized && bucket.shareholders_equity.unit_normalized),
        sources: [bucket.total_debt, bucket.shareholders_equity],
      });
    }
    if ((pair = comparableValuePair(ebit, bucket.interest_expenses)) && pair[1] !== 0) {
      calcs.push({
        name: 'interest_coverage_ratio',
        value: round2(pair[0] / Math.abs(pair[1])),
        period: ebit.period,
        unit: 'ratio',
        reporting_scope: ebit.reporting_scope,
        formula: 'ebit / abs(interest_expenses)',
        unit_normalized: Boolean(ebit.unit_normalized && bucket.interest_expenses.unit_normalized),
        sources: [ebit, bucket.interest_expenses],
      });
    }
  }
  return calcs;
}

// ============================================================
// Evidence Validation Against Actual Source Page / Sheet Text
// ============================================================
function runValidation(doc, extraction) {
  const validated = [];
  const rejected = [];
  const reviewRequired = [...(extraction.review_metrics || [])];

  const pageMap = new Map((doc.pages || []).map((p) => [p.page, p.text]));
  const sheetMap = new Map((doc.sheets || []).map((s) => [s.sheet_name, s.rows.map((r) => r.join(' | ')).join('\n')]));

  for (const m of extraction.metrics || []) {
    const notes = [];
    if (!Number.isFinite(Number(m.value))) {
      rejected.push({ ...m, validation_status: 'rejected', validation_notes: ['Non-finite numeric value.'], reason: 'Non-finite or invalid numeric value.' });
      continue;
    }
    if (!m.source || !m.source_text) {
      rejected.push({ ...m, validation_status: 'rejected', validation_notes: ['Missing source citation or verbatim snippet.'], reason: 'Missing source citation or supporting evidence text.' });
      continue;
    }

    // Verify cited page/sheet genuinely exists and contains the original numeric token
    let sourceBody = null;
    if (m.page !== null && m.page !== undefined) {
      sourceBody = pageMap.get(m.page) ?? null;
      if (sourceBody === null) {
        rejected.push({ ...m, validation_status: 'rejected', validation_notes: [`Cited page ${m.page} does not exist in document.`], reason: `Fabricated or invalid page reference: ${m.page}` });
        continue;
      }
      notes.push(`Page ${m.page} verified`);
    } else if (m.sheet) {
      sourceBody = sheetMap.get(m.sheet) ?? null;
      if (sourceBody === null) {
        rejected.push({ ...m, validation_status: 'rejected', validation_notes: [`Cited sheet ${m.sheet} does not exist.`], reason: `Invalid sheet reference: ${m.sheet}` });
        continue;
      }
      notes.push(`Sheet "${m.sheet}" verified`);
    } else {
      sourceBody = doc.content || '';
    }

    const rawSnippet = String(m.original_value || '').replace(/[()]/g, '').trim();
    if (rawSnippet && sourceBody && !sourceBody.includes(rawSnippet)) {
      reviewRequired.push({
        ...m,
        validation_status: 'review_required',
        validation_notes: ['Original formatted value token not matched verbatim on cited page/sheet.'],
        reason: 'Raw value token requires analyst verification against source.',
      });
    } else {
      notes.push('Original value verified verbatim');
    }

    const status = m.extraction_confidence >= 0.65 ? 'validated' : 'review_required';
    validated.push({
      ...m,
      validation_status: status,
      validation_notes: notes,
    });
  }

  return {
    status: rejected.length === 0 ? 'success' : 'partial',
    checked_metrics: (extraction.metrics || []).length,
    validated_metrics: validated,
    rejected_metrics: rejected,
    review_required_metrics: reviewRequired,
    errors: [],
    validated_extraction: {
      ...extraction,
      metrics: validated,
      calculations: computeCalculations(validated),
    },
  };
}

// ============================================================
// Red Flag Screening
// ============================================================
function runRedFlags(doc, validatedExtraction) {
  const findings = [];
  const reviewRequired = [];
  const sections = [];

  for (const page of doc.pages || []) {
    sections.push({ page: page.page, sheet: null, text: String(page.text || '') });
  }
  for (const sheet of doc.sheets || []) {
    sections.push({ page: null, sheet: sheet.sheet_name, text: (sheet.rows || []).map((r) => r.join(' | ')).join('\n') });
  }
  if (!sections.length && doc.content) {
    sections.push({ page: null, sheet: null, text: doc.content });
  }

  for (const sec of sections) {
    for (const [code, re, severity] of AUDITOR_PATTERNS) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(sec.text)) !== null) {
        const prefix = sec.text.slice(Math.max(0, match.index - 40), match.index);
        if (NEGATION_RE.test(prefix)) continue;
        const left = sec.text.lastIndexOf('.', match.index) + 1;
        const right = sec.text.indexOf('.', match.index + match[0].length);
        const evidence = sec.text.slice(left, right >= 0 ? right : sec.text.length).trim().slice(0, 600);
        findings.push({
          code,
          flag_type: code,
          severity,
          title: code.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
          explanation: `Filing text contains "${match[0]}". Verify context against the cited source.`,
          reason: `Matched ${code} pattern in source document text.`,
          evidence,
          supporting_metrics: [],
          sources: [{ source: doc.filename, page: sec.page, sheet: sec.sheet, evidence }],
        });
      }
    }
  }

  for (const m of validatedExtraction.metrics || []) {
    if (m.name === 'profit_after_tax' && Number(m.value) < 0) {
      findings.push({
        code: 'negative_profit_after_tax',
        flag_type: 'profitability',
        severity: 'Medium',
        title: 'Negative Profit After Tax',
        explanation: `Reported profit after tax is ${m.original_value} ${m.currency || ''} ${m.unit || ''} for ${m.period} (${m.reporting_scope}).`,
        reason: 'Profit after tax value is below zero.',
        supporting_metrics: [m],
        sources: [{ source: m.source, page: m.page, sheet: m.sheet, evidence: m.source_text }],
      });
    }
    if (m.name === 'operating_cash_flow' && Number(m.value) < 0) {
      findings.push({
        code: 'negative_operating_cash_flow',
        flag_type: 'cash_flow',
        severity: 'Medium',
        title: 'Negative Operating Cash Flow',
        explanation: `Reported operating cash flow is ${m.original_value} ${m.currency || ''} ${m.unit || ''} for ${m.period} (${m.reporting_scope}).`,
        reason: 'Operating cash flow is below zero.',
        supporting_metrics: [m],
        sources: [{ source: m.source, page: m.page, sheet: m.sheet, evidence: m.source_text }],
      });
    }
  }

  for (const c of validatedExtraction.calculations || []) {
    if (c.name === 'current_ratio' && Number(c.value) < 1) {
      findings.push({
        code: 'low_current_ratio',
        flag_type: 'liquidity',
        severity: 'Medium',
        title: 'Current Ratio Below 1.0x',
        explanation: `Calculated current ratio is ${c.value}x for ${c.period} (${c.reporting_scope}).`,
        reason: 'Current assets are less than current liabilities.',
        supporting_metrics: c.sources || [],
        sources: (c.sources || []).map((s) => ({ source: s.source, page: s.page, sheet: s.sheet, evidence: s.source_text })),
      });
    }
    if (c.name === 'debt_to_equity' && Number(c.value) > 2) {
      findings.push({
        code: 'high_leverage',
        flag_type: 'leverage',
        severity: 'High',
        title: 'Elevated Debt-to-Equity Ratio',
        explanation: `Calculated debt-to-equity ratio is ${c.value}x for ${c.period} (${c.reporting_scope}).`,
        reason: 'Debt-to-equity ratio exceeds 2.0x.',
        supporting_metrics: c.sources || [],
        sources: (c.sources || []).map((s) => ({ source: s.source, page: s.page, sheet: s.sheet, evidence: s.source_text })),
      });
    }
    if (c.name === 'interest_coverage_ratio' && Number(c.value) < 1.5) {
      findings.push({
        code: 'low_interest_coverage',
        flag_type: 'solvency',
        severity: 'High',
        title: 'Weak Interest Coverage Ratio',
        explanation: `Calculated interest coverage ratio (EBIT / Interest) is ${c.value}x for ${c.period} (${c.reporting_scope}).`,
        reason: 'Interest coverage ratio is below 1.5x.',
        supporting_metrics: c.sources || [],
        sources: (c.sources || []).map((s) => ({ source: s.source, page: s.page, sheet: s.sheet, evidence: s.source_text })),
      });
    }
  }

  return { status: 'success', findings, review_required: reviewRequired };
}

// ============================================================
// Deterministic Evaluation Scoring
// ============================================================
function runEvaluation(extraction, validation, redFlags) {
  const accepted = validation.validated_metrics || [];
  const rejected = validation.rejected_metrics || [];
  const reviews = validation.review_required_metrics || [];
  const foundNames = new Set(accepted.map((m) => m.name));
  const coveredExpected = EXPECTED_CATEGORIES.filter((c) => foundNames.has(c)).length;

  const completeness = Math.round((coveredExpected / EXPECTED_CATEGORIES.length) * 100);
  const evidenceRate = accepted.length
    ? Math.round((accepted.filter((m) => m.source_text && (m.page !== null || m.sheet !== null)).length / accepted.length) * 100)
    : 0;
  const validity = (accepted.length + rejected.length)
    ? Math.round((accepted.length / (accepted.length + rejected.length)) * 100)
    : 0;
  const scopeRate = accepted.length
    ? Math.round((accepted.filter((m) => m.reporting_scope && m.reporting_scope !== 'unknown').length / accepted.length) * 100)
    : 0;
  const validationQuality = rejected.length === 0 && accepted.length > 0 ? Math.max(0, 100 - reviews.length * 3) : Math.max(0, validity - reviews.length * 5);
  const supportedFlags = (redFlags.findings || []).filter((f) => (f.sources || []).length > 0).length;
  const riskCoverage = (redFlags.findings || []).length
    ? Math.round((supportedFlags / redFlags.findings.length) * 100)
    : 100;

  const overall = Math.round(
    completeness * 0.25 +
    evidenceRate * 0.2 +
    validity * 0.2 +
    scopeRate * 0.1 +
    validationQuality * 0.15 +
    riskCoverage * 0.1
  );

  const deductions = [];
  if (completeness < 100) {
    deductions.push({
      category: 'extraction_completeness',
      points: Math.round((100 - completeness) * 0.25),
      reason: `${coveredExpected} of ${EXPECTED_CATEGORIES.length} core metric categories detected.`,
    });
  }
  if (rejected.length > 0) {
    deductions.push({
      category: 'data_validity',
      points: Math.round((100 - validity) * 0.2),
      reason: `${rejected.length} extracted metric(s) failed source verification.`,
    });
  }

  return {
    overall_score: overall,
    faithfulness_score: evidenceRate,
    completeness_score: completeness,
    citation_score: evidenceRate,
    verdict: overall >= 75 ? 'Strong evidence quality' : overall >= 45 ? 'Partial evidence — review recommended' : 'Limited structured metrics detected',
    formula: 'Weighted: 25% completeness + 20% source evidence + 20% validity + 10% scope + 15% validation + 10% risk coverage',
    category_scores: {
      extraction_completeness: completeness,
      source_evidence: evidenceRate,
      data_validity: validity,
      reporting_scope: scopeRate,
      validation_quality: validationQuality,
      risk_coverage: riskCoverage,
    },
    counts: {
      expected_metric_categories: EXPECTED_CATEGORIES.length,
      accepted_metrics: accepted.length,
      rejected_metrics: rejected.length,
      review_required_metrics: reviews.length,
      missing_metric_categories: Math.max(0, EXPECTED_CATEGORIES.length - coveredExpected),
      failed_extraction_batches: (extraction.failed_sections || []).length,
      risk_findings: (redFlags.findings || []).length,
      supported_risk_findings: supportedFlags,
    },
    issues: rejected.map((r) => `${r.name}: ${r.reason}`),
    warnings: reviews.map((r) => r.reason || String(r)),
    recommendations: overall < 75
      ? ['Verify values directly against source pages or upload tabular financial statements (XLSX/CSV) for fuller extraction.']
      : [],
    failed_checks: [],
    deductions,
    disclaimer: 'Technical evidence-quality evaluation only; not investment advice or an audit opinion.',
  };
}

// ============================================================
// Section-Aware Semantic Chunk Builder
// ============================================================
export function buildSemanticChunks(doc) {
  const chunks = [];
  const company = doc.document_metadata?.company_name || null;
  const maxChunkChars = 1400;
  const overlapChars = 200;

  const pushTextChunks = ({ text, page, sheet, sectionHeading, sectionType, scope, periods }) => {
    const clean = String(text || '').trim();
    if (!clean) return;
    if (clean.length <= maxChunkChars) {
      chunks.push({
        source: doc.filename,
        section: page ? `Page ${page}${sectionHeading ? ` · ${sectionHeading}` : ''}` : `Sheet: ${sheet}`,
        section_heading: sectionHeading || '',
        section_type: sectionType || 'general',
        page: page ?? null,
        sheet: sheet ?? null,
        company_name: company,
        periods: periods || [],
        reporting_scope: scope || 'unknown',
        is_table: false,
        text: clean,
      });
      return;
    }
    for (let pos = 0; pos < clean.length; pos += maxChunkChars - overlapChars) {
      const slice = clean.slice(pos, pos + maxChunkChars).trim();
      if (!slice) continue;
      chunks.push({
        source: doc.filename,
        section: page ? `Page ${page}${sectionHeading ? ` · ${sectionHeading}` : ''}` : `Sheet: ${sheet}`,
        section_heading: sectionHeading || '',
        section_type: sectionType || 'general',
        page: page ?? null,
        sheet: sheet ?? null,
        company_name: company,
        periods: periods || [],
        reporting_scope: scope || 'unknown',
        is_table: false,
        text: slice,
      });
      if (pos + maxChunkChars >= clean.length) break;
    }
  };

  for (const page of doc.pages || []) {
    pushTextChunks({
      text: page.text,
      page: page.page,
      sheet: null,
      sectionHeading: page.section_heading,
      sectionType: page.section_type,
      scope: page.reporting_scope || doc.document_metadata?.reporting_scope || 'unknown',
      periods: page.detected_periods?.length ? page.detected_periods : (doc.document_metadata?.detected_periods || []),
    });
  }

  for (const sheet of doc.sheets || []) {
    const text = (sheet.rows || []).map((r) => r.join(' | ')).join('\n');
    pushTextChunks({
      text,
      page: null,
      sheet: sheet.sheet_name,
      sectionHeading: sheet.section_heading || sheet.sheet_name,
      sectionType: sheet.section_type,
      scope: sheet.reporting_scope || doc.document_metadata?.reporting_scope || 'unknown',
      periods: sheet.detected_periods?.length ? sheet.detected_periods : (doc.document_metadata?.detected_periods || []),
    });
  }

  // Configurable dedicated table chunk limits (default raised from 40/35 to 80/60)
  const maxTableChunks = Math.max(10, Math.min(Number(process.env.MAX_TABLE_CHUNKS) || 80, 300));
  const maxTableRows = Math.max(15, Math.min(Number(process.env.MAX_TABLE_ROWS) || 60, 250));
  const allTables = doc.tables || [];
  let excludedTables = Math.max(0, allTables.length - maxTableChunks);
  let excludedRows = 0;

  for (const tbl of allTables.slice(0, maxTableChunks)) {
    const rawRows = tbl.rows || [];
    if (rawRows.length > maxTableRows) {
      excludedRows += rawRows.length - maxTableRows;
    }
    const tableText = [
      (tbl.headers || []).join(' | '),
      ...rawRows.slice(0, maxTableRows).map((r) => r.join(' | ')),
    ].join('\n').trim();
    if (!tableText || tableText.length < 25) continue;
    chunks.push({
      source: doc.filename,
      section: tbl.page ? `Page ${tbl.page} · Table` : `Sheet: ${tbl.sheet_name} · Table`,
      section_heading: tbl.sheet_name || (tbl.page ? `Table on page ${tbl.page}` : 'Financial table'),
      section_type: 'financial_table',
      page: tbl.page ?? null,
      sheet: tbl.sheet_name ?? null,
      company_name: company,
      periods: tbl.detected_periods?.length ? tbl.detected_periods : (doc.document_metadata?.detected_periods || []),
      reporting_scope: tbl.scope || doc.document_metadata?.reporting_scope || 'unknown',
      is_table: true,
      text: tableText.slice(0, 4800),
    });
  }

  if (excludedTables > 0 || excludedRows > 0) {
    doc.warnings = doc.warnings || [];
    doc.warnings.push(
      `Dedicated table chunk indexing excluded ${excludedTables} table(s) and ${excludedRows} row(s) due to limits (MAX_TABLE_CHUNKS=${maxTableChunks}, MAX_TABLE_ROWS=${maxTableRows}). Full page/sheet text chunks remain indexed.`,
    );
  }
  doc.table_extraction_meta = {
    total_tables: allTables.length,
    indexed_tables: Math.min(allTables.length, maxTableChunks),
    excluded_tables: excludedTables,
    excluded_rows: excludedRows,
    max_table_chunks: maxTableChunks,
    max_table_rows: maxTableRows,
  };

  return chunks;
}

function buildDeterministicSummary(doc, validatedExtraction, redFlags, evaluation, ragMeta) {
  const lines = [
    `MarketPulse Evidence Summary — ${doc.filename}`,
    `Type: ${doc.document_type || doc.file_type} | Characters: ${doc.character_count} | Pages: ${(doc.pages || []).length} | Sheets: ${(doc.sheets || []).length} | Tables: ${doc.table_count || 0}`,
    `Retrieval Index: ${ragMeta.indexed_chunks} chunk(s) | Embedded: ${ragMeta.embedded_chunks} (${ragMeta.vector_status}${ragMeta.embedding_model ? ` · ${ragMeta.embedding_model}` : ''})`,
    '',
    `Validated Metrics (${(validatedExtraction.metrics || []).length}):`,
  ];
  for (const m of (validatedExtraction.metrics || []).slice(0, 30)) {
    const loc = m.page ? `p.${m.page}` : m.sheet ? m.sheet : 'source';
    const conf = Math.round((m.extraction_confidence || 0) * 100);
    lines.push(`- ${m.name}: ${m.original_value} ${m.currency || ''} ${m.unit || ''} (${m.period}, ${m.reporting_scope}) [${loc} · ${conf}% conf]`.replace(/\s+/g, ' '));
  }
  if (!(validatedExtraction.metrics || []).length) {
    lines.push('- No structured financial metrics matched the extraction patterns.');
  }
  if ((validatedExtraction.calculations || []).length) {
    lines.push('', 'Calculated Ratios:');
    for (const c of validatedExtraction.calculations) {
      lines.push(`- ${c.name}: ${c.value} ${c.unit || ''} (${c.period}, ${c.formula})`);
    }
  }
  if ((doc.warnings || []).length) {
    lines.push('', 'Document Limitations / Warnings:');
    for (const w of doc.warnings) lines.push(`- ${w}`);
  }
  lines.push('', `Risk Findings (${(redFlags.findings || []).length}):`);
  for (const f of (redFlags.findings || []).slice(0, 10)) {
    lines.push(`- [${f.severity}] ${f.title}: ${f.explanation}`);
  }
  if (!(redFlags.findings || []).length) {
    lines.push('- No automated red flags triggered.');
  }
  lines.push('', `Evaluation Score: ${evaluation.overall_score}/100 (${evaluation.verdict})`);
  return lines.join('\n');
}

// ============================================================
// Sequential Orchestrator
// ============================================================
export async function orchestrateDocument(doc, executionId, { userId } = {}) {
  const stageErrors = [];
  const agentTrace = [];
  const trace = (agent, status, startedAt, detail = '') => {
    agentTrace.push({
      agent,
      status,
      duration_ms: Math.max(0, Date.now() - startedAt),
      detail,
    });
  };

  trace('document_intelligence', 'success', Date.now(), `${(doc.pages || []).length} page(s), ${(doc.sheets || []).length} sheet(s), ${doc.table_count || 0} table(s)`);

  // 1. Extraction Agent
  let t0 = Date.now();
  const extraction = runExtraction(doc, executionId);
  const extractionStatus = extraction.metrics.length ? 'success' : 'partial';
  trace('extraction_agent', extractionStatus, t0, `${extraction.metrics.length} metric entries extracted`);

  // 2. Validation Agent
  t0 = Date.now();
  const validation = runValidation(doc, extraction);
  const validatedExtraction = validation.validated_extraction;
  const validationStatus = validation.status;
  trace('validation_agent', validationStatus, t0, `${validation.validated_metrics.length} verified, ${validation.rejected_metrics.length} rejected, ${validation.review_required_metrics.length} review`);

  // 3. Base Red Flag Screening + 10-Category Risk Analysis Agent
  t0 = Date.now();
  const redFlags = runRedFlags(doc, validatedExtraction);
  const redFlagStatus = redFlags.status;

  // 4. Financial Analysis Agent (comprehensive ratios + growth + working capital)
  const faStart = Date.now();
  const financialAnalysis = runFinancialAnalysisAgent(validatedExtraction);
  trace('financial_analysis_agent', financialAnalysis.status, faStart, `${financialAnalysis.ratios.length} ratio(s), ${financialAnalysis.growth_metrics.length} growth metric(s)`);

  const riskAnalysis = runRiskAnalysisAgent(doc, validatedExtraction, financialAnalysis, redFlags);
  trace('risk_analysis_agent', riskAnalysis.status, t0, `${riskAnalysis.findings_8part.length} 8-part finding(s)`);

  // 5. Research Agent — Semantic Chunking & Persistent Vector Store Indexing
  t0 = Date.now();
  let ragMeta = {
    indexed_chunks: 0,
    embedded_chunks: 0,
    vector_status: 'embeddings_unavailable',
    embedding_status: 'embeddings_unavailable',
    embedding_model: null,
    embedding_dimensions: null,
    embedding_error: null,
    persistence: 'postgresql_pgvector',
  };
  let retrievedChunks = 0;
  let ragStatus = 'partial';
  let ragError = null;
  try {
    const chunks = buildSemanticChunks(doc);
    ragMeta = await vectorStore.indexChunks(userId, executionId, chunks);
    const probe = await vectorStore.search('revenue profit cash flow debt', {
      userId,
      filters: { document_id: executionId },
      topK: 6,
    });
    retrievedChunks = probe.results.length;
    ragStatus = ragMeta.vector_status === 'embedded' ? 'success' : 'partial';
    ragError = ragMeta.embedding_error;
  } catch (err) {
    ragStatus = 'failed';
    ragError = err.message;
    stageErrors.push({ stage: 'rag', error: err.message });
  }
  trace('research_agent', ragStatus, t0, `${ragMeta.indexed_chunks} indexed, ${ragMeta.embedded_chunks} embedded (${ragMeta.vector_status})`);

  // 6. Evidence Verification & Disagreement Detection Agent
  t0 = Date.now();
  const evidenceVerification = runEvidenceVerificationAgent({
    extraction,
    validation,
    financialAnalysis,
    riskAnalysis,
  });
  trace('evidence_verification_agent', evidenceVerification.status, t0, `${evidenceVerification.citation_coverage_percent}% citation coverage, ${evidenceVerification.disagreements.length} disagreement(s)`);

  // 7. Evaluation Agent
  t0 = Date.now();
  const evaluation = runEvaluation(extraction, validation, redFlags);
  const evaluationStatus = 'success';
  trace('evaluation_agent', evaluationStatus, t0, `Technical score ${evaluation.overall_score}/100`);

  // 8. Final Explanation Synthesis Agent (zero fabrication)
  t0 = Date.now();
  const synthesis = runSynthesisAgent({
    doc,
    validatedExtraction,
    financialAnalysis,
    riskAnalysis,
    verification: evidenceVerification,
    ragMeta,
  });

  let analysis = buildDeterministicSummary(doc, validatedExtraction, redFlags, evaluation, ragMeta);
  const analysisStatus = 'success';
  let synthesisWarning = null;
  if (hasConfiguredProvider() && validatedExtraction.metrics.length) {
    try {
      const response = await complete(executionId, 'analysis', {
        messages: [
          {
            role: 'system',
            content: 'Summarize ONLY the supplied validated financial metrics, ratios, and 8-part risk findings. Preserve exact figures, periods, standalone/consolidated scope, and source page citations. Never invent numbers.',
          },
          {
            role: 'user',
            content: JSON.stringify({
              filename: doc.filename,
              synthesis,
              ratios: financialAnalysis.ratios.slice(0, 25),
              risks: riskAnalysis.findings_8part.slice(0, 12).map((r) => ({ title: r.title, severity: r.severity, what: r.framework.what, evidence: r.framework.evidence })),
            }),
          },
        ],
        temperature: 0.1,
        maxCompletionTokens: 900,
        userId,
      });
      if (response.text) analysis = response.text;
    } catch (err) {
      synthesisWarning = `LLM synthesis unavailable; deterministic evidence summary retained (${err.message}).`;
      stageErrors.push({ stage: 'synthesis_llm', error: err.message });
    }
  }
  trace('synthesis_agent', synthesisWarning ? 'partial' : 'success', t0, synthesisWarning || `${synthesis.key_highlights.length} highlight(s), ${synthesis.recommended_actions.length} action(s)`);

  const orchestrationStatus =
    extractionStatus === 'success' && validationStatus === 'success' && ragStatus !== 'failed'
      ? (ragMeta.vector_status === 'embedded' ? 'success' : 'partial')
      : 'partial';

  return {
    document_agent: {
      status: doc.document_metadata?.ocr_required ? 'partial' : 'success',
      document_type: doc.document_type,
      low_text_pages: (doc.pages || []).filter((p) => p.low_text_warning).map((p) => p.page),
      ocr_required: Boolean(doc.document_metadata?.ocr_required),
      ocr_available: false,
      table_extraction_meta: doc.table_extraction_meta || null,
    },
    extraction_status: extractionStatus,
    extraction,
    validated_extraction: validatedExtraction,
    extraction_error: null,
    validation_status: validationStatus,
    validation,
    financial_analysis_status: financialAnalysis.status,
    financial_analysis: financialAnalysis,
    red_flag_status: redFlagStatus,
    red_flags: {
      ...redFlags,
      findings_8part: riskAnalysis.findings_8part,
      category_counts: riskAnalysis.category_counts,
      severity_counts: riskAnalysis.severity_counts,
    },
    risk_analysis: riskAnalysis,
    red_flag_error: null,
    evidence_verification: evidenceVerification,
    synthesis,
    agent_trace: agentTrace,
    rag_status: ragStatus,
    rag_error: ragError,
    rag_metadata: ragMeta,
    indexed_chunks: ragMeta.indexed_chunks,
    embedded_chunks: ragMeta.embedded_chunks,
    retrieved_chunks: retrievedChunks,
    analysis_status: analysisStatus,
    analysis,
    consolidated_analysis: analysis,
    analysis_error: synthesisWarning,
    evaluation_status: evaluationStatus,
    evaluation,
    evaluation_error: null,
    orchestration_status: orchestrationStatus,
    stage_errors: stageErrors,
  };
}
