// Advanced Document Intelligence, Indian Financial Statement Extraction,
// Evidence Validation, Red Flag Screening, Evaluation Scoring, and Semantic Chunking.
import path from 'node:path';
import * as XLSX from 'xlsx';
import { extractText, getDocumentProxy } from 'unpdf';
import { vectorStore } from './vectorStore.js';
import { complete, hasConfiguredProvider, parseRobustJson } from './aiRouter.js';
import {
  runNormalizationAgent,
  runFinancialAnalysisAgent,
  runRiskAnalysisAgent,
  runEvidenceVerificationAgent,
  runSynthesisAgent,
  filterVerifiedMetrics,
} from './intelligenceEngine.js';
import { runLangGraphSixAgentWorkflow } from './langgraphWorkflow.js';
import { ocrPdfWithGemini, isGeminiConfigured } from './geminiClient.js';
import { toStructuredFinancialRecord, buildEvidenceObject, resolveVerificationStatus, formatEvidenceRef } from './ragContext.js';
import { resolveReportingPeriod, canonicalizeMetricName } from './comparison.js';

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
  ['other_operating_revenue', /\bother\s+operating\s+revenue\b/i, 0.9],
  ['cost_of_sales', /\b(?:cost\s+of\s+sales|cost\s+of\s+goods\s+sold|cost\s+of\s+revenue)\b/i, 0.91],
  ['deferred_revenue', /\b(?:deferred|unearned)\s+revenue\b/i, 0.9],
  ['unbilled_revenue', /\bunbilled\s+revenue\b/i, 0.9],
  ['operating_revenue', /(?<!other\s)(?<!deferred\s)(?<!unbilled\s)\b(?:revenue from operations?|operating revenue|income from operations?)\b(?!\s*(?:per\s+employee|growth|margin|mix|share|%|from\s+segments?))/i, 0.95],
  ['total_income', /\btotal income\b/i, 0.92],
  ['revenue', /(?<!cost\s+of\s)(?<!costs?\s+of\s)(?<!deferred\s)(?<!unearned\s)(?<!unbilled\s)(?<!other\s)(?<!operating\s)(?<!segment\s)(?<!contract\s)(?<!finance\s)(?<!interest\s)(?<!dividend\s)(?<!tax\s)(?<![a-zA-Z-])\b(?:total revenue|revenue|sales|turnover)\b(?!\s*(?:growth|margin|mix|share|per\s+|%|recognition|cost|expense|from\s+segments?|by\s+segments?|by\s+geography|by\s+region|from\s+top\s+\w+\s+customers?|from\s+major\s+customers?|concentration|as\s+(?:a\s+)?%|percentage\s+of|%\s*of))/i, 0.9],
  ['ebitda', /\b(?:ebitda|operating profit before depreciation(?: and amorti[sz]ation)?|earnings before interest[,\s]+tax(?:es)?[,\s]+depreciation(?: and amorti[sz]ation)?)\b/i, 0.96],
  ['ebit', /\b(?:ebit|earnings before interest and tax(?:es)?|profit(?:\s*\/?\s*loss)?\s+before\s+(?:finance\s+costs?|interest)\s+and\s+tax(?:\s+expenses?)?)\b/i, 0.94],
  ['operating_profit', /\b(?:operating profit|profit from operations?)\b(?!\s+before\s+depreciation)/i, 0.93],
  ['gross_profit', /\bgross profit\b/i, 0.92],
  ['profit_before_exceptional_items', /\bprofit(?:\s*\/?\s*loss)?\s+before\s+exceptional\s+items(?:\s+and\s+tax(?:es)?)?\b/i, 0.94],
  ['profit_before_tax', /\b(?:profit before tax(?:es)?|\bpbt\b|income before tax(?:es)?|earnings before tax(?:es)?|\bebt\b)\b/i, 0.96],
  ['profit_after_tax', /\b(?:profit after tax|\bpat\b|net profit|net income|profit for the (?:year|period)|profit attributable to shareholders)\b/i, 0.95],
  ['interest_expenses', /(?<!before\s+)(?<!ex[-\s])\b(?:interest expense(?:s)?|finance costs?|interest and finance charges|borrowing costs?)\b/i, 0.93],
  ['employee_expenses', /\b(?:employee benefits? expense|employee expenses?)\b/i, 0.92],
  ['depreciation', /\bdepreciation(?: and amorti[sz]ation)?(?: expense)?\b/i, 0.92],
  ['other_expenses', /\bother expenses?\b/i, 0.88],
  ['operating_expenses', /\b(?:total )?operating expenses?\b/i, 0.91],
  ['total_expenses', /\b(?:total expenses?|total expenditure)\b/i, 0.91],
  ['non_current_assets', /(?<!other\s)\b(?:total\s+)?non[-–\s]+current assets?\b/i, 0.93],
  ['other_current_assets', /\bother\s+current assets?\b/i, 0.9],
  ['current_assets', /(?<!non[-–\s])(?<!other\s)\b(?:total\s+)?current assets?\b(?!\s+(?:held\s+for\s+sale|ratio|turnover))/i, 0.94],
  ['total_assets', /(?<!sub[-–\s])\btotal assets?\b(?!\s*(?:of\s+the\s+segment|by\s+segment))/i, 0.95],
  ['non_current_liabilities', /(?<!other\s)\b(?:total\s+)?non[-–\s]+current liabilities\b/i, 0.93],
  ['other_current_liabilities', /\bother\s+current liabilities\b/i, 0.9],
  ['current_liabilities', /(?<!non[-–\s])(?<!other\s)\b(?:total\s+)?current liabilities\b(?!\s+(?:held\s+for\s+sale|directly\s+associated|ratio))/i, 0.94],
  ['total_liabilities', /(?<!sub[-–\s])\btotal liabilities\b(?!\s*(?:of\s+the\s+segment|by\s+segment))/i, 0.95],
  ['shareholders_equity', /\b(?:shareholders'? equity|total shareholders'? equity|total equity|equity attributable to owners|net worth)\b/i, 0.94],
  ['cash_and_bank_balances', /\b(?:cash and bank balances?|cash & bank balances?|bank balances?\s+other\s+than\s+cash|other\s+bank\s+balances?|restricted\s+cash)\b/i, 0.93],
  ['closing_cash_balance', /\b(?:closing cash balance|cash and cash equivalents?\s+at\s+(?:the\s+)?end\s+of\s+(?:the\s+)?(?:year|period))\b/i, 0.92],
  ['cash_and_cash_equivalents', /(?<!net\s+increase\s+in\s+)(?<!net\s+decrease\s+in\s+)(?<!net\s+change\s+in\s+)(?<!increase\s+in\s+)(?<!decrease\s+in\s+)(?<!foreign\s+currency\s+)(?<!translation\s+of\s+foreign\s+currency\s+)\b(?:cash and cash equivalents?|cash & cash equivalents?)\b(?!\s+at\s+(?:the\s+)?(?:beginning|end)\s+of)/i, 0.94],
  ['long_term_borrowings', /\b(?:long[-–\s]+term borrowings?|non[-–\s]+current borrowings?)\b/i, 0.91],
  ['short_term_borrowings', /\b(?:short[-–\s]+term borrowings?|current borrowings?)\b/i, 0.91],
  ['total_debt', /\b(?:total debt|total borrowings?)\b/i, 0.93],
  ['cash_generated_from_operations', /\bcash generated from operations?\b/i, 0.94],
  ['operating_cash_flow', /\b(?:operating cash flow|net cash (?:generated )?(?:from|by|used in) operating activities|cash flow from operating activities)\b/i, 0.95],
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
  'cash_and_cash_equivalents',
  'interest_expenses',
];

// ============================================================
// Section Classification & Indian Financial Helpers
// ============================================================
function isTableOfContentsOrIndexPage(text) {
  const rawLines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rawLines.length < 3) return false;
  const dottedLeaderMatches = rawLines.filter((l) => /(?:\.{4,}|…+|(?:\.\s*){4,})\s*\d{1,4}\s*$/.test(l)).length;
  if (dottedLeaderMatches >= 3) return true;
  const top10 = rawLines.slice(0, 10).join(' ');
  const hasIndexHeading = /\b(?:table\s+of\s+contents|contents|index)\b/i.test(top10) &&
    rawLines.slice(0, 10).some((l) => /^(?:table\s+of\s+contents|contents|index)$/i.test(l));
  if (hasIndexHeading && rawLines.length >= 5) {
    const noCurrency = (l) => !/[₹$€£]|\b(?:crores?|cr\.?|lakhs?|lacs?|millions?|billions?|thousands?|inr|usd|eur|gbp)\b/i.test(l);
    const barePageLineCount = rawLines.filter((l) => noCurrency(l) && (/^\d{1,4}\s+[A-Za-z]/.test(l) || /[A-Za-z][^\d]{2,}\s+\d{1,4}$/.test(l))).length;
    if (barePageLineCount >= 5 && barePageLineCount / rawLines.length >= 0.4) return true;
  }
  return false;
}

function classifySectionType(text) {
  const rawText = String(text || '');
  if (isTableOfContentsOrIndexPage(rawText)) return 'index';
  const rawLines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const topHeading = rawLines.slice(0, 6).join(' ').toLowerCase();
  if (/\b(?:cash flow statement|statement of cash flows?)(?:\s*\(\s*contd\.?\s*\)|\s+continued)?\b/.test(topHeading)) return 'cash_flow_statement';
  if (/\b(?:balance sheet|statement of financial position)(?:\s*\(\s*contd\.?\s*\)|\s+continued)?\b/.test(topHeading)) return 'balance_sheet';
  if (/\b(?:statement of profit and loss|income statement|profit & loss|p&l)(?:\s*\(\s*contd\.?\s*\)|\s+continued)?\b/.test(topHeading)) return 'profit_and_loss';
  if (/\b(?:independent auditor|auditor.?s report|key audit matters|emphasis of matter)\b/.test(topHeading)) return 'auditor_report';

  const cleanedBody = rawText
    .slice(0, 1600)
    .toLowerCase()
    .replace(/the accompanying notes form an integral part[^\n.]*/g, ' ')
    .replace(/integrated annual report[^\n]*/g, ' ');
  if (/independent auditor|auditor.?s report|key audit matters|emphasis of matter/.test(cleanedBody)) return 'auditor_report';
  if (/cash flow statement|statement of cash flows?/.test(cleanedBody)) return 'cash_flow_statement';
  if (/balance sheet|statement of financial position|assets and liabilities/.test(cleanedBody)) return 'balance_sheet';
  if (/statement of profit and loss|income statement|profit & loss|p&l/.test(cleanedBody)) return 'profit_and_loss';
  if (/notes to (?:the )?(?:standalone |consolidated )?financial statements|significant accounting policies|note \d+/.test(cleanedBody)) return 'notes_to_accounts';
  if (/quarterly|three months ended|q[1-4]\s*fy|unaudited financial results/.test(cleanedBody)) return 'quarterly_statement';
  if (/annual report|board.?s report|management discussion|director.?s report/.test(cleanedBody)) return 'annual_report';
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

const FOOTNOTE_LINE_RE = /^(?:note|notes|fn\.?|footnote|refer(?:\s+to)?|see\s+(?:also|note)|as\s+disclosed\s+in)\b/i;
const STATEMENT_TITLE_RE = /\b(?:balance sheet|statement of (?:profit|loss|income|financial position|cash flows?)|profit and loss|income statement|cash flow statement|financial statements?|financial results?)\b/i;
const PRIMARY_STATEMENT_SECTIONS = new Set(['profit_and_loss', 'balance_sheet', 'cash_flow_statement']);

function detectStatementHeaderScope(headLines) {
  for (const line of headLines) {
    if (line.length > 160 || FOOTNOTE_LINE_RE.test(line)) continue;
    if (!STATEMENT_TITLE_RE.test(line)) continue;
    const explicit = detectScope(line);
    if (explicit) return explicit;
  }
  return null;
}

function detectContinuationFooterScope(pageText) {
  const rawLines = String(pageText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!rawLines.length) return null;
  const tail = rawLines.slice(-15).join(' ');
  const m = tail.match(/integral\s+part\s+of\s+(?:the\s+)?(standalone|consolidated)\s+(?:financial\s+statements|accounts)/i);
  return m ? m[1].toLowerCase() : null;
}

// Prefer explicit statement-title lines (top 15 non-empty lines) over footer/body mentions
// so a standalone statement page that mentions "consolidated" in a footnote is never mislabeled.
function detectPageScope(pageText, lines = null) {
  const rawLines = Array.isArray(lines) ? lines : String(pageText || '').split(/\r?\n/);
  const headLines = rawLines.map((l) => String(l || '').trim()).filter(Boolean).slice(0, 15);
  const titleScope = detectStatementHeaderScope(headLines);
  if (titleScope) return titleScope;
  for (const line of headLines.slice(0, 12)) {
    if (line.length > 140 || FOOTNOTE_LINE_RE.test(line)) continue;
    const explicit = detectScope(line);
    if (explicit) return explicit;
  }
  return detectScope(pageText);
}

function canonicalizePeriodLabel(rawPeriod, evidenceText = '') {
  const raw = String(rawPeriod || '').trim();
  if (!raw || raw === 'Unspecified period') return { label: 'Unspecified period', canonicalId: null, valid: false };
  const info = resolveReportingPeriod(raw, evidenceText);
  if (info.valid) {
    return { label: info.display_label, canonicalId: info.canonical_id, valid: true };
  }
  return { label: raw, canonicalId: null, valid: false };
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

const TAGLINE_RE = /\b(?:in the age of|navigating your next|reimagining|transforming|empowering|building\s+\w+\s+for|shaping the future|driving growth|accelerating|unleashing|annual report\s+20\d{2})\b/i;

function detectCompanyName(text, filename) {
  const firstLines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 40);

  // Pass 1: Strict capitalized legal-entity suffixes (avoids matching lowercase "enterprises" in taglines)
  for (const line of firstLines) {
    if (line.length > 95 || TAGLINE_RE.test(line)) continue;
    if (/\b(?:Limited|Ltd\.?|Inc\.?|Corporation|Corp\.?|PLC|LLP|GmbH|N\.V\.|S\.A\.|AG)\b/.test(line)) {
      const cleanedLine = line.replace(/^(?:annual report(?: of)?|integrated annual report(?: of)?|financial statements?(?: of)?|unaudited financial results(?: of)?)\s*[-:–]?\s*/i, '').trim();
      if (cleanedLine.length >= 2 && !TAGLINE_RE.test(cleanedLine)) return cleanedLine;
    }
  }

  // Pass 2: Capitalized organization suffixes, still skipping marketing taglines
  for (const line of firstLines) {
    if (line.length > 95 || TAGLINE_RE.test(line)) continue;
    if (/^[A-Z]/.test(line) && /\b(?:Holdings|Group|Technologies|Industries|Enterprises|Company|Bank|Financial Services)\b/.test(line)) {
      const cleanedLine = line.replace(/^(?:annual report(?: of)?|integrated annual report(?: of)?|financial statements?(?: of)?|unaudited financial results(?: of)?)\s*[-:–]?\s*/i, '').trim();
      if (cleanedLine.length >= 2 && !TAGLINE_RE.test(cleanedLine)) return cleanedLine;
    }
  }

  // Fallback: clean filename stem (e.g. infosys-ar-25.pdf -> Infosys)
  const stem = path.basename(filename || '', path.extname(filename || '')).replace(/[_-]+/g, ' ').trim();
  const cleaned = stem
    .replace(/\b(?:annual|report|integrated|ar|financial|statements?|fy\s*\d{2,4}|20\d{2}|\d{2}|standalone|consolidated)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length >= 2) {
    return cleaned.length <= 32 ? cleaned.replace(/\b[a-z]/g, (ch) => ch.toUpperCase()) : cleaned;
  }
  return null;
}

// Detects structured multi-column tables from PDF page text while preserving
// table titles, table IDs, row/column headings, and multi-page continuations.
const TABLE_CAPTION_RE = /^(?:table\s+\d+(?:\.\d+)?(?:\s*[:.\-–—]\s*.*)?|statement\s+of\s+(?:profit|loss|income|financial\s+position|cash\s+flows?).*|balance\s+sheet.*|consolidated\s+(?:statement|balance\s+sheet|profit|income|cash\s+flow).*|standalone\s+(?:statement|balance\s+sheet|profit|income|cash\s+flow).*|note\s+\d+(?:\.\d+)?\s*[:.\-–—]?\s*.*|financial\s+highlights.*|segment\s+results.*)$/i;
const CONTINUED_RE = /\(\s*cont(?:d\.?|inued)\s*\)|\bcontinued\s+from\b/i;

function normalizeHeaderSig(headers) {
  return (Array.isArray(headers) ? headers : [])
    .map((h) => String(h || '').toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9]/g, ''))
    .filter(Boolean)
    .join('|');
}

const DUAL_COL_TOKEN_RE = /(?:FY\s*(?:20)?\d{2}(?:\s*[-–]\s*(?:20)?\d{2})?|\b20[12]\d\b|(?:yoy\s+)?growth\s*\(%?\)|%\s*(?:change|growth)|change\s*\(%?\))/gi;

function detectDualScopeColumnMap(headerRows) {
  if (!Array.isArray(headerRows) || !headerRows.length) return null;
  const normalizedRows = headerRows.map((r) => (Array.isArray(r) ? r.map((c) => String(c || '').trim()) : String(r || '').split(/\s{2,}/).map((c) => c.trim())));
  let superIdx = -1;
  for (let i = 0; i < Math.min(normalizedRows.length, 4); i++) {
    const joined = normalizedRows[i].join(' ');
    if (/\bstandalone\b/i.test(joined) && /\bconsolidated\b/i.test(joined)) {
      superIdx = i;
      break;
    }
  }
  if (superIdx < 0) return null;

  const superRow = normalizedRows[superIdx];
  const superJoined = superRow.join(' ');
  const standalonePos = superJoined.search(/\bstandalone\b/i);
  const consolidatedPos = superJoined.search(/\bconsolidated\b/i);
  if (standalonePos < 0 || consolidatedPos < 0) return null;
  const scopeOrder = standalonePos < consolidatedPos ? ['standalone', 'consolidated'] : ['consolidated', 'standalone'];

  // Collect sub-header rows immediately following the super-header before numeric data begins
  const subRows = [];
  for (let i = superIdx + 1; i < Math.min(normalizedRows.length, superIdx + 4); i++) {
    const r = normalizedRows[i];
    const j = r.join(' ');
    if (/\d{1,3}(?:,\d{2,3})+/.test(j) || METRIC_PATTERNS.some(([, re]) => re.test(j))) break;
    subRows.push(r);
  }

  // Case A: delimited sub-header row with explicit columns (e.g. Particulars | 2025 | 2024 | YoY (%) | 2025 | 2024 | YoY (%))
  const bestSubRow = subRows
    .map((r) => r.slice(1).filter((c) => c.length > 0))
    .find((dataCols) => dataCols.length >= 2 && dataCols.every((c) => /\b20[12]\d\b|\bFY\s*\d{2,4}\b|growth|change|%|march|december|june|september/i.test(c)));
  if (bestSubRow && bestSubRow.length >= 2 && bestSubRow.length % 2 === 0) {
    // Attempt super-header alignment if column counts match
    const superData = superRow.slice(1);
    let scopes = null;
    if (superData.length === bestSubRow.length) {
      let running = scopeOrder[0];
      scopes = superData.map((cell) => {
        if (/\bstandalone\b/i.test(cell) && !/\bconsolidated\b/i.test(cell)) running = 'standalone';
        else if (/\bconsolidated\b/i.test(cell) && !/\bstandalone\b/i.test(cell)) running = 'consolidated';
        return running;
      });
    } else {
      const half = bestSubRow.length / 2;
      scopes = bestSubRow.map((_, idx) => (idx < half ? scopeOrder[0] : scopeOrder[1]));
    }
    const prevDateContext = subRows.map((r) => r.join(' ')).join(' ');
    const slots = bestSubRow.map((colText, idx) => {
      const isPercentChange = /(?:yoy|growth|change|%)/i.test(colText);
      const periodToken = (colText.match(/FY\s*(?:20)?\d{2}(?:\s*[-–]\s*(?:20)?\d{2})?|\b20[12]\d\b/i) || [])[0] || '';
      const rawPeriod = periodToken || (isPercentChange ? colText : '');
      const canon = periodToken ? canonicalizePeriodLabel(periodToken, prevDateContext) : { label: rawPeriod };
      return {
        colOffset: idx,
        scope: scopes[idx],
        period: isPercentChange ? null : (canon.label || rawPeriod),
        rawPeriod: rawPeriod || null,
        colHeader: `${scopes[idx]} ${colText}`.trim(),
        isPercentChange,
      };
    });
    return {
      slots,
      expectedDataCount: slots.length,
      nonPercentCount: slots.filter((s) => !s.isPercentChange).length,
      scopeOrder,
      superHeaderRowIndex: superIdx,
      headerRowsConsumed: superIdx + 1 + subRows.length,
    };
  }

  // Case B: single-space collapsed header rows (e.g. "2025 2024 growth (%) 2025 2024 growth (%)")
  const subJoined = subRows.map((r) => r.join(' ')).join(' ');
  const tokens = (subJoined.match(DUAL_COL_TOKEN_RE) || []).map((t) => t.trim());
  if (tokens.length >= 2 && tokens.length % 2 === 0) {
    const half = tokens.length / 2;
    const slots = tokens.map((tok, idx) => {
      const scope = idx < half ? scopeOrder[0] : scopeOrder[1];
      const isPercentChange = /(?:yoy|growth|change|%)/i.test(tok);
      const periodToken = (tok.match(/FY\s*(?:20)?\d{2}(?:\s*[-–]\s*(?:20)?\d{2})?|\b20[12]\d\b/i) || [])[0] || '';
      const canon = periodToken ? canonicalizePeriodLabel(periodToken, subJoined) : { label: '' };
      return {
        colOffset: idx,
        scope,
        period: isPercentChange ? null : (canon.label || periodToken),
        rawPeriod: periodToken || tok,
        colHeader: `${scope} ${tok}`.trim(),
        isPercentChange,
      };
    });
    return {
      slots,
      expectedDataCount: slots.length,
      nonPercentCount: slots.filter((s) => !s.isPercentChange).length,
      scopeOrder,
      superHeaderRowIndex: superIdx,
      headerRowsConsumed: superIdx + 1 + subRows.length,
    };
  }

  // Case C: super-header row itself specifies Standalone/Consolidated with year counts absent — fall back to ambiguous marker
  return {
    slots: [],
    expectedDataCount: 0,
    nonPercentCount: 0,
    scopeOrder,
    superHeaderRowIndex: superIdx,
    headerRowsConsumed: superIdx + 1 + subRows.length,
    ambiguous: true,
  };
}

function extractTablesFromText(text, pageNum, prevState = null, pageMeta = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const tables = [];
  let currentRows = [];
  let pendingTitle = null;
  let lastTable = prevState?.lastTable || null;
  let tableSeq = 0;
  const pageSectionType = pageMeta?.sectionType || null;
  const pageScope = pageMeta?.pageScope || null;

  const splitRow = (line) => {
    if (line.includes('|')) return line.split('|').map((c) => c.trim());
    if (line.includes('\t')) return line.split(/\t+/).map((c) => c.trim());
    const spaced = line.split(/\s{2,}/).map((c) => c.trim());
    if (spaced.length >= 2) return spaced;
    const collapsed = line.match(/^([A-Za-z][A-Za-z0-9&(),./'\-\s]{2,80}?)\s+((?:\(\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?[₹$€£]?[\d,]+(?:\.\d+)?)(?:\s+(?:\(\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?[₹$€£]?[\d,]+(?:\.\d+)?))+)$/);
    if (collapsed) {
      const label = collapsed[1].trim();
      const nums = collapsed[2].match(/\(\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?[₹$€£]?[\d,]+(?:\.\d+)?/g) || [];
      if (nums.length >= 2) return [label, ...nums.map((n) => n.trim())];
    }
    return spaced;
  };

  const looksLikeHeaderRow = (row) => {
    if (!Array.isArray(row) || row.length < 2) return false;
    const joined = row.join(' ');
    const hasPeriods = extractPeriods(joined).length >= 1;
    const hasHeaderWord = /\b(particulars|description|metric|item|line\s+item|note|fy|period|year|as\s+at|march)\b/i.test(joined);
    const hasBigCurrency = /\d{1,3}(?:,\d{2,3})+|\d+\.\d{2}/.test(joined);
    return (hasPeriods || hasHeaderWord) && !hasBigCurrency;
  };

  const isSubtitleDateRow = (row) => {
    if (!Array.isArray(row) || !row.length) return false;
    const joined = row.join(' ').replace(/\s+/g, ' ').trim();
    if (/^(?:for\s+the\s+(?:year|period|quarter|half\s+year|six\s+months|nine\s+months)\s+ended|as\s+(?:at|of)\s+(?:march|december|june|september))\b/i.test(joined)) {
      return true;
    }
    return row.some((c) => /^\d{1,2},$/.test(String(c || '').trim()));
  };

  const flush = () => {
    if (currentRows.length >= 2) {
      let workingRows = currentRows;
      // Skip subtitle date lines (e.g. "For the year ended March 31, 2025") when the next row is the real column header
      while (workingRows.length >= 3 && isSubtitleDateRow(workingRows[0]) && looksLikeHeaderRow(workingRows[1])) {
        workingRows = workingRows.slice(1);
      }
      tableSeq += 1;
      const firstRow = workingRows[0];
      const firstIsHeader = looksLikeHeaderRow(firstRow) && !isSubtitleDateRow(firstRow);
      const colCount = Math.max(...workingRows.map((r) => r.length));
      const samePageAsPrev = Boolean(lastTable && lastTable.page === pageNum - 1);
      const titleIndicatesCont = Boolean(pendingTitle && CONTINUED_RE.test(pendingTitle));
      const sameSig = firstIsHeader && lastTable && normalizeHeaderSig(firstRow) === normalizeHeaderSig(lastTable.headers);
      const prevSection = lastTable?.section_type || 'general';
      const scopeConflictWithPrev = Boolean(
        lastTable?.scope &&
        lastTable.scope !== 'unknown' &&
        (
          (pendingTitle && detectScope(pendingTitle) && detectScope(pendingTitle) !== lastTable.scope) ||
          (pageScope && pageScope !== lastTable.scope)
        )
      );
      const sectionChanged = Boolean(
        lastTable &&
        pageSectionType &&
        pageSectionType !== 'general' &&
        prevSection !== 'general' &&
        pageSectionType !== prevSection
      );
      const canContinue = samePageAsPrev && !scopeConflictWithPrev && !sectionChanged;
      const isContinuation = canContinue && (
        titleIndicatesCont ||
        sameSig ||
        (!firstIsHeader && !pendingTitle && colCount === lastTable.column_count)
      );

      let headers = firstIsHeader ? firstRow : [];
      let dataRows = firstIsHeader ? workingRows.slice(1) : workingRows.slice();
      if (!headers.length && isContinuation && lastTable?.headers?.length) {
        headers = [...lastTable.headers];
      } else if (!headers.length) {
        headers = firstRow;
        dataRows = workingRows.slice(1);
      }

      const tableId = `tbl_p${pageNum}_${tableSeq}`;
      const baseTitle = pendingTitle
        || (isContinuation && lastTable?.title ? `${lastTable.title} (contd.)` : null)
        || `Table ${tableSeq} (Page ${pageNum})`;
      const periods = extractPeriods(headers.join(' '));
      const rowHeadings = dataRows.map((r) => String(r[0] || '').trim()).filter(Boolean);
      const dualMap = detectDualScopeColumnMap(workingRows.slice(0, 5));
      const nonFootnoteHeadRows = currentRows.slice(0, 4).map((r) => r.join(' ')).filter((l) => !FOOTNOTE_LINE_RE.test(l.trim()));
      const nonFootnoteAllRows = currentRows.map((r) => r.join(' ')).filter((l) => !FOOTNOTE_LINE_RE.test(l.trim()));
      const titleScope = detectScope(baseTitle);
      const headRowScope = detectScope([baseTitle, ...nonFootnoteHeadRows].join(' '));
      const bodyScope = detectScope([baseTitle, ...nonFootnoteAllRows].join(' '));
      let resolvedScope = 'unknown';
      let scopeSource = 'unknown';
      if (dualMap) {
        resolvedScope = 'mixed';
        scopeSource = 'table_header';
      } else if (titleScope) {
        resolvedScope = titleScope;
        scopeSource = 'table_title';
      } else if (headRowScope) {
        resolvedScope = headRowScope;
        scopeSource = 'table_header';
      } else if (bodyScope) {
        resolvedScope = bodyScope;
        scopeSource = 'table_body';
      } else if (pageScope && ['consolidated', 'standalone'].includes(pageScope)) {
        resolvedScope = pageScope;
        scopeSource = 'page_header';
      } else if (isContinuation && lastTable?.scope && lastTable.scope !== 'unknown' && !lastTable.is_multi_scope) {
        resolvedScope = lastTable.scope;
        scopeSource = 'inherited_continuation';
      }
      const tableObj = {
        table_id: tableId,
        table_group_id: isContinuation && lastTable?.table_group_id ? lastTable.table_group_id : tableId,
        title: baseTitle,
        page: pageNum,
        sheet_name: null,
        section_type: pageSectionType && pageSectionType !== 'general'
          ? pageSectionType
          : (isContinuation ? lastTable?.section_type || 'general' : 'general'),
        continued_from_table_id: isContinuation ? lastTable.table_id : null,
        continued_from_page: isContinuation ? lastTable.page : null,
        headers,
        column_headings: headers,
        row_headings: rowHeadings,
        rows: dataRows,
        row_count: dataRows.length,
        column_count: colCount,
        detected_periods: periods.length ? periods : (isContinuation && lastTable?.detected_periods ? lastTable.detected_periods : []),
        currency: detectCurrency([baseTitle, ...currentRows.slice(0, 6).map((r) => r.join(' '))].join(' ')) || (isContinuation ? lastTable?.currency || '' : ''),
        unit: detectUnit([baseTitle, ...currentRows.slice(0, 6).map((r) => r.join(' '))].join(' '), 'revenue') || (isContinuation ? lastTable?.unit || '' : ''),
        scope: resolvedScope,
        scope_source: scopeSource,
        ...(dualMap ? { is_multi_scope: true, column_scopes: dualMap } : {}),
      };
      tables.push(tableObj);
      lastTable = tableObj;
    }
    currentRows = [];
    // Do NOT clear pendingTitle if no table was flushed yet (blank line between caption and table)
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (currentRows.length) {
        flush();
        pendingTitle = null;
      }
      continue;
    }
    const cols = splitRow(trimmed);
    const hasNumeric = cols.some((c) => /\d/.test(c));
    if (cols.length >= 2 && (hasNumeric || currentRows.length === 0)) {
      if (currentRows.length === 0 && cols.length === 1) {
        pendingTitle = trimmed.slice(0, 140);
      } else {
        currentRows.push(cols);
      }
    } else {
      if (currentRows.length) {
        flush();
        pendingTitle = null;
      }
      if (TABLE_CAPTION_RE.test(trimmed) && trimmed.length <= 160) {
        pendingTitle = trimmed.slice(0, 140);
      }
    }
  }
  if (currentRows.length) flush();
  return { tables, lastTable };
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
    let prevTableState = null;

    for (let i = 0; i < pageTexts.length; i++) {
      const pageNum = i + 1;
      const pageText = String(pageTexts[i] || '').trim();
      const lines = pageText.split(/\r?\n/);
      const isTocPage = isTableOfContentsOrIndexPage(pageText);
      const sectionHeading = detectHeading(lines);
      const sectionType = isTocPage ? 'index' : classifySectionType(pageText);
      const scope = detectPageScope(pageText, lines);
      const continuationFooterScope = detectContinuationFooterScope(pageText);
      const currency = detectCurrency(pageText);
      const unit = detectUnit(pageText, 'revenue');
      const periods = extractPeriods(pageText);
      let pageTables = [];
      if (isTocPage) {
        prevTableState = null;
      } else {
        const tableOut = extractTablesFromText(pageText, pageNum, prevTableState, {
          sectionType,
          pageScope: scope,
        });
        pageTables = tableOut.tables;
        prevTableState = { lastTable: tableOut.lastTable };
        tables.push(...pageTables);
      }

      const currencyHeadings = [];
      if (currency) currencyHeadings.push({ currency, unit });
      if (pageText.length < 40) lowTextPages += 1;

      pages.push({
        page: pageNum,
        text: pageText,
        character_count: pageText.length,
        section_heading: sectionHeading,
        section_type: sectionType,
        is_toc_page: isTocPage,
        reporting_scope: scope,
        scope_source: scope ? 'page_header' : 'unknown',
        continuation_footer_scope: continuationFooterScope,
        detected_periods: periods,
        currency_headings: currencyHeadings,
        table_count: pageTables.length,
        low_text_warning: pageText.length < 40,
      });
    }

    // Generic two-pass scope enrichment for multi-page financial statements:
    // Pass A: forward-propagate explicit section-divider scope ("Standalone/Consolidated Financial Statements").
    // Pass B: backward-propagate continuation page scope/footer scope to its immediately preceding statement page.
    const tablesByPage = new Map();
    for (const tbl of tables) {
      if (!tablesByPage.has(tbl.page)) tablesByPage.set(tbl.page, []);
      tablesByPage.get(tbl.page).push(tbl);
    }
    const propagateScopeToUnknownTables = (pageNum, scopeVal, srcVal) => {
      const pTbls = tablesByPage.get(pageNum) || [];
      for (const tbl of pTbls) {
        if (tbl.is_multi_scope) continue;
        if (!tbl.scope || tbl.scope === 'unknown') {
          tbl.scope = scopeVal;
          tbl.scope_source = srcVal;
        }
      }
    };

    // Pass A: Section-divider forward propagation
    let sectionDividerScope = null;
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      const nonEmptyLines = String(p.text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const topDividerText = nonEmptyLines.slice(0, 10).join(' ');
      const isSectionDivider = (p.is_toc_page || nonEmptyLines.length <= 20)
        && /\b(standalone|consolidated)\s+financial\s+statements?\b/i.test(topDividerText);
      if (isSectionDivider) {
        const divScope = detectScope(topDividerText);
        if (divScope) {
          sectionDividerScope = divScope;
          continue;
        }
      }
      const pTbls = tablesByPage.get(p.page) || [];
      const hasMultiScopeTbl = pTbls.some((t) => t.is_multi_scope);
      if (hasMultiScopeTbl) {
        sectionDividerScope = null;
        continue;
      }
      if (p.reporting_scope && p.scope_source === 'page_header') {
        if (sectionDividerScope && p.reporting_scope !== sectionDividerScope) {
          // Contradictory explicit page header ends inherited section divider scope
          sectionDividerScope = null;
        }
      } else if (!p.reporting_scope && sectionDividerScope) {
        p.reporting_scope = sectionDividerScope;
        p.scope_source = 'inherited_section';
        propagateScopeToUnknownTables(p.page, sectionDividerScope, 'inherited_section');
      }
    }

    // Pass B: Continuation footer & pair backward propagation
    for (let i = 0; i < pages.length; i++) {
      const cur = pages[i];
      if (!cur.reporting_scope && cur.continuation_footer_scope && PRIMARY_STATEMENT_SECTIONS.has(cur.section_type)) {
        cur.reporting_scope = cur.continuation_footer_scope;
        cur.scope_source = 'inherited_continuation';
        propagateScopeToUnknownTables(cur.page, cur.continuation_footer_scope, 'inherited_continuation');
      }
      if (i + 1 >= pages.length) continue;
      const next = pages[i + 1];
      if (cur.reporting_scope || !PRIMARY_STATEMENT_SECTIONS.has(cur.section_type)) continue;
      const nextTop = String(next.text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 6).join(' ');
      const nextIsContinuation = CONTINUED_RE.test(nextTop) || next.section_type === cur.section_type;
      const nextScope = next.continuation_footer_scope || (next.scope_source === 'page_header' ? next.reporting_scope : null);
      if (nextIsContinuation && nextScope && ['standalone', 'consolidated'].includes(nextScope)) {
        cur.reporting_scope = nextScope;
        cur.scope_source = 'inherited_continuation';
        propagateScopeToUnknownTables(cur.page, nextScope, 'inherited_continuation');
      }
    }

    content = pages.map((p) => p.text).join('\n\n');
    const ocrRequired = !content.trim() || lowTextPages > 0;
    var docOcrRequired = ocrRequired;
    var docOcrAttempted = false;
    var docOcrAvailable = isGeminiConfigured();
    var docOcrStatus = ocrRequired ? (docOcrAvailable ? 'pending' : 'unavailable_no_key') : 'not_needed';
    var docOcrPagesRecovered = 0;

    if (ocrRequired && docOcrAvailable) {
      docOcrAttempted = true;
      const ocrOut = await ocrPdfWithGemini(buffer);
      docOcrStatus = ocrOut.status;
      if (ocrOut.status === 'ok' && ocrOut.pages.length) {
        const ocrByPage = new Map(ocrOut.pages.map((p) => [p.page, p.text]));
        for (let i = 0; i < pages.length; i++) {
          const p = pages[i];
          const ocrText = ocrByPage.get(p.page);
          if (ocrText && p.character_count < 40 && ocrText.length > p.character_count) {
            const oLines = ocrText.split(/\r?\n/);
            const oTables = extractTablesFromText(ocrText, p.page, null, {
              sectionType: classifySectionType(ocrText),
              pageScope: detectPageScope(ocrText, oLines),
            }).tables;
            tables.push(...oTables);
            pages[i] = {
              ...p,
              text: ocrText,
              character_count: ocrText.length,
              section_heading: detectHeading(oLines) || p.section_heading,
              section_type: classifySectionType(ocrText),
              reporting_scope: detectScope(ocrText) || p.reporting_scope,
              detected_periods: extractPeriods(ocrText),
              table_count: p.table_count + oTables.length,
              low_text_warning: false,
              ocr_recovered: true,
            };
            docOcrPagesRecovered += 1;
          }
        }
        content = pages.map((p) => p.text).join('\n\n');
        lowTextPages = pages.filter((p) => p.low_text_warning).length;
      } else if (ocrOut.error) {
        warnings.push(`OCR attempt returned "${ocrOut.status}": ${ocrOut.error}`);
      }
    }

    if (!content.trim()) {
      warnings.push(
        docOcrAvailable
          ? 'No selectable text could be extracted from this PDF even after OCR attempt.'
          : 'No selectable text could be extracted from this PDF. It appears to be scanned/image-only and requires GEMINI_API_KEY for OCR.',
      );
    } else if (lowTextPages > 0) {
      warnings.push(
        docOcrAvailable
          ? `${lowTextPages} of ${pages.length} page(s) still contained very little text (< 40 chars) after OCR inspection.`
          : `${lowTextPages} of ${pages.length} page(s) contained very little selectable text (< 40 chars); configure GEMINI_API_KEY to enable OCR recovery.`,
      );
    }
  } else if (ext === '.xlsx' || ext === '.csv') {
    var docOcrRequired = false;
    var docOcrAttempted = false;
    var docOcrAvailable = false;
    var docOcrStatus = 'not_needed';
    var docOcrPagesRecovered = 0;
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
        const hdrs = rows[0].map(String);
        const bodyRows = rows.slice(1).map((r) => r.map(String));
        const safeSlug = String(sheetName).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'sheet';
        tables.push({
          table_id: `tbl_sheet_${safeSlug}`,
          table_group_id: `tbl_sheet_${safeSlug}`,
          title: sheetName,
          page: null,
          sheet_name: sheetName,
          continued_from_table_id: null,
          continued_from_page: null,
          headers: hdrs,
          column_headings: hdrs,
          row_headings: bodyRows.map((r) => String(r[0] || '').trim()).filter(Boolean),
          rows: bodyRows,
          row_count: bodyRows.length,
          column_count: hdrs.length,
          detected_periods: extractPeriods(rows.slice(0, 6).map((r) => r.join(' ')).join(' ')),
          currency: detectCurrency(joined) || '',
          unit: detectUnit(joined, 'revenue') || '',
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
      ocr_available: Boolean(docOcrAvailable),
      ocr_attempted: Boolean(docOcrAttempted),
      ocr_status: docOcrStatus,
      ocr_pages_recovered: docOcrPagesRecovered,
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

const ZERO_ALLOWED_METRICS = new Set([
  'profit_after_tax',
  'profit_before_tax',
  'profit_before_exceptional_items',
  'net_profit',
  'operating_profit',
  'total_debt',
  'long_term_borrowings',
  'short_term_borrowings',
  'interest_expenses',
  'cash_generated_from_operations',
  'operating_cash_flow',
  'investing_cash_flow',
  'financing_cash_flow',
]);

const FOOTNOTE_MARKER_METRICS = new Set([
  'revenue',
  'operating_revenue',
  'total_income',
  'total_assets',
  'current_assets',
  'current_liabilities',
  'shareholders_equity',
  'free_cash_flow',
  'eps',
  'debt_to_equity_ratio',
]);

const NON_NEGATIVE_METRICS = new Set([
  'revenue',
  'operating_revenue',
  'total_income',
  'total_assets',
  'current_assets',
  'current_liabilities',
]);

const MULTI_NOTE_REF_RE = /^\d{1,2}(?:\.\d{1,2})*(?:\s*[,;]\s*|\s+and\s+)\d{1,2}(?:\.\d{1,2})*(?:(?:\s*[,;]\s*|\s+and\s+)\d{1,2}(?:\.\d{1,2})*)*$/i;
const DOTTED_NOTE_REF_RE = /^\d{1,2}(?:\.\d{1,2}){1,3}$/;

function isLikelyNoteReferenceCell(cellText, headerIsNote = false, metricName = '', isLeadingNoteCandidate = false) {
  const s = String(cellText || '').trim();
  if (!s) return false;
  if (headerIsNote) return true;
  if (/^(?:note|notes|sch\.?|schedule)\s*\d+[a-z0-9().,-]*/i.test(s)) return true;
  // Sub-clause note references like "24(a)", "2.18(b)" are always note numbers
  if (/^\d{1,2}(?:\.\d{1,2})?\([a-z0-9]+\)$/i.test(s)) return true;
  // Multi-note list references like "2.1, 2.2.2, and 2.3" or "2.5 and 2.17"
  if (metricName !== 'eps' && !RATIO_NAMES.has(metricName) && MULTI_NOTE_REF_RE.test(s)) return true;
  // Ind-AS / IFRS dotted note numbers like "2.18", "2.2.2", "3.4" ONLY when in a leading column before data cells
  // and NEVER on EPS or ratio metrics where values like "62.75", "1.03", "14.42" are real data!
  if (
    isLeadingNoteCandidate &&
    metricName !== 'eps' &&
    !RATIO_NAMES.has(metricName) &&
    DOTTED_NOTE_REF_RE.test(s)
  ) {
    return true;
  }
  // Parenthetical 1-2 digit bare footnote/superscript markers like "(1)", "(2)", "(3)", "(5)"
  if (/^\(\s*[1-9]\d?\s*\)$/.test(s) && (!metricName || FOOTNOTE_MARKER_METRICS.has(metricName))) return true;
  // Zero-padded 2-digit index/table references like "07", "08" without currency/decimal/unit
  if (/^0\d$/.test(s) && ['revenue', 'operating_revenue', 'total_income', 'total_assets', 'shareholders_equity'].includes(metricName)) return true;
  return false;
}

function mergeWrappedLines(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const cur = String(lines[i] || '').trim();
    if (!cur) continue;
    const next = String(lines[i + 1] || '').trim();
    const curHasNoDigits = !/\d/.test(cur);
    const curShortLabel = cur.length >= 4 && cur.length <= 48 && /^[A-Za-z][A-Za-z\s,&/-]+$/.test(cur);
    const nextCompletesLabel =
      next &&
      /^(?:operations?|activities|equivalents?|expenses?|income|profit|loss|assets?|liabilities|equity|borrowings?|costs?|tax(?:es)?|year|period|shareholders|owners|amorti[sz]ation|depreciation)/i.test(next) &&
      /\d/.test(next);
    if (curHasNoDigits && curShortLabel && nextCompletesLabel) {
      out.push(`${cur} ${next}`);
      i += 1;
      continue;
    }
    out.push(cur);
  }
  return out;
}

function extractMetricsFromLines(lines, contextMeta) {
  const extracted = [];
  const rejectedOut = Array.isArray(contextMeta.rejectedOut) ? contextMeta.rejectedOut : null;
  const pageTables = Array.isArray(contextMeta.pageTables) ? contextMeta.pageTables : [];
  let activeScope = contextMeta.scope || 'unknown';
  let activeScopeSource = contextMeta.scopeSource || (activeScope !== 'unknown' ? 'page_header' : 'unknown');
  let activeHeading = contextMeta.sectionHeading || '';
  let activeSectionType = contextMeta.sectionType || 'general';
  let activeCurrency = contextMeta.currency || '';
  let activeUnit = contextMeta.unit || '';
  let activeTableTitle = pageTables[0]?.title || contextMeta.tableTitle || null;
  let activeTableId = pageTables[0]?.table_id || contextMeta.tableId || null;
  let activeHeaders = Array.isArray(pageTables[0]?.headers) && pageTables[0].headers.length
    ? pageTables[0].headers
    : [];
  let activeDualScopeMap = pageTables[0]?.is_multi_scope && pageTables[0]?.column_scopes ? pageTables[0].column_scopes : null;
  let noteColumnIndex = -1;
  let activePeriods = contextMeta.headerPeriods?.length
    ? contextMeta.headerPeriods
    : contextMeta.docPeriods?.length
      ? contextMeta.docPeriods
      : [];

  const preparedLines = mergeWrappedLines(lines);

  const matchTableForRow = (rowLabel, rawLine) => {
    const cleanLabel = String(rowLabel || '').trim().toLowerCase();
    for (const tbl of pageTables) {
      if (cleanLabel && (tbl.row_headings || []).some((rh) => String(rh || '').trim().toLowerCase() === cleanLabel)) {
        return tbl;
      }
      if (tbl.rows?.some((r) => String(r.join(' | ')).trim() === String(rawLine || '').trim())) {
        return tbl;
      }
    }
    return pageTables.find((t) => t.table_id === activeTableId) || null;
  };

  for (let lineIdx = 0; lineIdx < preparedLines.length; lineIdx++) {
    const line = String(preparedLines[lineIdx] || '').trim();
    if (!line || line.length < 4) continue;

    // Detect side-by-side multi-scope super-header (e.g. "Particulars | Standalone | Consolidated")
    if (
      !FOOTNOTE_LINE_RE.test(line) &&
      /\bstandalone\b/i.test(line) &&
      /\bconsolidated\b/i.test(line) &&
      line.length < 180 &&
      !/\d{1,3}(?:,\d{2,3})+/.test(line) &&
      !METRIC_PATTERNS.some(([, re]) => re.test(line))
    ) {
      const lookahead = preparedLines.slice(lineIdx, lineIdx + 4).map((l) => (
        l.includes('|') ? l.split('|').map((c) => c.trim()) : (l.includes('\t') ? l.split(/\t+/).map((c) => c.trim()) : l.split(/\s{2,}/).map((c) => c.trim()))
      ));
      const detectedDual = detectDualScopeColumnMap(lookahead);
      if (detectedDual) {
        activeDualScopeMap = detectedDual;
        activeScope = 'mixed';
        activeScopeSource = 'table_header';
        continue;
      }
    }

    // Update running section heading, table title, scope, currency & unit context as we scan top-to-bottom.
    // Never let footnote/cross-reference lines mutate the active reporting scope.
    const lineScope = !FOOTNOTE_LINE_RE.test(line) ? detectScope(line) : null;
    if (lineScope && line.length < 110 && !/\d{3,}/.test(line)) {
      activeScope = lineScope;
      activeScopeSource = STATEMENT_TITLE_RE.test(line) ? 'section_heading' : 'inline_line';
      activeDualScopeMap = null;
    }
    if (TABLE_CAPTION_RE.test(line) && line.length <= 160 && !/\d{1,3}(?:,\d{2,3})+/.test(line)) {
      activeTableTitle = line;
      const matchedCaptionTbl = pageTables.find((t) => t.title && t.title.toLowerCase().startsWith(line.slice(0, 24).toLowerCase()));
      if (matchedCaptionTbl) {
        activeTableId = matchedCaptionTbl.table_id;
        if (matchedCaptionTbl.section_type && matchedCaptionTbl.section_type !== 'general') {
          activeSectionType = matchedCaptionTbl.section_type;
        }
        activeDualScopeMap = matchedCaptionTbl.is_multi_scope && matchedCaptionTbl.column_scopes ? matchedCaptionTbl.column_scopes : null;
      }
    }
    if (/^(?:standalone|consolidated|balance sheet|statement of profit|cash flow|notes to)/i.test(line) && line.length < 110) {
      activeHeading = line;
      const headingSection = classifySectionType(line);
      if (headingSection !== 'general') activeSectionType = headingSection;
    }
    const lineCur = detectCurrency(line);
    if (lineCur && /(?:in\s+crores?|in\s+cr\.?|in\s+lakhs?|in\s+lacs?|in\s+millions?|in\s+billions?|in\s+thousands?|₹|INR|USD|EUR|GBP)/i.test(line) && line.length < 140) {
      activeCurrency = lineCur;
      const detectedU = detectUnit(line, 'revenue');
      if (detectedU) activeUnit = detectedU;
    } else if (/\(\s*(?:in|₹\s*in|rs\.?\s*in)\s*(?:crores?|cr\.?|lakhs?|lacs?|millions?|billions?|thousands?)\s*\)/i.test(line)) {
      const detectedU = detectUnit(line, 'revenue');
      if (detectedU) activeUnit = detectedU;
    }

    // Track explicit column header array and "Note" column position in tabular headers
    if (line.includes('|') || line.includes('\t')) {
      const headerCells = (line.includes('|') ? line.split('|') : line.split(/\t+/)).map((c) => c.trim());
      const noteIdx = headerCells.findIndex((c) => /^(?:note|notes|note\s*no\.?|sch\.?|schedule)$/i.test(c));
      const lineWithoutYears = line.replace(/\b(?:FY\s*)?(?:19|20)\d{2}(?:\s*[-–]\s*(?:20)?\d{2})?\b/gi, '');
      if (noteIdx >= 0 && !/\d{3,}/.test(lineWithoutYears)) {
        noteColumnIndex = noteIdx;
      }
      const isHdrPeriods = extractPeriods(line).length >= 1 && !METRIC_PATTERNS.some(([, re]) => re.test(line)) && !/\d{1,3}(?:,\d{2,3})+/.test(line);
      if (isHdrPeriods) {
        activeHeaders = headerCells;
      }
    }

    const matchesMetricLabel = METRIC_PATTERNS.some(([, re]) => re.test(line));
    const rowPeriods = extractPeriods(line);
    if (rowPeriods.length >= 2 && !matchesMetricLabel && !/\d[\d,]*\.\d{2}/.test(line.replace(/20\d{2}/g, ''))) {
      if (!activeDualScopeMap) activePeriods = rowPeriods;
      continue;
    }

    for (const [metricName, regex, baseConfidence] of METRIC_PATTERNS) {
      if (!regex.test(line)) continue;

      // Line-level guard for cash flow net-change / FX translation lines mistakenly matching cash_and_cash_equivalents
      if (
        metricName === 'cash_and_cash_equivalents' &&
        /\b(?:net\s+(?:increase|decrease|change)\b|effect\s+of\s+exchange|translation\s+of\s+foreign\s+currency|increase\s+in\s+cash|decrease\s+in\s+cash)/i.test(line)
      ) {
        continue;
      }

      const matchedTblPrelim = matchTableForRow(line.match(regex)?.[0] || '', line);
      const rowDualMap = (matchedTblPrelim?.is_multi_scope && matchedTblPrelim?.column_scopes)
        ? matchedTblPrelim.column_scopes
        : activeDualScopeMap;

      let pairedEntries = [];
      let parsedTokens = [];
      let rowHeading = null;
      let columnHeadingsForTokens = [];
      let isDelimitedRow = false;
      if (line.includes('|') || line.includes('\t')) {
        isDelimitedRow = true;
        const delim = line.includes('|') ? '|' : /\t+/;
        const cells = line.split(delim).map((c) => c.trim());
        const labelIdx = cells.findIndex((c) => regex.test(c));
        if (labelIdx >= 0) {
          rowHeading = cells[labelIdx];
          const matchedTbl = matchTableForRow(rowHeading, line);
          const tblHdrs = matchedTbl?.headers?.length ? matchedTbl.headers : [];
          const tblPeriodCount = extractPeriods(tblHdrs.join(' ')).length;
          const activePeriodCount = extractPeriods(activeHeaders.join(' ')).length;
          const tblHeaders = activePeriodCount >= 2 && tblPeriodCount < 2 ? activeHeaders : (tblHdrs.length ? tblHdrs : activeHeaders);
          const isUsableColHeader = (h) => {
            const s = String(h || '').trim();
            if (!s) return false;
            if (/^\d{1,2}[,.)]?$/.test(s)) return false;
            if (/^(?:for\s+the\s+year\s+ended|march|december|june|september)/i.test(s) && !/\b20\d{2}\b/.test(s)) return false;
            return true;
          };
          const dataCells = cells.slice(labelIdx + 1);
          const expectedPeriodCount = Math.max(activePeriods.length, rowPeriods.length, 2);
          const candidateSlots = [];
          let periodSlot = 0;
          for (let ci = 0; ci < dataCells.length; ci++) {
            const absIdx = labelIdx + 1 + ci;
            const rawCell = dataCells[ci];
            const rawHdr = isUsableColHeader(tblHeaders[absIdx])
              ? tblHeaders[absIdx]
              : (isUsableColHeader(activeHeaders[absIdx]) ? activeHeaders[absIdx] : null);
            const headerIsNote =
              noteColumnIndex === absIdx ||
              /^(?:note|notes|note\s*no\.?|sch\.?|schedule)$/i.test(String(rawHdr || '').trim());
            if (headerIsNote) continue;
            const trimmedCell = rawCell.trim();
            const isDottedOrListNote = DOTTED_NOTE_REF_RE.test(trimmedCell) || MULTI_NOTE_REF_RE.test(trimmedCell);
            const remainingCells = dataCells.slice(ci + 1);
            const restHasMonetary = remainingCells.some((rc) => /[,]/.test(rc) || Math.abs(parseFinancialNumber(rc)?.value || 0) >= 100);
            const restHasTwoDataSlots = remainingCells.filter((rc) => parseFinancialNumber(rc) || /^[-–—]+$/.test(rc.trim())).length >= 2;
            const isLeadingNote = ci === 0 && dataCells.length >= 3 && (
              restHasMonetary ||
              (isDottedOrListNote && restHasTwoDataSlots && (noteColumnIndex >= 0 || dataCells.length > expectedPeriodCount))
            );
            if (!rowDualMap && isLikelyNoteReferenceCell(rawCell, false, metricName, isLeadingNote)) {
              // Preserve slot index so subsequent columns (e.g. FY2024) never shift left into FY2025!
              if (!isLeadingNote) {
                candidateSlots.push({ parsed: null, rawCell, absIdx, colHeader: rawHdr, periodSlot });
                periodSlot += 1;
              }
              continue;
            }
            const parsed = parseFinancialNumber(rawCell);
            if (parsed) {
              candidateSlots.push({ parsed, rawCell, absIdx, colHeader: rawHdr, periodSlot });
              periodSlot += 1;
            } else if (/^[-–—]+$/.test(trimmedCell)) {
              // Preserve dash placeholder slot so column alignment stays exact
              candidateSlots.push({ parsed: null, rawCell, absIdx, colHeader: rawHdr, periodSlot });
              periodSlot += 1;
            }
          }
          const validOnly = candidateSlots.filter((c) => c.parsed);
          if (
            !rowDualMap &&
            validOnly.length >= 3 &&
            metricName !== 'eps' &&
            !RATIO_NAMES.has(metricName) &&
            (DOTTED_NOTE_REF_RE.test(validOnly[0].rawCell.trim()) || /^\d{1,2}$/.test(validOnly[0].rawCell.trim())) &&
            !validOnly[0].parsed.detected_currency &&
            !validOnly[0].parsed.detected_unit &&
            (
              validOnly.slice(1).every((c) => Math.abs(c.parsed.value) >= 100 || /[,]/.test(c.rawCell)) ||
              (DOTTED_NOTE_REF_RE.test(validOnly[0].rawCell.trim()) && validOnly.length > expectedPeriodCount)
            )
          ) {
            const dropIdx = candidateSlots.indexOf(validOnly[0]);
            if (dropIdx >= 0) {
              candidateSlots.splice(dropIdx, 1);
              candidateSlots.forEach((c, idx) => { c.periodSlot = idx; });
            }
          }
          parsedTokens = candidateSlots;
          columnHeadingsForTokens = candidateSlots.map((c) => c.colHeader);
        }
      } else {
        const match = line.match(regex);
        rowHeading = match ? match[0].trim() : null;
        const after = match ? line.slice(match.index + match[0].length) : line;
        pairedEntries = rowDualMap ? [] : parseInlinePeriodValuePairs(after);
        if (!pairedEntries.length) {
          let cleanedAfter = stripExplicitPeriodTokens(after);
          // Strip leading Ind-AS/IFRS note references (single dotted or multi-note list) before numeric tokenization
          if (!rowDualMap && metricName !== 'eps' && !RATIO_NAMES.has(metricName)) {
            const leadStripped = cleanedAfter.replace(/^\s*(?:\d{1,2}(?:\.\d{1,2})*(?:\s*[,;]\s*|\s+and\s+)\d{1,2}(?:\.\d{1,2})*(?:(?:\s*[,;]\s*|\s+and\s+)\d{1,2}(?:\.\d{1,2})*)*|\d{1,2}(?:\.\d{1,2}){1,3})\s+/i, '');
            if (leadStripped !== cleanedAfter) {
              const tailDataMatches = leadStripped.match(/\(\s*[-+]?\s*[₹$€£]?\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?[₹$€£]?\s*\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|[-+]?[₹$€£]?\s*\d+(?:\.\d+)?|(?<!\w)[-–—](?!\w)/g) || [];
              if (tailDataMatches.length >= 2) {
                cleanedAfter = leadStripped;
              }
            }
          }
          const numMatches = cleanedAfter.match(/\(\s*[-+]?\s*[₹$€£]?\s*[\d,]+(?:\.\d+)?\s*\)|[-+]?[₹$€£]?\s*\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|[-+]?[₹$€£]?\s*\d+(?:\.\d+)?|(?<!\w)[-–—](?!\w)/g) || [];
          const expectedPeriodCount = Math.max(activePeriods.length, rowPeriods.length, 2);
          if (rowDualMap) {
            parsedTokens = numMatches.map((tok, slot) => {
              const trimmed = tok.trim();
              if (/^[-–—]+$/.test(trimmed)) return { parsed: null, tok: trimmed, colHeader: null, periodSlot: slot };
              const parsed = parseFinancialNumber(trimmed);
              return { parsed, tok: trimmed, colHeader: null, periodSlot: slot };
            });
          } else {
            const filtered = numMatches
              .map((tok, idx) => ({ tok: tok.trim(), parsed: /^[-–—]+$/.test(tok.trim()) ? null : parseFinancialNumber(tok), idx }))
              .filter(({ tok, parsed, idx }) => {
                if (!parsed) return false;
                const isLeadingNote = idx === 0 && numMatches.length >= 3 && numMatches.slice(1).some((nt) => /[,]/.test(nt) || Math.abs(parseFinancialNumber(nt)?.value || 0) >= 100);
                if (isLikelyNoteReferenceCell(tok, false, metricName, isLeadingNote) && (numMatches.length >= 2 || /^\(\s*[1-9]\d?\s*\)$/.test(tok) || /^0\d$/.test(tok))) return false;
                const strVal = String(Math.trunc(Math.abs(parsed.value)));
                if (rowPeriods.includes(strVal) && !parsed.detected_unit && !parsed.detected_currency) return false;
                if (parsed.value >= 1990 && parsed.value <= 2039 && numMatches.length > 2 && !parsed.detected_unit && !parsed.detected_currency) return false;
                return true;
              });
            if (
              filtered.length >= 3 &&
              metricName !== 'eps' &&
              !RATIO_NAMES.has(metricName) &&
              (DOTTED_NOTE_REF_RE.test(filtered[0].tok) || /^\d{1,2}$/.test(filtered[0].tok)) &&
              !filtered[0].parsed.detected_currency &&
              !filtered[0].parsed.detected_unit &&
              (
                filtered.slice(1).every((c) => Math.abs(c.parsed.value) >= 100 || /[,]/.test(c.tok)) ||
                (DOTTED_NOTE_REF_RE.test(filtered[0].tok) && filtered.length > expectedPeriodCount)
              )
            ) {
              filtered.shift();
            }
            parsedTokens = filtered.map((f, slot) => ({ parsed: f.parsed, tok: f.tok, colHeader: null, periodSlot: slot }));
          }
        }
      }

      const activeHeaderHasMultiPeriods = extractPeriods(activeHeaders.join(' ')).length >= 2;
      let workItems = [];
      if (rowDualMap) {
        const expectedLen = rowDualMap.expectedDataCount;
        const canAlignExact = !rowDualMap.ambiguous && expectedLen >= 2 && parsedTokens.length === expectedLen;
        if (!canAlignExact) {
          if (rejectedOut && parsedTokens.some((t) => t?.parsed)) {
            rejectedOut.push({
              name: metricName,
              original_metric_name: metricName,
              original_label: rowHeading || null,
              value: parsedTokens.find((t) => t?.parsed)?.parsed?.value ?? null,
              original_value: parsedTokens.map((t) => t?.rawCell || t?.tok).filter(Boolean).join(' | '),
              reporting_scope: 'mixed',
              scope_source: 'table_header',
              statement_type: matchedTblPrelim?.section_type || activeSectionType || 'general',
              page: contextMeta.page ?? null,
              table_id: matchedTblPrelim?.table_id || activeTableId || null,
              row: rowHeading,
              source_text: line.slice(0, 320),
              rejection_reason: 'ambiguous_multi_scope_column',
            });
          }
          break;
        }
        workItems = parsedTokens
          .map((slotItem, idx) => {
            const slotMeta = rowDualMap.slots[idx];
            if (!slotMeta || slotMeta.isPercentChange || !slotItem?.parsed) return null;
            return {
              period: slotMeta.period || 'Unspecified period',
              colHeader: slotMeta.colHeader || slotMeta.rawPeriod || null,
              parsed: slotItem.parsed,
              reporting_scope: slotMeta.scope,
              scope_source: 'table_header',
            };
          })
          .filter(Boolean);
      } else if (pairedEntries.length) {
        workItems = pairedEntries.slice(0, 4).map((item) => ({ ...item, colHeader: item.period || null }));
      } else {
        workItems = parsedTokens
          .slice(0, Math.min(parsedTokens.length, Math.max(activePeriods.length, rowPeriods.length, 2), 4))
          .filter((slotItem) => slotItem && slotItem.parsed)
          .map((slotItem) => {
            const slot = slotItem.periodSlot ?? 0;
            const slotPeriod = rowPeriods[slot] || activePeriods[slot] || '';
            const hdrPeriod = activeHeaderHasMultiPeriods && slotItem.colHeader ? extractPeriods(slotItem.colHeader)[0] : '';
            const resolvedPeriod = slotPeriod || hdrPeriod || 'Unspecified period';
            return {
              period: resolvedPeriod,
              colHeader: slotItem.colHeader || slotPeriod || null,
              parsed: slotItem.parsed,
            };
          });
      }

      if (!workItems.length) continue;

      const matchedTbl = matchTableForRow(rowHeading, line);
      const resolvedTableTitle = matchedTbl?.title || activeTableTitle || activeHeading || null;
      const resolvedTableId = matchedTbl?.table_id || activeTableId || null;

      for (const item of workItems) {
        const parsed = item.parsed;
        if (!Number.isFinite(parsed.value)) continue;
        if (parsed.value === 0 && !ZERO_ALLOWED_METRICS.has(metricName)) continue;

        const rawPeriod = item.period || 'Unspecified period';
        const canonP = canonicalizePeriodLabel(rawPeriod, line);
        const period = canonP.label;
        const resolvedUnit = parsed.detected_unit || detectUnit(line, metricName) || matchedTbl?.unit || activeUnit || (metricName === 'eps' ? 'per share' : '');
        const resolvedCurrency = RATIO_NAMES.has(metricName)
          ? ''
          : (parsed.detected_currency || detectCurrency(line) || matchedTbl?.currency || activeCurrency || contextMeta.currency || '');

        // Skip non-ratio monetary metrics when value/row/table unit is a percentage (e.g. concentration % tables)
        const isRatioOrPctMetric = RATIO_NAMES.has(metricName) || metricName === 'eps' || /_margin$|_ratio$|_growth$/i.test(metricName);
        if (!isRatioOrPctMetric) {
          const pctValue = /%$/.test(String(parsed.original_value || '').trim());
          const hdrOrTableCtx = [item.colHeader || '', matchedTbl?.title || '', ...(matchedTbl?.headers || [])].join(' ');
          const pctTableOnly = /\(\s*(?:in\s*)?%\s*\)/i.test(hdrOrTableCtx) && !parsed.detected_currency && !['crore', 'lakh', 'million', 'billion', 'thousand'].includes(parsed.detected_unit || '');
          const pctRowLabel = /\b(?:as\s+(?:a\s+)?%|percentage\s+of|in\s*%|\(%\)|%\s+of\s+revenue)\b/i.test(line) && !parsed.detected_currency;
          if (pctValue || pctTableOnly || pctRowLabel) {
            if (rejectedOut) {
              rejectedOut.push({
                name: metricName,
                original_metric_name: metricName,
                original_label: rowHeading || null,
                value: parsed.value,
                original_value: parsed.original_value,
                unit: '%',
                period,
                reporting_scope: item.reporting_scope || activeScope || 'unknown',
                scope_source: item.scope_source || activeScopeSource || 'unknown',
                statement_type: matchedTbl?.section_type || activeSectionType || 'general',
                page: contextMeta.page ?? null,
                table_id: resolvedTableId,
                row: rowHeading,
                source_text: line.slice(0, 320),
                rejection_reason: 'percentage_collision_non_ratio_metric',
              });
            }
            continue;
          }
        }

        // Prioritize column-level scope (dual-scope tables), then explicit table-header/title scope, then running/page scope
        const itemHasExplicitScope = Boolean(item.reporting_scope && ['standalone', 'consolidated'].includes(item.reporting_scope));
        const tblHasExplicitScope = Boolean(
          !matchedTbl?.is_multi_scope &&
          matchedTbl &&
          matchedTbl.scope &&
          matchedTbl.scope !== 'unknown' &&
          ['table_title', 'table_header', 'table_body'].includes(matchedTbl.scope_source)
        );
        const scope = itemHasExplicitScope
          ? item.reporting_scope
          : (tblHasExplicitScope
            ? matchedTbl.scope
            : (activeScope !== 'unknown' ? activeScope : (matchedTbl?.is_multi_scope ? 'unknown' : (matchedTbl?.scope || 'unknown'))));
        const scopeSource = itemHasExplicitScope
          ? (item.scope_source || 'table_header')
          : (tblHasExplicitScope
            ? matchedTbl.scope_source
            : (activeScope !== 'unknown' ? activeScopeSource : (matchedTbl?.is_multi_scope ? 'unknown' : (matchedTbl?.scope_source || 'unknown'))));
        const statementType = matchedTbl?.section_type && matchedTbl.section_type !== 'general'
          ? matchedTbl.section_type
          : (activeSectionType || 'general');

        const norm = RATIO_NAMES.has(metricName)
          ? { normalized_value: parsed.value, normalization_factor: 1, unit_normalized: true, unit_ambiguous: false }
          : normalizeUnitValue(parsed.value, resolvedUnit, false);
        const unitAmbiguous = !RATIO_NAMES.has(metricName) && (!resolvedUnit || !norm.unit_normalized || (parsed.unit_ambiguous && !activeUnit));
        const implausibleNegative = NON_NEGATIVE_METRICS.has(metricName) && parsed.value < 0;

        let confidence = baseConfidence;
        if (period === 'Unspecified period') confidence -= 0.15;
        if (scope === 'unknown') confidence -= 0.08;
        if (!RATIO_NAMES.has(metricName) && !resolvedCurrency) confidence -= 0.07;
        if (!RATIO_NAMES.has(metricName) && !resolvedUnit) confidence -= 0.12;
        else if (unitAmbiguous) confidence -= 0.06;
        if (implausibleNegative) confidence -= 0.25;
        confidence = Math.max(0.3, Math.min(0.99, Math.round(confidence * 100) / 100));

        const validationNotes = [];
        if (unitAmbiguous) validationNotes.push('Unit missing or ambiguous; verify scale before cross-statement comparison.');
        if (implausibleNegative) validationNotes.push('Negative value on non-negative statement metric; verify row is not a working-capital/adjustment line.');

        const record = {
          name: metricName,
          original_metric_name: metricName,
          original_label: rowHeading || null,
          ...(metricName === 'profit_after_tax' ? { aliases: ['net_profit'] } : {}),
          value: parsed.value,
          original_value: parsed.original_value,
          currency: resolvedCurrency,
          unit: resolvedUnit,
          normalized_value: norm.normalized_value,
          normalization_factor: norm.normalization_factor,
          unit_normalized: norm.unit_normalized,
          unit_ambiguous: unitAmbiguous,
          raw_period: rawPeriod,
          reporting_period: period,
          period,
          canonical_period_id: canonP.canonicalId,
          reporting_scope: scope,
          scope_source: scopeSource,
          statement_type: statementType,
          document_id: contextMeta.documentId,
          source: contextMeta.filename,
          extraction_method: 'deterministic_table_parser',
          page: contextMeta.page ?? null,
          sheet: contextMeta.sheet ?? null,
          table: resolvedTableTitle,
          table_id: resolvedTableId,
          row: rowHeading,
          column: item.colHeader || rawPeriod,
          section_heading: activeHeading || resolvedTableTitle || null,
          source_text: line.slice(0, 320),
          extraction_confidence: confidence,
          validation_status: (unitAmbiguous || implausibleNegative) ? 'review_required' : 'pending',
          validation_notes: validationNotes,
        };
        record.evidence = buildEvidenceObject(record, contextMeta.filename, contextMeta.documentId);
        extracted.push(record);
      }
      break;
    }
  }

  return extracted;
}

const LLM_EXTRACTION_SCHEMA = {
  type: 'object',
  properties: {
    metrics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Canonical metric key such as operating_revenue, revenue, operating_expenses, ebitda, ebit, profit_before_tax, profit_after_tax, net_profit, total_assets, total_liabilities, current_assets, current_liabilities, shareholders_equity, total_debt, cash_and_cash_equivalents, operating_cash_flow, investing_cash_flow, financing_cash_flow, interest_expenses, eps' },
          value: { type: 'number', description: 'Exact numeric value as reported (negative for losses/outflows).' },
          original_value: { type: 'string', description: 'Exact numeric token string copied verbatim from the source text.' },
          currency: { type: 'string', description: 'ISO currency code e.g. INR, USD, EUR, GBP.' },
          unit: { type: 'string', description: 'Scale unit: crore, lakh, million, billion, thousand, rupees, per share, %, or ratio.' },
          period: { type: 'string', description: 'Reporting period e.g. FY2025, FY2024, Q4 FY2025.' },
          reporting_scope: { type: 'string', description: 'consolidated or standalone (use unknown only if truly absent).' },
          page: { type: 'number', description: '1-based source page number if from PDF.' },
          sheet: { type: 'string', description: 'Sheet name if from XLSX/CSV.' },
          table: { type: 'string', description: 'Table title or caption e.g. Table 3 or Consolidated Statement of Profit and Loss.' },
          row: { type: 'string', description: 'Exact verbatim row heading label from the table.' },
          column: { type: 'string', description: 'Exact verbatim column heading e.g. FY2025 or 2025.' },
          source_text: { type: 'string', description: 'Exact verbatim line/row from the source text supporting this value.' },
        },
        required: ['name', 'value', 'original_value', 'period', 'reporting_scope', 'source_text'],
      },
    },
  },
  required: ['metrics'],
};

const ALLOWED_LLM_METRIC_NAMES = new Set([
  'operating_revenue',
  'other_operating_revenue',
  'cost_of_sales',
  'deferred_revenue',
  'unbilled_revenue',
  'total_income',
  'revenue',
  'operating_expenses',
  'total_expenses',
  'employee_expenses',
  'other_expenses',
  'depreciation',
  'ebitda',
  'ebit',
  'operating_profit',
  'gross_profit',
  'profit_before_exceptional_items',
  'profit_before_tax',
  'profit_after_tax',
  'net_profit',
  'interest_expenses',
  'total_assets',
  'non_current_assets',
  'other_current_assets',
  'current_assets',
  'total_liabilities',
  'non_current_liabilities',
  'other_current_liabilities',
  'current_liabilities',
  'shareholders_equity',
  'total_debt',
  'long_term_borrowings',
  'short_term_borrowings',
  'cash_and_cash_equivalents',
  'cash_and_bank_balances',
  'closing_cash_balance',
  'cash_generated_from_operations',
  'operating_cash_flow',
  'investing_cash_flow',
  'financing_cash_flow',
  'free_cash_flow',
  'eps',
  'profit_margin',
  'operating_margin',
  'current_ratio',
  'debt_to_equity_ratio',
]);

function selectStatementSectionsForLLM(doc) {
  const maxPages = Math.max(2, Math.min(Number(process.env.MAX_LLM_EXTRACTION_PAGES) || 12, 30));
  const scored = [];
  for (const page of doc.pages || []) {
    const txt = String(page.text || '');
    if (txt.length < 40) continue;
    let score = 0;
    if (['profit_and_loss', 'balance_sheet', 'cash_flow_statement'].includes(page.section_type)) score += 6;
    if (page.table_count > 0) score += 3;
    const metricHits = METRIC_PATTERNS.filter(([, re]) => re.test(txt)).length;
    score += Math.min(metricHits * 2, 12);
    if (score >= 4) scored.push({ kind: 'page', page: page.page, sheet: null, text: txt.slice(0, 6000), scope: page.reporting_scope || null, score });
  }
  for (const sheet of doc.sheets || []) {
    const txt = (sheet.rows || []).slice(0, 120).map((r) => r.join(' | ')).join('\n');
    if (txt.length < 25) continue;
    const metricHits = METRIC_PATTERNS.filter(([, re]) => re.test(txt)).length;
    const score = metricHits * 2 + (['profit_and_loss', 'balance_sheet', 'cash_flow_statement'].includes(sheet.section_type) ? 6 : 2);
    if (score >= 3) scored.push({ kind: 'sheet', page: null, sheet: sheet.sheet_name, text: txt.slice(0, 6000), scope: sheet.reporting_scope || null, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, maxPages);
}

async function extractMetricsWithLLM(doc, documentId, { userId = null, skipLlmExtraction = false } = {}) {
  if (skipLlmExtraction) {
    return { metrics: [], status: 'skipped_by_option', provider: null, model: null, pages_scanned: 0, error: null, repaired_json: false };
  }
  if (!hasConfiguredProvider()) {
    return { metrics: [], status: 'skipped_no_provider', provider: null, model: null, pages_scanned: 0, error: null, repaired_json: false };
  }

  const sections = selectStatementSectionsForLLM(doc);
  if (!sections.length) {
    return { metrics: [], status: 'skipped_no_statement_sections', provider: null, model: null, pages_scanned: 0, error: null, repaired_json: false };
  }

  const extracted = [];
  let providerUsed = null;
  let modelUsed = null;
  let lastError = null;
  let repairedAny = false;
  let batchesRun = 0;

  // Batch up to 3 statement sections per call to stay well within output-token budgets
  for (let i = 0; i < sections.length; i += 3) {
    const batch = sections.slice(i, i + 3);
    const payloadText = batch
      .map((s) => `=== ${s.page ? `PAGE ${s.page}` : `SHEET "${s.sheet}"`}${s.scope ? ` (${s.scope})` : ''} ===\n${s.text}`)
      .join('\n\n');
    try {
      batchesRun += 1;
      const res = await complete(documentId, 'financial_extraction_structured', {
        messages: [
          {
            role: 'system',
            content:
              'Extract ALL explicitly reported financial statement metrics from the provided text. ' +
              'Return strict JSON with exact shape: { "metrics": [ { "name": "<canonical>", "value": 1234.5, "original_value": "1,234.5", "currency": "INR", "unit": "crore", "period": "FY2025", "reporting_scope": "consolidated", "page": 1, "sheet": null, "source_text": "exact line from document" } ] }. ' +
              `Allowed canonical names: ${[...ALLOWED_LLM_METRIC_NAMES].join(', ')}. ` +
              'NEVER invent values, NEVER confuse Ind-AS/IFRS note numbers (e.g. "2.18", "Note 24") with financial values, ' +
              'NEVER merge "cash generated from operations" (cash_generated_from_operations) with "net cash generated from operating activities" (operating_cash_flow), ' +
              'NEVER merge "cash and bank balances" (cash_and_bank_balances) with "cash and cash equivalents" (cash_and_cash_equivalents), ' +
              'NEVER map non-current or other current assets/liabilities to current_assets/current_liabilities, ' +
              'preserve exact sign (parentheses = negative), copy original_value verbatim, and include exact reporting_scope ("consolidated" or "standalone"), currency, unit (crore/lakh/million/billion/thousand/rupees/per share/%/ratio), period (e.g. FY2025, FY2024), page/sheet, and verbatim source_text.',
          },
          {
            role: 'user',
            content: `Filename: ${doc.filename}\n\n${payloadText}`,
          },
        ],
        temperature: 0.0,
        maxCompletionTokens: 2800,
        userId,
        jsonSchema: LLM_EXTRACTION_SCHEMA,
        jsonMode: true,
        thinkingLevel: 'low',
      });
      providerUsed = res.provider || providerUsed;
      modelUsed = res.model || modelUsed;
      const parsed = parseRobustJson(res.text);
      if (parsed.repaired) repairedAny = true;
      if (!parsed.parsed || !Array.isArray(parsed.parsed.metrics)) {
        lastError = parsed.error || 'LLM returned non-array metrics payload.';
        continue;
      }
      for (const raw of parsed.parsed.metrics) {
        const cleanName = String(raw?.name || '').trim().toLowerCase().replace(/\s+/g, '_');
        if (!ALLOWED_LLM_METRIC_NAMES.has(cleanName)) continue;
        const val = Number(raw?.value);
        if (!Number.isFinite(val)) continue;
        const unit = String(raw?.unit || '').trim().toLowerCase();
        const currency = RATIO_NAMES.has(cleanName) ? '' : String(raw?.currency || '').trim().toUpperCase();
        const period = String(raw?.period || '').trim();
        const scope = ['consolidated', 'standalone'].includes(String(raw?.reporting_scope || '').trim().toLowerCase())
          ? String(raw.reporting_scope).trim().toLowerCase()
          : 'unknown';
        const srcText = String(raw?.source_text || '').trim().slice(0, 320);
        if (!period || !srcText) continue;
        const norm = RATIO_NAMES.has(cleanName)
          ? { normalized_value: val, normalization_factor: 1, unit_normalized: true, unit_ambiguous: false }
          : normalizeUnitValue(val, unit, false);
        const unitAmbiguous = !RATIO_NAMES.has(cleanName) && (!unit || !norm.unit_normalized);
        const llmRec = {
          name: cleanName,
          value: val,
          original_value: String(raw?.original_value ?? val).trim(),
          currency,
          unit,
          normalized_value: norm.normalized_value,
          normalization_factor: norm.normalization_factor,
          unit_normalized: norm.unit_normalized,
          unit_ambiguous: unitAmbiguous,
          reporting_period: period,
          period,
          reporting_scope: scope,
          document_id: documentId,
          source: doc.filename,
          extraction_method: 'llm_structured',
          llm_provider: res.provider,
          llm_model: res.model,
          page: Number.isInteger(Number(raw?.page)) && Number(raw.page) > 0 ? Number(raw.page) : (batch[0].page ?? null),
          sheet: raw?.sheet ? String(raw.sheet) : (batch[0].sheet ?? null),
          table: raw?.table ? String(raw.table).trim() : null,
          row: raw?.row ? String(raw.row).trim() : null,
          column: raw?.column ? String(raw.column).trim() : period,
          section_heading: raw?.table ? String(raw.table).trim() : null,
          source_text: srcText,
          extraction_confidence: unitAmbiguous || scope === 'unknown' ? 0.62 : 0.86,
          validation_status: unitAmbiguous ? 'review_required' : 'pending',
          validation_notes: [`Extracted via ${res.provider || 'LLM'} structured JSON; subject to verbatim source verification.`],
        };
        llmRec.evidence = buildEvidenceObject(llmRec, doc.filename, documentId);
        extracted.push(llmRec);
      }
    } catch (err) {
      lastError = err?.message || 'Structured LLM extraction failed.';
    }
  }

  return {
    metrics: extracted,
    status: extracted.length ? 'success' : (lastError ? 'failed_fallback_deterministic' : 'empty_response'),
    provider: providerUsed,
    model: modelUsed,
    pages_scanned: sections.length,
    batches_run: batchesRun,
    repaired_json: repairedAny,
    error: lastError,
  };
}

const METRIC_HOME_STATEMENT = {
  operating_revenue: 'profit_and_loss',
  other_operating_revenue: 'profit_and_loss',
  cost_of_sales: 'profit_and_loss',
  deferred_revenue: 'balance_sheet',
  unbilled_revenue: 'balance_sheet',
  total_income: 'profit_and_loss',
  revenue: 'profit_and_loss',
  ebitda: 'profit_and_loss',
  ebit: 'profit_and_loss',
  operating_profit: 'profit_and_loss',
  gross_profit: 'profit_and_loss',
  profit_before_exceptional_items: 'profit_and_loss',
  profit_before_tax: 'profit_and_loss',
  profit_after_tax: 'profit_and_loss',
  net_profit: 'profit_and_loss',
  interest_expenses: 'profit_and_loss',
  employee_expenses: 'profit_and_loss',
  depreciation: 'profit_and_loss',
  other_expenses: 'profit_and_loss',
  operating_expenses: 'profit_and_loss',
  total_expenses: 'profit_and_loss',
  eps: 'profit_and_loss',
  total_assets: 'balance_sheet',
  non_current_assets: 'balance_sheet',
  other_current_assets: 'balance_sheet',
  current_assets: 'balance_sheet',
  total_liabilities: 'balance_sheet',
  non_current_liabilities: 'balance_sheet',
  other_current_liabilities: 'balance_sheet',
  current_liabilities: 'balance_sheet',
  shareholders_equity: 'balance_sheet',
  total_debt: 'balance_sheet',
  long_term_borrowings: 'balance_sheet',
  short_term_borrowings: 'balance_sheet',
  cash_and_cash_equivalents: 'balance_sheet',
  cash_and_bank_balances: 'balance_sheet',
  cash_generated_from_operations: 'cash_flow_statement',
  operating_cash_flow: 'cash_flow_statement',
  investing_cash_flow: 'cash_flow_statement',
  financing_cash_flow: 'cash_flow_statement',
  closing_cash_balance: 'cash_flow_statement',
};

const EXACT_CANONICAL_LABELS = new Set([
  'total assets',
  'total current assets',
  'total non-current assets',
  'total liabilities',
  'total current liabilities',
  'total non-current liabilities',
  'total equity',
  "total shareholders' equity",
  "shareholders' equity",
  'revenue from operations',
  'total revenue',
  'total income',
  'total expenses',
  'profit before tax',
  'profit after tax',
  'net profit',
  'cash and cash equivalents',
  'cash and bank balances',
  'cash generated from operations',
  'net cash generated by operating activities',
  'net cash generated from operating activities',
  'net cash from operating activities',
  'operating cash flow',
  'total debt',
  'total borrowings',
]);

const SCOPE_SOURCE_RANK = {
  table_title: 4,
  table_header: 4,
  page_header: 3,
  table_body: 3,
  section_heading: 2,
  inline_line: 2,
  inherited_continuation: 2,
  inherited_section: 2,
  inherited: 1,
  unknown: 0,
};

function computeCandidateAuthority(m) {
  const name = canonicalizeMetricName(m?.name || '');
  const home = METRIC_HOME_STATEMENT[name] || null;
  const stmt = String(m?.statement_type || 'general').toLowerCase().trim();
  let statementRank = 1;
  if (home && stmt === home) {
    statementRank = 3;
  } else if (stmt === 'financial_highlights') {
    statementRank = 2;
  } else if (['notes_to_accounts', 'auditor_report', 'annual_report', 'quarterly_statement'].includes(stmt)) {
    statementRank = 0;
  } else if (home && PRIMARY_STATEMENT_SECTIONS.has(stmt) && stmt !== home) {
    // Allow cross-statement disclosures only below the home primary statement (e.g. cash_and_cash_equivalents on Cash Flow vs Balance Sheet)
    statementRank = 1;
  }

  const scope = String(m?.reporting_scope || 'unknown').toLowerCase();
  const scopeSource = String(m?.scope_source || (scope === 'unknown' ? 'unknown' : 'page_header')).toLowerCase();
  const scopeRank = scope === 'unknown' ? 0 : (SCOPE_SOURCE_RANK[scopeSource] ?? 1);

  const rawLabel = String(m?.original_label || m?.row || '').toLowerCase().replace(/\s+/g, ' ').replace(/[:.;]+$/, '').trim();
  let labelExactRank = 0;
  if (EXACT_CANONICAL_LABELS.has(rawLabel)) {
    labelExactRank = 2;
  } else if (rawLabel && !/\b(?:other|segment|note|deferred|unbilled|restricted)\b/i.test(rawLabel)) {
    labelExactRank = 1;
  }

  const completenessRank =
    (m?.unit ? 0.1 : 0) +
    (m?.currency ? 0.05 : 0) +
    (m?.table_id ? 0.05 : 0) +
    (m?.extraction_method === 'deterministic_table_parser' ? 0.05 : 0);

  return {
    statementRank,
    scopeRank,
    labelExactRank,
    completenessRank: Math.round(completenessRank * 100) / 100,
    confidence: Number(m?.extraction_confidence) || 0,
  };
}

function compareCandidateAuthority(a, b) {
  const aa = a?.authority || computeCandidateAuthority(a);
  const bb = b?.authority || computeCandidateAuthority(b);
  if (bb.statementRank !== aa.statementRank) return bb.statementRank - aa.statementRank;
  if (bb.scopeRank !== aa.scopeRank) return bb.scopeRank - aa.scopeRank;
  if (bb.labelExactRank !== aa.labelExactRank) return bb.labelExactRank - aa.labelExactRank;
  if (bb.completenessRank !== aa.completenessRank) return bb.completenessRank - aa.completenessRank;
  return bb.confidence - aa.confidence;
}

function comparableCandidateNumeric(m) {
  if (!m) return null;
  if (m.unit_normalized && Number.isFinite(Number(m.normalized_value))) return Number(m.normalized_value);
  const norm = normalizeUnitValue(m.value, m.unit, false);
  if (norm.unit_normalized && norm.normalized_value !== null) return norm.normalized_value;
  return Number.isFinite(Number(m.value)) ? Number(m.value) : null;
}

async function runExtraction(doc, documentId, options = {}) {
  const docPeriods = extractPeriods(doc.content);
  const docScope = detectScope(doc.content) || 'unknown';
  const docCurrency = detectCurrency(doc.content) || '';
  const docUnit = detectUnit(doc.content, 'revenue') || '';
  const detMetrics = [];
  const parserRejected = [];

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
      const sheetTables = (doc.tables || []).filter((t) => t.sheet_name === sheet.sheet_name);
      const sheetScope = sheet.reporting_scope || docScope;
      const sheetScopeSource = sheet.reporting_scope ? 'page_header' : (docScope !== 'unknown' ? 'inherited' : 'unknown');
      detMetrics.push(
        ...extractMetricsFromLines(lines, {
          documentId,
          filename: doc.filename,
          sheet: sheet.sheet_name,
          page: null,
          sectionHeading: sheet.section_heading || sheet.sheet_name,
          sectionType: sheet.section_type || 'general',
          headerPeriods: headerPeriods.length ? headerPeriods : docPeriods,
          docPeriods,
          scope: sheetScope,
          scopeSource: sheetScopeSource,
          currency: detectCurrency(lines.join('\n')) || docCurrency,
          unit: detectUnit(lines.join('\n'), 'revenue') || docUnit,
          pageTables: sheetTables,
          rejectedOut: parserRejected,
        })
      );
    }
  } else if (doc.pages && doc.pages.length) {
    let carriedScope = docScope;
    let carriedSectionType = null;
    let carriedCurrency = docCurrency;
    let carriedUnit = docUnit;
    let carriedPeriods = docPeriods;
    for (const page of doc.pages) {
      const pageText = String(page.text || '');
      if (page.is_toc_page || isTableOfContentsOrIndexPage(pageText)) continue;
      const lines = pageText.split(/\r?\n/);
      const pageSectionType = page.section_type || 'general';
      const isPrimaryStmt = PRIMARY_STATEMENT_SECTIONS.has(pageSectionType);
      const isBoundarySection = ['auditor_report', 'notes_to_accounts', 'annual_report', 'quarterly_statement'].includes(pageSectionType);

      // Reset carried context on major section transitions so scope/periods never bleed across statements/notes
      if (isBoundarySection) {
        carriedScope = docScope;
        carriedSectionType = pageSectionType;
        carriedPeriods = docPeriods;
      } else if (isPrimaryStmt && carriedSectionType && pageSectionType !== carriedSectionType) {
        carriedPeriods = page.detected_periods?.length ? page.detected_periods : [];
        carriedCurrency = detectCurrency(pageText) || docCurrency;
        carriedUnit = detectUnit(pageText, 'revenue') || docUnit;
      }

      if (page.reporting_scope && carriedScope && carriedScope !== 'unknown' && page.reporting_scope !== carriedScope) {
        carriedPeriods = page.detected_periods?.length ? page.detected_periods : [];
      }

      const pageScope = page.reporting_scope || carriedScope || docScope;
      const pageScopeSource = page.reporting_scope
        ? (page.scope_source || 'page_header')
        : (carriedScope && carriedScope !== 'unknown' ? 'inherited' : 'unknown');
      const pageCur = detectCurrency(pageText) || carriedCurrency || docCurrency;
      const pageUnit = detectUnit(pageText, 'revenue') || carriedUnit || docUnit;
      const pagePeriods = page.detected_periods?.length ? page.detected_periods : carriedPeriods;
      if (isPrimaryStmt) {
        if (page.reporting_scope) carriedScope = page.reporting_scope;
        carriedSectionType = pageSectionType;
        if (detectCurrency(pageText)) carriedCurrency = detectCurrency(pageText);
        if (detectUnit(pageText, 'revenue')) carriedUnit = detectUnit(pageText, 'revenue');
        if (page.detected_periods?.length >= 2) carriedPeriods = page.detected_periods;
      }
      const pageTables = (doc.tables || []).filter((t) => t.page === page.page);
      detMetrics.push(
        ...extractMetricsFromLines(lines, {
          documentId,
          filename: doc.filename,
          page: page.page,
          sheet: null,
          sectionHeading: page.section_heading || '',
          sectionType: pageSectionType,
          headerPeriods: pagePeriods,
          docPeriods,
          scope: pageScope,
          scopeSource: pageScopeSource,
          currency: pageCur,
          unit: pageUnit,
          pageTables,
          rejectedOut: parserRejected,
        })
      );
    }
  } else if (doc.content) {
    detMetrics.push(
      ...extractMetricsFromLines(doc.content.split(/\r?\n/), {
        documentId,
        filename: doc.filename,
        page: null,
        sheet: null,
        sectionHeading: '',
        sectionType: classifySectionType(doc.content),
        headerPeriods: docPeriods,
        docPeriods,
        scope: docScope,
        scopeSource: docScope !== 'unknown' ? 'page_header' : 'unknown',
        currency: docCurrency,
        unit: docUnit,
        rejectedOut: parserRejected,
      })
    );
  }

  // Stage 2B: Real structured-JSON LLM extraction (supplements deterministic parsing when providers are configured)
  const llmResult = await extractMetricsWithLLM(doc, documentId, options);
  const allCandidates = [...detMetrics, ...(llmResult.metrics || [])].map((m) => ({
    ...m,
    authority: computeCandidateAuthority(m),
  }));

  // Authority-ranked deduplication preserving ALL extracted, superseded, rejected, and conflicting candidates.
  // Never allows a high-confidence candidate to override reporting scope or financial statement authority.
  const groups = new Map();
  for (const m of allCandidates) {
    const canonName = canonicalizeMetricName(m.name);
    const canonP = canonicalizePeriodLabel(m.raw_period || m.period || '', m.source_text || '');
    const key = `${canonName}|${canonP.canonicalId || m.period}|${m.reporting_scope}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }

  const uniqueMap = new Map();
  const reviewMetrics = [];
  const rejectedCandidates = [...parserRejected];
  const supersededCandidates = [];
  const snapshotCandidate = (m, extra = {}) => ({
    name: m.name,
    original_metric_name: m.original_metric_name || m.name,
    original_label: m.original_label || m.row || null,
    value: m.value,
    original_value: m.original_value ?? m.value,
    currency: m.currency || '',
    unit: m.unit || '',
    period: m.period,
    raw_period: m.raw_period || m.period,
    reporting_scope: m.reporting_scope || 'unknown',
    scope_source: m.scope_source || 'unknown',
    statement_type: m.statement_type || 'general',
    page: m.page ?? null,
    sheet: m.sheet ?? null,
    table_id: m.table_id || null,
    table: m.table || null,
    row: m.row || null,
    column: m.column || null,
    source_text: m.source_text || '',
    extraction_method: m.extraction_method || 'unknown',
    extraction_confidence: m.extraction_confidence ?? null,
    authority: m.authority || computeCandidateAuthority(m),
    ...extra,
  });

  for (const [key, list] of groups.entries()) {
    const sorted = [...list].sort(compareCandidateAuthority);
    const winner = { ...sorted[0] };
    const topAuth = winner.authority;
    const winnerNorm = comparableCandidateNumeric(winner);
    const conflictingValues = [];

    for (let i = 1; i < sorted.length; i++) {
      const cand = sorted[i];
      const candNorm = comparableCandidateNumeric(cand);
      const isDiff =
        winnerNorm !== null && candNorm !== null
          ? Math.abs(winnerNorm - candNorm) > 1e-6
          : winner.value !== cand.value;

      if (isDiff) {
        const sameAuthorityTier =
          cand.authority.statementRank === topAuth.statementRank &&
          cand.authority.scopeRank === topAuth.scopeRank;
        const reason = sameAuthorityTier
          ? `Conflicting value found for ${cand.name} (${cand.period}, ${cand.reporting_scope}): ${winner.original_value} (${winner.extraction_method || 'parser'}, p.${winner.page ?? '?'}) vs ${cand.original_value} (${cand.extraction_method || 'parser'}, p.${cand.page ?? '?'})`
          : `Superseded lower-authority candidate for ${cand.name} (${cand.period}, ${cand.reporting_scope}): ${cand.original_value} (stmt=${cand.statement_type}, scope_src=${cand.scope_source}) replaced by ${winner.original_value} (stmt=${winner.statement_type}, scope_src=${winner.scope_source})`;

        const conflictEntry = snapshotCandidate(cand, {
          validation_status: 'review_required',
          conflict_tier: sameAuthorityTier ? 'same_authority_conflict' : 'lower_authority_superseded',
          reason,
          rejection_reason: reason,
          superseded_by_value: winner.original_value ?? winner.value,
          superseded_by_page: winner.page ?? null,
          superseded_by_table_id: winner.table_id || null,
        });
        reviewMetrics.push(conflictEntry);
        rejectedCandidates.push(conflictEntry);
        if (sameAuthorityTier) {
          conflictingValues.push(snapshotCandidate(cand, { rejection_reason: reason }));
        }
      } else {
        supersededCandidates.push(
          snapshotCandidate(cand, {
            rejection_reason: 'duplicate_identical_value',
            superseded_by_page: winner.page ?? null,
            superseded_by_table_id: winner.table_id || null,
          })
        );
      }
    }

    if (conflictingValues.length > 0) {
      winner.has_duplicate_conflict = true;
      winner.validation_status = 'review_required';
      winner.conflicting_values = [snapshotCandidate(winner), ...conflictingValues];
      winner.validation_notes = [
        ...(winner.validation_notes || []),
        `Multiple equal-authority candidates disagreed for ${winner.name} (${winner.period}, ${winner.reporting_scope}); flagged for review.`,
      ];
    }

    uniqueMap.set(key, winner);
  }
  const dedupedMetrics = [...uniqueMap.values()];
  const foundNamesBeforeRetry = new Set(dedupedMetrics.map((m) => m.name));
  const coreTargets = ['revenue', 'operating_revenue', 'net_profit', 'profit_after_tax', 'total_assets', 'total_liabilities', 'shareholders_equity', 'operating_cash_flow'];
  const missingCore = coreTargets.filter((name) => {
    if (name === 'revenue' && foundNamesBeforeRetry.has('operating_revenue')) return false;
    if (name === 'operating_revenue' && foundNamesBeforeRetry.has('revenue')) return false;
    if (name === 'net_profit' && foundNamesBeforeRetry.has('profit_after_tax')) return false;
    if (name === 'profit_after_tax' && foundNamesBeforeRetry.has('net_profit')) return false;
    return !foundNamesBeforeRetry.has(name);
  });
  const conflictMetrics = [...new Set(reviewMetrics.map((r) => r.name).filter(Boolean))];

  // Stage 2C: Targeted re-extraction for missing core metrics or conflicting disclosures
  let targetedRuns = 0;
  let targetedRecovered = 0;
  let targetedStatus = 'not_needed';
  if (!options.skipLlmExtraction && hasConfiguredProvider() && (missingCore.length > 0 || conflictMetrics.length > 0)) {
    const focusNames = [...new Set([...missingCore, ...conflictMetrics])].slice(0, 8);
    const conflictPages = new Set(reviewMetrics.map((r) => r.page).filter((p) => Number.isInteger(Number(p))));
    const candidatePages = (doc.pages || [])
      .filter((p) => p.text && p.text.length >= 60)
      .filter((p) =>
        conflictPages.has(p.page) ||
        ['profit_and_loss', 'balance_sheet', 'cash_flow_statement', 'financial_highlights'].includes(p.section_type) ||
        /\b(revenue|net profit|total assets|total liabilities|equity|cash flow|operating profit)\b/i.test(p.text),
      )
      .slice(0, 3);

    if (candidatePages.length > 0 && focusNames.length > 0) {
      targetedRuns = 1;
      try {
        const snippetPayload = candidatePages
          .map((p) => `--- PAGE ${p.page} (${p.section_heading || p.section_type || 'statement'}) ---\n${String(p.text).slice(0, 4200)}`)
          .join('\n\n');
        const reRes = await complete(documentId, 'extraction_targeted_retry', {
          messages: [
            {
              role: 'system',
              content:
                `Perform targeted re-extraction ONLY for these missing or conflicting financial metrics: ${focusNames.join(', ')}. ` +
                'Return strict JSON: { "metrics": [ { "name": "<canonical>", "value": 1234.5, "original_value": "1,234.5", "currency": "INR", "unit": "crore", "period": "FY2025", "reporting_scope": "consolidated", "page": 1, "sheet": null, "source_text": "exact verbatim line" } ] }. ' +
                'NEVER invent values, skip Ind-AS/IFRS note numbers (e.g. 2.18), copy exact page and verbatim source_text.',
            },
            { role: 'user', content: `Filename: ${doc.filename}\n\n${snippetPayload}` },
          ],
          temperature: 0.0,
          maxCompletionTokens: 1600,
          userId: options.userId || null,
          jsonSchema: LLM_EXTRACTION_SCHEMA,
          jsonMode: true,
          thinkingLevel: 'low',
        });
        const parsed = parseRobustJson(reRes.text);
        const reList = Array.isArray(parsed.parsed?.metrics) ? parsed.parsed.metrics : [];
        for (const raw of reList) {
          const cleanName = String(raw?.name || '').trim().toLowerCase().replace(/\s+/g, '_');
          if (!ALLOWED_LLM_METRIC_NAMES.has(cleanName)) continue;
          const val = Number(raw?.value);
          const period = String(raw?.period || '').trim();
          const srcText = String(raw?.source_text || '').trim().slice(0, 320);
          if (!Number.isFinite(val) || !period || !srcText) continue;
          const scope = ['consolidated', 'standalone'].includes(String(raw?.reporting_scope || '').trim().toLowerCase())
            ? String(raw.reporting_scope).trim().toLowerCase()
            : 'unknown';
          const key = `${cleanName}|${period}|${scope}`;
          if (uniqueMap.has(key)) continue;
          const unit = String(raw?.unit || '').trim().toLowerCase();
          const currency = RATIO_NAMES.has(cleanName) ? '' : String(raw?.currency || '').trim().toUpperCase();
          const norm = RATIO_NAMES.has(cleanName)
            ? { normalized_value: val, normalization_factor: 1, unit_normalized: true, unit_ambiguous: false }
            : normalizeUnitValue(val, unit, false);
          const rec = {
            name: cleanName,
            value: val,
            original_value: String(raw?.original_value ?? val).trim(),
            currency,
            unit,
            normalized_value: norm.normalized_value,
            normalization_factor: norm.normalization_factor,
            unit_normalized: norm.unit_normalized,
            unit_ambiguous: !RATIO_NAMES.has(cleanName) && (!unit || !norm.unit_normalized),
            reporting_period: period,
            period,
            reporting_scope: scope,
            document_id: documentId,
            source: doc.filename,
            extraction_method: 'llm_structured',
            targeted_reextraction: true,
            llm_provider: reRes.provider,
            llm_model: reRes.model,
            page: Number.isInteger(Number(raw?.page)) && Number(raw.page) > 0 ? Number(raw.page) : (candidatePages[0].page ?? null),
            sheet: raw?.sheet ? String(raw.sheet) : null,
            table: raw?.table ? String(raw.table).trim() : null,
            row: raw?.row ? String(raw.row).trim() : null,
            column: raw?.column ? String(raw.column).trim() : period,
            source_text: srcText,
            extraction_confidence: scope === 'unknown' ? 0.62 : 0.84,
            validation_status: 'pending',
            validation_notes: ['Recovered via targeted re-extraction pass; subject to verbatim source verification.'],
          };
          rec.evidence = buildEvidenceObject(rec, doc.filename, documentId);
          uniqueMap.set(key, rec);
          targetedRecovered += 1;
        }
        targetedStatus = targetedRecovered > 0 ? 'recovered' : 'no_new_verified_matches';
      } catch {
        targetedStatus = 'failed_skipped';
      }
    }
  }

  const finalMetrics = [...uniqueMap.values()];
  const calculations = computeCalculations(finalMetrics);
  const foundNames = new Set(finalMetrics.map((m) => m.name));
  const missingMetrics = EXPECTED_CATEGORIES.filter((c) => !foundNames.has(c));

  return {
    status: finalMetrics.length ? 'success' : 'partial',
    source: doc.filename,
    metrics: finalMetrics,
    calculations,
    missing_metrics: missingMetrics,
    failed_sections: (doc.pages || [])
      .filter((p) => p.low_text_warning)
      .map((p) => ({ source: doc.filename, page: p.page, error: 'Low selectable text (< 40 characters); may be scanned image.' })),
    review_metrics: reviewMetrics,
    all_candidates: allCandidates.map((m) => snapshotCandidate(m)),
    rejected_candidates: rejectedCandidates,
    superseded_candidates: supersededCandidates,
    extraction_meta: {
      deterministic_candidates: detMetrics.length,
      llm_candidates: (llmResult.metrics || []).length,
      all_candidates_count: allCandidates.length,
      rejected_candidates_count: rejectedCandidates.length,
      superseded_candidates_count: supersededCandidates.length,
      llm_extraction_status: llmResult.status,
      llm_provider_used: llmResult.provider,
      llm_model_used: llmResult.model,
      llm_pages_scanned: llmResult.pages_scanned,
      llm_repaired_json: llmResult.repaired_json,
      llm_error: llmResult.error,
      targeted_reextraction_runs: targetedRuns,
      targeted_reextraction_recovered: targetedRecovered,
      targeted_reextraction_status: targetedStatus,
      merged_unique_metrics: finalMetrics.length,
      conflicts_detected: reviewMetrics.length,
    },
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
  // Never treat missing/empty units as compatible
  return null;
}

function computeCalculations(metrics) {
  const byBucket = new Map();
  for (const m of metrics) {
    if (m.has_duplicate_conflict || m.validation_status === 'review_required') continue;
    const key = `${m.period}|${m.reporting_scope}`;
    if (!byBucket.has(key)) byBucket.set(key, {});
    const bucket = byBucket.get(key);
    const existing = bucket[m.name];
    if (!existing || compareCandidateAuthority(m, existing) < 0) {
      bucket[m.name] = m;
    }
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
    if (!bucket.total_liabilities && bucket.non_current_liabilities && bucket.current_liabilities) {
      const ncl = bucket.non_current_liabilities;
      const cl = bucket.current_liabilities;
      if ((pair = comparableValuePair(ncl, cl)) && Number.isFinite(pair[0]) && Number.isFinite(pair[1]) && pair[0] >= 0 && pair[1] >= 0) {
        const sameExplicitUnit = Boolean(ncl.unit && cl.unit && ncl.unit === cl.unit);
        const derivedVal = sameExplicitUnit
          ? round2(Number(ncl.value) + Number(cl.value))
          : round2(pair[0] + pair[1]);
        const derivedUnit = sameExplicitUnit ? ncl.unit : 'base';
        const unitNormalized = sameExplicitUnit ? Boolean(ncl.unit_normalized && cl.unit_normalized) : true;
        const derivedBase = pair[0] + pair[1];
        let accountingCheckPassed = null;
        let accountingCheckDiff = null;
        const aePair = comparableValuePair(bucket.total_assets, bucket.shareholders_equity);
        if (aePair && Number.isFinite(aePair[0]) && Number.isFinite(aePair[1])) {
          const expectedBase = aePair[0] - aePair[1];
          const diffBase = derivedBase - expectedBase;
          accountingCheckPassed = Math.abs(diffBase) <= Math.max(1, Math.abs(expectedBase) * 0.005);
          const scaleFactor = sameExplicitUnit && ncl.normalization_factor ? Number(ncl.normalization_factor) : 1;
          accountingCheckDiff = round2(scaleFactor > 0 ? diffBase / scaleFactor : diffBase);
        }
        calcs.push({
          name: 'total_liabilities',
          value: derivedVal,
          period: ncl.period,
          unit: derivedUnit,
          currency: ncl.currency || cl.currency || '',
          reporting_scope: ncl.reporting_scope,
          scope_source: ncl.scope_source || 'inherited',
          is_derived: true,
          derivation_method: 'component_sum',
          formula: 'non_current_liabilities + current_liabilities',
          extraction_method: 'derived_from_validated',
          unit_normalized: unitNormalized,
          accounting_check_passed: accountingCheckPassed,
          accounting_check_diff: accountingCheckDiff,
          source_components: [
            { name: 'non_current_liabilities', value: ncl.value, unit: ncl.unit, period: ncl.period, reporting_scope: ncl.reporting_scope, page: ncl.page ?? null, original_label: ncl.original_label || ncl.row || null },
            { name: 'current_liabilities', value: cl.value, unit: cl.unit, period: cl.period, reporting_scope: cl.reporting_scope, page: cl.page ?? null, original_label: cl.original_label || cl.row || null },
          ],
          sources: [ncl, cl],
        });
      }
    }
  }
  return calcs;
}

// ============================================================
// Evidence Validation Against Actual Source Page / Sheet Text
// ============================================================
function runValidation(doc, extraction, documentId = '') {
  const validated = [];
  const rejected = [];
  const reviewRequired = [...(extraction.review_metrics || [])];
  const docId = documentId || doc.document_id || extraction.document_id || '';

  const pageMap = new Map((doc.pages || []).map((p) => [p.page, p.text]));
  const sheetMap = new Map((doc.sheets || []).map((s) => [s.sheet_name, s.rows.map((r) => r.join(' | ')).join('\n')]));
  const tableById = new Map((doc.tables || []).filter((t) => t.table_id).map((t) => [t.table_id, t]));

  for (const m of extraction.metrics || []) {
    const notes = [];
    const evBase = buildEvidenceObject(m, doc.filename, docId);
    if (!Number.isFinite(Number(m.value))) {
      rejected.push({ ...m, evidence: evBase, verification_status: 'REJECTED', validation_status: 'rejected', validation_notes: ['Non-finite numeric value.'], reason: 'Non-finite or invalid numeric value.' });
      continue;
    }
    if (!m.source || !m.source_text) {
      rejected.push({ ...m, evidence: evBase, verification_status: 'REJECTED', validation_status: 'rejected', validation_notes: ['Missing source citation or verbatim snippet.'], reason: 'Missing source citation or supporting evidence text.' });
      continue;
    }

    let sourceBody = null;
    if (m.page !== null && m.page !== undefined) {
      sourceBody = pageMap.get(m.page) ?? null;
      if (sourceBody === null) {
        rejected.push({ ...m, evidence: evBase, verification_status: 'REJECTED', validation_status: 'rejected', validation_notes: [`Cited page ${m.page} does not exist in document.`], reason: `Fabricated or invalid page reference: ${m.page}` });
        continue;
      }
      notes.push(`Page ${m.page} verified`);
    } else if (m.sheet) {
      sourceBody = sheetMap.get(m.sheet) ?? null;
      if (sourceBody === null) {
        rejected.push({ ...m, evidence: evBase, verification_status: 'REJECTED', validation_status: 'rejected', validation_notes: [`Cited sheet ${m.sheet} does not exist.`], reason: `Invalid sheet reference: ${m.sheet}` });
        continue;
      }
      notes.push(`Sheet "${m.sheet}" verified`);
    } else {
      sourceBody = doc.content || '';
    }

    const rawSnippet = String(m.original_value || '').replace(/[()]/g, '').trim();
    const compactBody = String(sourceBody || '').replace(/[\s,]+/g, '');
    const compactSnippet = rawSnippet.replace(/[\s,₹$€£]+/g, '').replace(/(?:crores?|cr\.?|lakhs?|lacs?|millions?|mn\.?|billions?|bn\.?)$/i, '');
    const exactHit = rawSnippet && sourceBody && sourceBody.includes(rawSnippet);
    const normalizedHit = compactSnippet && compactBody && compactBody.includes(compactSnippet);
    let tableCellVerified = false;
    if (m.table_id && tableById.has(m.table_id)) {
      const tbl = tableById.get(m.table_id);
      const tblText = [tbl.headers?.join(' | ') || '', ...(tbl.rows || []).map((r) => r.join(' | '))].join('\n').replace(/[\s,]+/g, '');
      if (compactSnippet && tblText.includes(compactSnippet)) {
        tableCellVerified = true;
        notes.push(`Structured table cell verified (${tbl.title || tbl.table_id})`);
      }
    }

    if (rawSnippet && sourceBody && !exactHit && !normalizedHit && !tableCellVerified) {
      if (m.extraction_method === 'llm_structured') {
        rejected.push({
          ...m,
          evidence: evBase,
          verification_status: 'REJECTED',
          validation_status: 'rejected',
          validation_notes: ['LLM-extracted token not matched in cited page/sheet text.'],
          reason: `Ungrounded LLM value "${rawSnippet}" not found on cited source.`,
        });
        continue;
      }
      reviewRequired.push({
        ...m,
        evidence: evBase,
        verification_status: 'NEEDS_REVIEW',
        validation_status: 'review_required',
        validation_notes: ['Original formatted value token not matched verbatim on cited page/sheet.'],
        reason: 'Raw value token requires analyst verification against source.',
      });
    } else {
      notes.push(exactHit ? 'Original value verified verbatim' : 'Original value verified after whitespace/comma normalization');
    }

    const status = m.extraction_confidence >= 0.65 && !m.unit_ambiguous && !m.has_duplicate_conflict ? 'validated' : 'review_required';
    const verificationStatus = resolveVerificationStatus({ validation_status: status });
    const enriched = {
      ...m,
      document_id: docId || m.document_id || null,
      validation_status: status,
      verification_status: verificationStatus,
      validation_notes: [...(m.validation_notes || []), ...notes],
    };
    enriched.evidence = buildEvidenceObject(enriched, doc.filename, docId);
    enriched.schema_record = toStructuredFinancialRecord(enriched, doc.filename, docId);
    validated.push(enriched);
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
// Red Flag Screening & Context-Aware Material Weakness Classifier
// ============================================================
function extractFullSentence(text, matchIndex, matchLength) {
  const source = String(text || '');
  // Walk backwards/forwards to sentence boundaries (., ;, newline) without truncating abbreviations awkwardly
  let left = matchIndex;
  while (left > 0) {
    const ch = source[left - 1];
    if (ch === '\n' || ch === ';' || (ch === '.' && (left < 2 || /\s/.test(source[left] || ' ')) && !/\b(?:No|vs|Mr|Mrs|Ms|Dr|Ltd|Inc|Rs|Cr|p|pp)$/i.test(source.slice(Math.max(0, left - 6), left - 1)))) {
      break;
    }
    left--;
    if (matchIndex - left > 420) break;
  }
  let right = matchIndex + matchLength;
  while (right < source.length) {
    const ch = source[right];
    if (ch === '\n' || ch === ';' || (ch === '.' && (right + 1 >= source.length || /\s/.test(source[right + 1])))) {
      if (ch === '.') right++;
      break;
    }
    right++;
    if (right - (matchIndex + matchLength) > 420) break;
  }
  return source.slice(left, right).replace(/\s+/g, ' ').trim().slice(0, 700);
}

function extractContextWindow(text, matchIndex, matchLength, pad = 380) {
  const source = String(text || '');
  const left = Math.max(0, matchIndex - pad);
  const right = Math.min(source.length, matchIndex + matchLength + pad);
  return source.slice(left, right).replace(/\s+/g, ' ').trim();
}

/**
 * Classifies a "material weakness" mention in financial/audit text so audit boilerplate,
 * ICFR definitions, audit procedure descriptions, negated statements, and risk factors
 * are NOT misclassified as confirmed company-wide material weaknesses.
 */
export function classifyMaterialWeaknessContext(sentence, matchText = 'material weakness', sectionHeading = '', surroundingContext = '') {
  const s = String(sentence || '').replace(/\s+/g, ' ').trim();
  const ctx = String(surroundingContext || sentence || '').replace(/\s+/g, ' ').trim();
  const lower = s.toLowerCase();
  const heading = String(sectionHeading || '').toLowerCase();

  // 1. Standard ICFR / SOX definition of material weakness
  if (
    /\bmaterial weakness(?:es)?\s+(?:is|are|means?|refers?\s+to)\s+(?:a\s+)?(?:deficienc|control|condition|situation|combination)/i.test(ctx) ||
    /\breasonable possibility that a material misstatement\b/i.test(ctx) ||
    /\ba\s+significant deficiency\b.*\bmaterial weakness\b/i.test(ctx) ||
    /\bdefinition of\b.*\bmaterial weakness\b/i.test(ctx)
  ) {
    return {
      context_classification: 'CONTROL_DEFINITION',
      is_alert: false,
      severity: 'Informational',
      confidence: 92,
      review_status: 'SUPPRESSED_BOILERPLATE',
      reason: 'Standard definition of internal financial controls / material weakness, not a reported failure.',
    };
  }

  // 2. Negated statement (full-sentence / multi-clause awareness — NOT limited to 5 words)
  if (
    /\bno\s+(?:such\s+)?material weakness(?:es)?\b/i.test(s) ||
    /\bnot\s+(?:aware\s+of|identified|noted|found|observed|reported)\s+any\b.*\bmaterial weakness(?:es)?\b/i.test(s) ||
    /\bdid\s+not\s+(?:identify|find|note|detect|discover|observe)\b.*\bmaterial weakness(?:es)?\b/i.test(s) ||
    /\bwithout\s+(?:any\s+)?(?:identifying\s+)?(?:a\s+|any\s+)?material weakness(?:es)?\b/i.test(s) ||
    /\bnone\s+of\s+which\b.*\bmaterial weakness(?:es)?\b/i.test(s) ||
    /\bfree\s+(?:of|from)\s+(?:any\s+)?material weakness(?:es)?\b/i.test(s) ||
    /\bhave\s+not\s+(?:identified|experienced|detected|reported)\b.*\bmaterial weakness(?:es)?\b/i.test(s) ||
    /\bhas\s+not\s+(?:identified|experienced|detected|reported)\b.*\bmaterial weakness(?:es)?\b/i.test(s) ||
    /\bwere\s+not\s+(?:considered|deemed|determined)\s+to\s+be\s+(?:a\s+)?material weakness(?:es)?\b/i.test(s) ||
    /\bdo(?:es)?\s+not\s+constitute\s+(?:a\s+)?material weakness(?:es)?\b/i.test(s) ||
    /\bno\s+deficiencies\b.*\bmaterial weakness(?:es)?\b/i.test(s) ||
    /\babsence\s+of\s+(?:any\s+)?material weakness(?:es)?\b/i.test(s)
  ) {
    return {
      context_classification: 'NEGATED_STATEMENT',
      is_alert: false,
      severity: 'Informational',
      confidence: 90,
      review_status: 'SUPPRESSED_NEGATED',
      reason: 'Statement explicitly negates or reports absence of a material weakness.',
    };
  }

  // 3. Auditor explanation of audit procedures / scope / objectives (evaluated against wider unwrapped context)
  const hasAuditBoilerplateTerm =
    /\b(?:our\s+audit|audit\s+procedures?|auditing\s+standards?|auditor(?:'s)?\s+(?:report|responsibilit)|PCAOB|SA\s*315|ICFR|internal\s+control(?:s)?\s+(?:framework|over\s+financial\s+reporting)|internal\s+financial\s+controls?\s+with\s+reference)\b/i.test(ctx) ||
    /\b(?:independent\s+auditor|internal\s+financial\s+controls?)\b/.test(heading);
  const hasProcedurePhrase =
    /\b(?:designed\s+to|included\s+(?:assessing|obtaining|performing|testing)|obtain(?:ing)?\s+(?:an\s+understanding|reasonable\s+assurance)|evaluate\s+whether|assess(?:ing)?\s+the\s+risk\s+that\s+a\s+material\s+weakness\s+exists|testing\s+and\s+evaluating\s+the\s+design\s+and\s+operating|whether\s+(?:a|any)\s+material weakness|identify\s+(?:any|whether)|purpose\s+of\s+(?:expressing|this\s+audit)|not\s+designed\s+to\s+identify|might\s+exist)\b/i.test(ctx);
  const isStandalonePcaobBoilerplate =
    /\bassessing\s+the\s+risk\s+that\s+a\s+material\s+weakness\s+exists\b/i.test(ctx) &&
    /\btesting\s+and\s+evaluating\s+the\s+design\b/i.test(ctx);

  if (isStandalonePcaobBoilerplate || (hasAuditBoilerplateTerm && hasProcedurePhrase)) {
    return {
      context_classification: 'AUDIT_PROCEDURE_EXPLANATION',
      is_alert: false,
      severity: 'Informational',
      confidence: 88,
      review_status: 'SUPPRESSED_BOILERPLATE',
      reason: 'Auditor explanation of standard audit scope/procedures, not a confirmed material weakness finding.',
    };
  }

  // 4. Risk factor / forward-looking hypothetical discussion
  if (
    /\b(?:could|may|might|would|should)\s+(?:lead\s+to|result\s+in|cause|identify|experience|suffer|discover|have|exist)\b.*\bmaterial weakness(?:es)?\b/i.test(ctx) ||
    /\bif\s+we\s+(?:fail|are\s+unable|do\s+not)\b.*\bmaterial weakness(?:es)?\b/i.test(ctx) ||
    /\bmaterial weakness(?:es)?\s+(?:could|may|might|would)\b/i.test(ctx) ||
    /\brisk\s+(?:factor|of)\b.*\bmaterial weakness(?:es)?\b/i.test(ctx) ||
    /risk\s+factors?/.test(heading)
  ) {
    return {
      context_classification: 'RISK_DISCUSSION',
      is_alert: true,
      severity: 'Low',
      confidence: 76,
      review_status: 'NEEDS_REVIEW',
      reason: 'Forward-looking or hypothetical risk-factor discussion mentioning potential material weakness.',
    };
  }

  // 5. Actual reported material weakness (affirmative determination by auditor or management)
  const affirmativeRe = /\b(?:we\s+(?:have\s+)?identified|management\s+(?:has\s+)?(?:identified|concluded|determined)|the\s+company\s+(?:has\s+)?identified|reported|disclosed|remediated|existed|exists)\b.{0,100}\bmaterial weakness(?:es)?\b|\bmaterial weakness(?:es)?\s+(?:was|were|has\s+been|have\s+been)\s+(?:identified|reported|determined|found|discovered|noted)\b|\bnot\s+effective\s+(?:as\s+of|because\s+of|due\s+to)\b.{0,80}\bmaterial weakness(?:es)?\b|\badverse\s+opinion\b.{0,120}\bmaterial weakness(?:es)?\b|\bfollowing\s+material weakness(?:es)?\b/i;
  if (affirmativeRe.test(s) && !/\b(?:whether|if|risk\s+that)\s+(?:a|any)\s+material weakness\b/i.test(lower)) {
    return {
      context_classification: 'ACTUAL_MATERIAL_WEAKNESS',
      is_alert: true,
      severity: 'High',
      confidence: 89,
      review_status: 'OPEN',
      reason: 'Affirmative statement indicating an identified or reported material weakness in internal controls.',
    };
  }

  // 6. Standard ICFR/internal control disclosure phrase clipped across pages (still check if negated or boilerplate in wider context)
  if (
    /\b(?:no\s+(?:such\s+)?material\s+weakness|not\s+aware\s+of\s+any\s+material\s+weakness|did\s+not\s+identify\s+any\s+material\s+weakness)\b/i.test(ctx)
  ) {
    return {
      context_classification: 'NEGATED_STATEMENT',
      is_alert: false,
      severity: 'Informational',
      confidence: 86,
      review_status: 'SUPPRESSED_NEGATED',
      reason: 'Surrounding paragraph explicitly negates or reports absence of a material weakness.',
    };
  }
  if (
    /deficiency\s+or\s+material\s+weakness\s+in\s+the\s+company(?:'s|\s+s)\s+internal/i.test(ctx) &&
    /\b(?:internal\s+financial\s+controls?|evaluating\s+the\s+design|operating\s+effectiveness|framework|whether|reasonable\s+possibility|section\s+143|auditing\s+standards?|companies\s+act)\b/i.test(ctx) &&
    !/\b(?:we\s+(?:have\s+)?identified|management\s+(?:has\s+)?identified|reported\s+a|existed\s+as\s+of)\b/i.test(ctx)
  ) {
    return {
      context_classification: 'CONTROL_DEFINITION',
      is_alert: false,
      severity: 'Informational',
      confidence: 86,
      review_status: 'SUPPRESSED_BOILERPLATE',
      reason: 'Standard ICFR/statutory audit clause referencing internal controls framework, not a reported material weakness.',
    };
  }

  // 7. Ambiguous reference — NEVER automatically escalate to confirmed High-severity failure
  return {
    context_classification: 'AMBIGUOUS_REFERENCE',
    is_alert: true,
    severity: 'Medium',
    confidence: 55,
    review_status: 'NEEDS_REVIEW',
    reason: 'Ambiguous reference to material weakness; manual analyst review of surrounding audit opinion required.',
  };
}

function runRedFlags(doc, validatedExtraction, financialAnalysis = null) {
  const findings = [];
  const reviewRequired = [];
  const suppressedBoilerplate = [];
  const sections = [];
  const reportingEntity =
    doc?.document_metadata?.company_name ||
    doc?.document_metadata?.company ||
    doc?.filename ||
    'Unknown entity';

  for (const page of doc.pages || []) {
    sections.push({
      page: page.page,
      sheet: null,
      text: String(page.text || ''),
      heading: page.section_heading || '',
      scope: page.reporting_scope || doc.document_metadata?.reporting_scope || 'unknown',
    });
  }
  for (const sheet of doc.sheets || []) {
    const text = (sheet.rows || []).map((r) => r.join(' | ')).join('\n');
    sections.push({
      page: null,
      sheet: sheet.sheet_name,
      text,
      heading: sheet.sheet_name || '',
      scope: sheet.reporting_scope || doc.document_metadata?.reporting_scope || 'unknown',
    });
  }
  if (!sections.length && doc.content) {
    sections.push({
      page: null,
      sheet: null,
      text: doc.content,
      heading: '',
      scope: doc.document_metadata?.reporting_scope || 'unknown',
    });
  }

  const seenQuotes = new Set();
  for (const sec of sections) {
    for (const [code, re, severity] of AUDITOR_PATTERNS) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(sec.text)) !== null) {
        const evidence = extractFullSentence(sec.text, match.index, match[0].length);
        const quoteKey = `${code}|${sec.page}|${sec.sheet}|${evidence.slice(0, 120)}`;
        if (seenQuotes.has(quoteKey)) continue;
        seenQuotes.add(quoteKey);

        if (code === 'material_weakness') {
          const contextWindow = extractContextWindow(sec.text, match.index, match[0].length, 380);
          const cls = classifyMaterialWeaknessContext(evidence, match[0], sec.heading, contextWindow);
          const item = {
            code,
            flag_type: code,
            severity: cls.severity,
            title: cls.context_classification === 'ACTUAL_MATERIAL_WEAKNESS'
              ? 'Reported Material Weakness'
              : cls.context_classification === 'RISK_DISCUSSION'
                ? 'Material Weakness Risk Discussion'
                : 'Material Weakness Reference (Needs Review)',
            explanation: cls.reason,
            reason: cls.reason,
            evidence,
            source_quotation: evidence,
            page: sec.page,
            sheet: sec.sheet,
            reporting_entity: reportingEntity,
            reporting_scope: sec.scope,
            context_classification: cls.context_classification,
            confidence: cls.confidence,
            review_status: cls.review_status,
            supporting_metrics: [],
            sources: [{ source: doc.filename, page: sec.page, sheet: sec.sheet, evidence }],
          };
          if (!cls.is_alert) {
            suppressedBoilerplate.push(item);
          } else {
            findings.push(item);
            if (cls.review_status === 'NEEDS_REVIEW') {
              reviewRequired.push(`${item.title} (${sec.page ? `p.${sec.page}` : sec.sheet || 'source'}): ${cls.context_classification}`);
            }
          }
          continue;
        }

        // Full-sentence negation guard for other auditor opinion patterns
        const prefix = sec.text.slice(Math.max(0, match.index - 40), match.index);
        if (NEGATION_RE.test(prefix) || /\b(?:no|not|without|never|did not|absence of)\b.{0,35}$/i.test(prefix)) {
          suppressedBoilerplate.push({
            code,
            page: sec.page,
            sheet: sec.sheet,
            context_classification: 'NEGATED_STATEMENT',
            source_quotation: evidence,
          });
          continue;
        }

        findings.push({
          code,
          flag_type: code,
          severity,
          title: code.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
          explanation: `Filing text contains "${match[0]}". Verify context against the cited source.`,
          reason: `Matched ${code} pattern in source document text.`,
          evidence,
          source_quotation: evidence,
          page: sec.page,
          sheet: sec.sheet,
          reporting_entity: reportingEntity,
          reporting_scope: sec.scope,
          context_classification: 'AUDIT_DISCLOSURE',
          confidence: 78,
          review_status: 'NEEDS_REVIEW',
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
        page: m.page ?? null,
        reporting_entity: reportingEntity,
        reporting_scope: m.reporting_scope || 'unknown',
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
        page: m.page ?? null,
        reporting_entity: reportingEntity,
        reporting_scope: m.reporting_scope || 'unknown',
        supporting_metrics: [m],
        sources: [{ source: m.source, page: m.page, sheet: m.sheet, evidence: m.source_text }],
      });
    }
  }

  // Prefer validated, non-anomalous calculations from Agent 5 when available
  const safeCalcs = financialAnalysis?.ratios
    ? financialAnalysis.ratios.filter((r) => r.calculation_status === 'CALCULATED')
    : (validatedExtraction.calculations || []);

  for (const c of safeCalcs) {
    const srcList = c.inputs || c.sources || [];
    if (c.name === 'current_ratio' && Number(c.value) < 1) {
      findings.push({
        code: 'low_current_ratio',
        flag_type: 'liquidity',
        severity: 'Medium',
        title: 'Current Ratio Below 1.0x',
        explanation: `Calculated current ratio is ${c.value}x for ${c.period} (${c.reporting_scope}).`,
        reason: 'Current assets are less than current liabilities.',
        page: srcList[0]?.page ?? null,
        reporting_entity: reportingEntity,
        reporting_scope: c.reporting_scope || 'unknown',
        supporting_metrics: srcList,
        sources: srcList.map((s) => ({ source: s.source, page: s.page, sheet: s.sheet, evidence: s.source_text })),
      });
    }
    if ((c.name === 'debt_to_equity' || c.name === 'debt_to_equity_ratio') && Number(c.value) > 2) {
      findings.push({
        code: 'high_leverage',
        flag_type: 'leverage',
        severity: 'High',
        title: 'Elevated Debt-to-Equity Ratio',
        explanation: `Calculated debt-to-equity ratio is ${c.value}x for ${c.period} (${c.reporting_scope}).`,
        reason: 'Debt-to-equity ratio exceeds 2.0x.',
        page: srcList[0]?.page ?? null,
        reporting_entity: reportingEntity,
        reporting_scope: c.reporting_scope || 'unknown',
        supporting_metrics: srcList,
        sources: srcList.map((s) => ({ source: s.source, page: s.page, sheet: s.sheet, evidence: s.source_text })),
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
        page: srcList[0]?.page ?? null,
        reporting_entity: reportingEntity,
        reporting_scope: c.reporting_scope || 'unknown',
        supporting_metrics: srcList,
        sources: srcList.map((s) => ({ source: s.source, page: s.page, sheet: s.sheet, evidence: s.source_text })),
      });
    }
  }

  return {
    status: reviewRequired.length ? 'needs_review' : 'success',
    findings,
    review_required: reviewRequired,
    suppressed_boilerplate: suppressedBoilerplate,
  };
}

// ============================================================
// Deterministic Evaluation Scoring
// ============================================================
export function runEvaluation(extraction, validation, redFlags) {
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

  const rawOverall = Math.round(
    completeness * 0.25 +
    evidenceRate * 0.2 +
    validity * 0.2 +
    scopeRate * 0.1 +
    validationQuality * 0.15 +
    riskCoverage * 0.1
  );
  // Honest quality cap: heavy unresolved conflicts must never display "Strong evidence quality"
  const severeConflicts = validationQuality < 30 || reviews.length >= 20;
  const overall = severeConflicts ? Math.min(rawOverall, 59) : rawOverall;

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
  if (validationQuality < 100) {
    deductions.push({
      category: 'validation_quality',
      points: Math.round((100 - validationQuality) * 0.15) + (rawOverall - overall),
      reason: `${reviews.length} item(s) flagged for conflict or manual review (validation_quality: ${validationQuality}/100).`,
    });
  }

  return {
    overall_score: overall,
    faithfulness_score: evidenceRate,
    completeness_score: completeness,
    citation_score: evidenceRate,
    verdict: severeConflicts
      ? 'Material conflicts detected — analyst review required'
      : overall >= 75
        ? 'Strong evidence quality'
        : overall >= 45
          ? 'Partial evidence — review recommended'
          : 'Limited structured metrics detected',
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
export function buildSemanticChunks(doc, executionId = '') {
  const chunks = [];
  const docId = executionId || doc.document_id || '';
  const company = doc.document_metadata?.company_name || null;
  const maxChunkChars = 1400;
  const overlapLines = 3;

  const formatContextHeader = ({ sectionHeading, tableId, columnHeadings, page, sheet, scope, periods, currency, unit, isTable }) =>
    [
      `Document: ${doc.filename}`,
      docId ? `DocID: ${docId}` : null,
      sectionHeading ? (isTable ? `Table: ${sectionHeading}` : `Section: ${sectionHeading}`) : null,
      tableId ? `TableID: ${tableId}` : null,
      isTable ? 'Type: Financial Table' : null,
      scope && scope !== 'unknown' ? `Scope: ${scope}` : null,
      currency ? `Currency: ${currency}` : null,
      unit ? `Unit: ${unit}` : null,
      Array.isArray(periods) && periods.length ? `Periods: ${periods.join(', ')}` : null,
      Array.isArray(columnHeadings) && columnHeadings.length ? `Columns: ${columnHeadings.join(', ')}` : null,
      page !== null && page !== undefined ? `Page: ${page}` : (sheet ? `Sheet: ${sheet}` : null),
    ].filter(Boolean).join(' | ');

  // Line-boundary-preserving chunking so rows/figures are never sliced mid-line
  const pushTextChunks = ({ text, page, sheet, sectionHeading, sectionType, scope, periods, currency, unit }) => {
    const clean = String(text || '').trim();
    if (!clean) return;
    const header = formatContextHeader({ sectionHeading, page, sheet, scope, periods, currency, unit, isTable: false });
    const lines = clean.split(/\r?\n/);

    if (clean.length <= maxChunkChars) {
      chunks.push({
        document_id: docId || null,
        source: doc.filename,
        section: page ? `Page ${page}${sectionHeading ? ` · ${sectionHeading}` : ''}` : `Sheet: ${sheet}`,
        section_heading: sectionHeading || '',
        section_type: sectionType || 'general',
        page: page ?? null,
        sheet: sheet ?? null,
        company_name: company,
        currency: currency || '',
        unit: unit || '',
        periods: periods || [],
        reporting_scope: scope || 'unknown',
        is_table: false,
        text: `${header}\n${clean}`,
      });
      return;
    }

    let start = 0;
    while (start < lines.length) {
      let end = start;
      let charLen = 0;
      while (end < lines.length) {
        const nextLen = lines[end].length + 1;
        if (end > start && charLen + nextLen > maxChunkChars) break;
        charLen += nextLen;
        end += 1;
      }
      const slice = lines.slice(start, end).join('\n').trim();
      if (slice) {
        chunks.push({
          document_id: docId || null,
          source: doc.filename,
          section: page ? `Page ${page}${sectionHeading ? ` · ${sectionHeading}` : ''}` : `Sheet: ${sheet}`,
          section_heading: sectionHeading || '',
          section_type: sectionType || 'general',
          page: page ?? null,
          sheet: sheet ?? null,
          company_name: company,
          currency: currency || '',
          unit: unit || '',
          periods: periods || [],
          reporting_scope: scope || 'unknown',
          is_table: false,
          text: `${header}\n${slice}`,
        });
      }
      if (end >= lines.length) break;
      start = Math.max(start + 1, end - overlapLines);
    }
  };

  let carriedScope = doc.document_metadata?.reporting_scope || 'unknown';
  let carriedCurrency = doc.document_metadata?.currency || '';
  let carriedUnit = detectUnit(doc.content || '', 'revenue') || '';
  let carriedPeriods = doc.document_metadata?.detected_periods || [];

  for (const page of doc.pages || []) {
    const pText = String(page.text || '');
    const pCurrency = page.currency_headings?.[0]?.currency || detectCurrency(pText) || carriedCurrency;
    const pUnit = page.currency_headings?.[0]?.unit || detectUnit(pText, 'revenue') || carriedUnit;
    const pScope = page.reporting_scope && page.reporting_scope !== 'unknown' ? page.reporting_scope : carriedScope;
    const pPeriods = page.detected_periods?.length ? page.detected_periods : carriedPeriods;
    if (['profit_and_loss', 'balance_sheet', 'cash_flow_statement'].includes(page.section_type)) {
      if (page.reporting_scope && page.reporting_scope !== 'unknown') carriedScope = page.reporting_scope;
      if (pCurrency) carriedCurrency = pCurrency;
      if (pUnit) carriedUnit = pUnit;
      if (page.detected_periods?.length >= 2) carriedPeriods = page.detected_periods;
    }
    pushTextChunks({
      text: pText,
      page: page.page,
      sheet: null,
      sectionHeading: page.section_heading,
      sectionType: page.section_type,
      scope: pScope,
      periods: pPeriods,
      currency: pCurrency,
      unit: pUnit,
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
      currency: detectCurrency(text) || doc.document_metadata?.currency || '',
      unit: detectUnit(text, 'revenue') || '',
    });
  }

  // Multi-block financial table chunking: ALWAYS repeat table title, header row, currency, unit, scope, and periods.
  // Prioritize primary financial statement tables (P&L, Balance Sheet, Cash Flow) ahead of non-financial tables when capped.
  const maxTableChunks = Math.max(10, Math.min(Number(process.env.MAX_TABLE_CHUNKS) || 200, 400));
  const rowsPerTableChunk = Math.max(10, Math.min(Number(process.env.MAX_TABLE_ROWS_PER_CHUNK) || 35, 100));
  const tableRowOverlap = 2;
  const scoreTablePriority = (t) => {
    const title = String(t?.title || '').toLowerCase();
    const rowBlob = (t?.row_headings || []).slice(0, 20).join(' ').toLowerCase();
    let score = 0;
    if (/(?:balance\s+sheet|statement\s+of\s+profit|income\s+statement|cash\s+flow\s+statement|financial\s+position)/.test(title)) score += 10;
    if (/(?:consolidated|standalone)/.test(title)) score += 4;
    if (/(?:revenue|profit|total assets|total equity|borrowings|cash generated|operating activities)/.test(rowBlob)) score += 5;
    if (Array.isArray(t?.detected_periods) && t.detected_periods.length >= 2) score += 2;
    return score;
  };
  const allTables = [...(doc.tables || [])].sort((a, b) => scoreTablePriority(b) - scoreTablePriority(a));
  let indexedTableChunks = 0;
  let excludedTables = 0;
  let excludedRows = 0;

  for (const tbl of allTables) {
    if (indexedTableChunks >= maxTableChunks) {
      excludedTables += 1;
      continue;
    }
    const allRows = Array.isArray(tbl.rows) ? tbl.rows : [];
    const hasExplicitHeaders = Array.isArray(tbl.headers) && tbl.headers.length > 0;
    const headerRow = hasExplicitHeaders
      ? tbl.headers.join(' | ')
      : (allRows.length > 0 ? allRows[0].join(' | ') : '');
    const rawRows = hasExplicitHeaders ? allRows : allRows.slice(1);
    const tblPeriods = (Array.isArray(tbl.detected_periods) && tbl.detected_periods.length)
      ? tbl.detected_periods
      : (Array.isArray(tbl.periods) && tbl.periods.length
        ? tbl.periods
        : (carriedPeriods.length ? carriedPeriods : (doc.document_metadata?.detected_periods || [])));
    const tblScope = tbl.scope || tbl.reporting_scope || carriedScope || doc.document_metadata?.reporting_scope || 'unknown';
    const joinedSample = [headerRow, ...rawRows.slice(0, 10).map((r) => r.join(' | '))].join('\n');
    const tblCurrency = tbl.currency || detectCurrency(joinedSample) || carriedCurrency || doc.document_metadata?.currency || '';
    const tblUnit = tbl.unit || detectUnit(joinedSample, 'revenue') || carriedUnit || doc.document_metadata?.unit || '';
    const tblTitle = tbl.title || tbl.section_heading || tbl.sheet_name || (tbl.page ? `Financial Table (Page ${tbl.page})` : 'Financial Table');
    const tblId = tbl.table_id || `tbl_${tbl.page ? `p${tbl.page}` : 's'}_${indexedTableChunks + 1}`;
    const columnHeadings = Array.isArray(tbl.column_headings) && tbl.column_headings.length
      ? tbl.column_headings.map(String)
      : (hasExplicitHeaders ? tbl.headers.map(String) : (allRows.length > 0 ? allRows[0].map(String) : []));
    const tblRowHeadings = Array.isArray(tbl.row_headings) && tbl.row_headings.length
      ? tbl.row_headings.map(String)
      : rawRows.map((r) => String(r[0] || '').trim()).filter(Boolean);
    const ctxHeader = formatContextHeader({
      sectionHeading: tblTitle,
      tableId: tblId,
      columnHeadings,
      page: tbl.page ?? null,
      sheet: tbl.sheet_name ?? null,
      scope: tblScope,
      periods: tblPeriods,
      currency: tblCurrency,
      unit: tblUnit,
      isTable: true,
    });

    if (!rawRows.length) {
      if (headerRow.length < 15) continue;
      chunks.push({
        document_id: docId || null,
        source: doc.filename,
        section: tbl.page ? `Page ${tbl.page} · ${tblTitle}` : `Sheet: ${tbl.sheet_name} · Table`,
        section_heading: tblTitle,
        section_type: 'financial_table',
        table_id: tblId,
        table_title: tblTitle,
        table_group_id: tbl.table_group_id || tblId,
        continued_from_page: tbl.continued_from_page ?? null,
        column_headings: columnHeadings,
        row_headings: tblRowHeadings,
        page: tbl.page ?? null,
        sheet: tbl.sheet_name ?? null,
        company_name: company,
        currency: tblCurrency,
        unit: tblUnit,
        periods: tblPeriods,
        reporting_scope: tblScope,
        is_table: true,
        text: `${ctxHeader}\n${headerRow}`,
      });
      indexedTableChunks += 1;
      continue;
    }

    let rStart = 0;
    while (rStart < rawRows.length) {
      if (indexedTableChunks >= maxTableChunks) {
        excludedRows += rawRows.length - rStart;
        break;
      }
      const rEnd = Math.min(rStart + rowsPerTableChunk, rawRows.length);
      const sliceRows = rawRows.slice(rStart, rEnd);
      const sliceRowHeadings = sliceRows.map((r) => String(r[0] || '').trim()).filter(Boolean);
      const bodyLines = sliceRows.map((r) => r.join(' | '));
      const blockText = [ctxHeader, headerRow, ...bodyLines].filter(Boolean).join('\n').trim();
      if (blockText.length >= 25) {
        chunks.push({
          document_id: docId || null,
          source: doc.filename,
          section: tbl.page ? `Page ${tbl.page} · ${tblTitle}` : `Sheet: ${tbl.sheet_name} · Table`,
          section_heading: tblTitle,
          section_type: 'financial_table',
          table_id: tblId,
          table_title: tblTitle,
          table_group_id: tbl.table_group_id || tblId,
          continued_from_page: tbl.continued_from_page ?? null,
          column_headings: columnHeadings,
          row_headings: sliceRowHeadings.length ? sliceRowHeadings : tblRowHeadings,
          page: tbl.page ?? null,
          sheet: tbl.sheet_name ?? null,
          company_name: company,
          currency: tblCurrency,
          unit: tblUnit,
          periods: tblPeriods,
          reporting_scope: tblScope,
          is_table: true,
          text: blockText.slice(0, 4800),
        });
        indexedTableChunks += 1;
      }
      if (rEnd >= rawRows.length) break;
      rStart = Math.max(rStart + 1, rEnd - tableRowOverlap);
    }
  }

  if (excludedTables > 0 || excludedRows > 0) {
    doc.warnings = doc.warnings || [];
    doc.warnings.push(
      `Dedicated table chunk indexing reached limit (MAX_TABLE_CHUNKS=${maxTableChunks}): excluded ${excludedTables} table(s) and ${excludedRows} row(s). Full page/sheet text chunks remain indexed.`,
    );
  }
  doc.table_extraction_meta = {
    total_tables: allTables.length,
    indexed_tables: allTables.length - excludedTables,
    indexed_table_chunks: indexedTableChunks,
    excluded_tables: excludedTables,
    excluded_rows: excludedRows,
    max_table_chunks: maxTableChunks,
    rows_per_table_chunk: rowsPerTableChunk,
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

function buildCompletenessDiagnostics(doc, extraction, validation, normalization) {
  const extMeta = extraction?.extraction_meta || {};
  const normalizedMetrics = normalization?.normalized_metrics || [];
  const validatedMetrics = validation?.validated_metrics || [];
  const rejectedMetrics = validation?.rejected_metrics || [];
  const reviewMetrics = validation?.review_required_metrics || [];
  const verifiedDisplayMetrics = filterVerifiedMetrics(normalizedMetrics.length ? normalizedMetrics : validatedMetrics);

  const droppedReasons = {};
  const bump = (reason) => {
    droppedReasons[reason] = (droppedReasons[reason] || 0) + 1;
  };
  for (const r of rejectedMetrics) {
    bump(/llm/i.test(r.reason || '') ? 'ungrounded_llm_token' : 'validation_rejected');
  }
  for (const m of (normalizedMetrics.length ? normalizedMetrics : validatedMetrics)) {
    if (verifiedDisplayMetrics.includes(m)) continue;
    if (!m.reporting_scope || m.reporting_scope === 'unknown') bump('unknown_reporting_scope');
    else if (!m.unit) bump('missing_unit');
    else if (!m.currency && !['%', 'ratio', 'per share'].includes(String(m.unit).toLowerCase())) bump('missing_currency');
    else if (m.footnote_contaminated) bump('footnote_contaminated');
    else if (m.has_duplicate_conflict) bump('conflicting_duplicate');
    else if (m.unit_ambiguous) bump('unit_ambiguous');
    else if (m.validation_status === 'review_required' || m.validation_status === 'needs_review') bump('needs_analyst_review');
    else bump('other_verification_gate');
  }

  return {
    pages_parsed: (doc.pages || []).length,
    sheets_parsed: (doc.sheets || []).length,
    low_text_pages: (doc.pages || []).filter((p) => p.low_text_warning).length,
    tables_detected: doc.table_count || 0,
    table_chunks_excluded: doc.table_extraction_meta?.excluded_tables || 0,
    table_rows_excluded: doc.table_extraction_meta?.excluded_rows || 0,
    deterministic_candidates: extMeta.deterministic_candidates ?? (extraction?.metrics || []).length,
    llm_candidates: extMeta.llm_candidates ?? 0,
    llm_extraction_status: extMeta.llm_extraction_status || 'not_run',
    llm_provider_used: extMeta.llm_provider_used || null,
    llm_model_used: extMeta.llm_model_used || null,
    llm_pages_scanned: extMeta.llm_pages_scanned ?? 0,
    llm_repaired_json: Boolean(extMeta.llm_repaired_json),
    llm_error: extMeta.llm_error || null,
    targeted_reextraction_runs: extMeta.targeted_reextraction_runs ?? 0,
    targeted_reextraction_recovered: extMeta.targeted_reextraction_recovered ?? 0,
    targeted_reextraction_status: extMeta.targeted_reextraction_status || 'not_needed',
    ocr_status: doc.document_metadata?.ocr_status || 'not_needed',
    ocr_pages_recovered: doc.document_metadata?.ocr_pages_recovered ?? 0,
    merged_unique_metrics: extMeta.merged_unique_metrics ?? (extraction?.metrics || []).length,
    validated_count: validatedMetrics.length,
    review_required_count: reviewMetrics.length,
    rejected_count: rejectedMetrics.length,
    normalized_count: normalizedMetrics.length,
    verified_display_count: verifiedDisplayMetrics.length,
    dropped_by_reason: droppedReasons,
  };
}

// ============================================================
// Strict Six-Agent Sequential Orchestrator (Powered by LangGraph.js)
// Sequence:
//   1. Document Intelligence Agent
//   2. Financial Extraction Agent (Deterministic + Structured LLM)
//   3. Validation & Reconciliation Agent
//   4. Normalization Agent
//   5. Financial Calculation Agent
//   6. Financial Analysis & Reporting Agent
// Upstream FAILED stages strictly BLOCK all downstream stages.
// Supports safe retry & resume without rerunning COMPLETED stages.
// ============================================================
export async function orchestrateDocument(doc, executionId, options = {}) {
  const { userId, skipLlmExtraction = false } = options || {};

  const runners = {
    stage1: async ({ doc: d, override }) => {
      const out = override
        ? await override(d)
        : {
          status: d.document_metadata?.ocr_required ? 'partial' : 'success',
          document_type: d.document_type,
          pages_count: (d.pages || []).length,
          sheets_count: (d.sheets || []).length,
          table_count: d.table_count || 0,
          low_text_pages: (d.pages || []).filter((p) => p.low_text_warning).map((p) => p.page),
          ocr_required: Boolean(d.document_metadata?.ocr_required),
          ocr_available: false,
          table_extraction_meta: d.table_extraction_meta || null,
          doc_warnings: [...(d.warnings || [])],
        };
      const warnings = [...(out.doc_warnings || [])];
      if (out.ocr_required) warnings.push('One or more pages have low selectable text; OCR review recommended.');
      return {
        output: out,
        records_processed: (d.pages || []).length + (d.sheets || []).length,
        warnings,
        conflicts: [],
        status: out.ocr_required ? 'NEEDS_REVIEW' : 'COMPLETED',
        output_summary: `${out.pages_count ?? (d.pages || []).length} page(s), ${out.sheets_count ?? (d.sheets || []).length} sheet(s), ${out.table_count ?? d.table_count ?? 0} table(s)`,
      };
    },

    stage2: async ({ doc: d, executionId: eid, savedOutputs, override, options: runOpts }) => {
      const extraction = override
        ? await override(d, savedOutputs.document_agent)
        : await runExtraction(d, eid, { userId: runOpts?.userId ?? userId, skipLlmExtraction: Boolean(runOpts?.skipLlmExtraction ?? skipLlmExtraction) });
      const warnings = (extraction.failed_sections || []).map((f) => `${f.source || d.filename}${f.page ? ` p.${f.page}` : ''}: ${f.error}`);
      const conflicts = (extraction.review_metrics || []).map((r) => r.reason || `Review needed: ${r.name}`);
      const recordsProcessed = (extraction.metrics || []).length;
      return {
        output: extraction,
        records_processed: recordsProcessed,
        warnings,
        conflicts,
        status: recordsProcessed ? (conflicts.length ? 'NEEDS_REVIEW' : 'COMPLETED') : 'NEEDS_REVIEW',
        output_summary: `${recordsProcessed} metric entries extracted (${extraction.extraction_meta?.llm_candidates || 0} via LLM), ${(extraction.missing_metrics || []).length} expected categories absent`,
      };
    },

    stage3: async ({ doc: d, executionId: eid, savedOutputs, override }) => {
      const validation = override
        ? await override(d, savedOutputs.extraction)
        : runValidation(d, savedOutputs.extraction, eid);
      const warnings = (validation.rejected_metrics || []).map((r) => `${r.name}: ${r.reason || 'rejected'}`);
      const conflicts = (validation.review_required_metrics || []).map((r) => `${r.name}: ${r.reason || 'needs review'}`);
      return {
        output: validation,
        records_processed: validation.checked_metrics ?? (validation.validated_metrics || []).length,
        warnings,
        conflicts,
        status: (validation.rejected_metrics || []).length || (validation.review_required_metrics || []).length ? 'NEEDS_REVIEW' : 'COMPLETED',
        output_summary: `${(validation.validated_metrics || []).length} validated, ${(validation.rejected_metrics || []).length} rejected, ${(validation.review_required_metrics || []).length} review required`,
      };
    },

    stage4: async ({ savedOutputs, override }) => {
      const normalization = override
        ? await override(savedOutputs.validation.validated_extraction)
        : runNormalizationAgent(savedOutputs.validation.validated_extraction);
      return {
        output: normalization,
        records_processed: normalization.normalized_records_count,
        warnings: (normalization.warnings || []).slice(0, 25).map((w) => w.warning),
        conflicts: (normalization.conflicts || []).map((c) => c.reason),
        status: normalization.status === 'needs_review' ? 'NEEDS_REVIEW' : 'COMPLETED',
        output_summary: `${normalization.normalized_records_count} normalized, ${(normalization.alias_merges || []).length} alias merge(s), ${(normalization.conflicts || []).length} conflict(s)`,
      };
    },

    stage5: async ({ savedOutputs, override }) => {
      const financialAnalysis = override
        ? await override(savedOutputs.normalization)
        : runFinancialAnalysisAgent(savedOutputs.normalization);
      return {
        output: financialAnalysis,
        records_processed: (financialAnalysis.ratios || []).length + (financialAnalysis.growth_metrics || []).length,
        warnings: [
          ...(financialAnalysis.anomalies || []).map((a) => `ANOMALY (${a.name}, ${a.period}): ${a.anomaly_reasons?.[0] || 'Extreme ratio flagged NEEDS_REVIEW'}`),
          ...(financialAnalysis.not_calculated || []).slice(0, 15).map((n) => `NOT_CALCULATED (${n.metric_name}, ${n.period}): ${n.reason}`),
        ],
        conflicts: (financialAnalysis.anomalies || []).map((a) => `${a.name} (${a.period}) = ${a.value}${a.unit === '%' ? '%' : ` ${a.unit}`} marked NEEDS_REVIEW`),
        status: (financialAnalysis.anomalies || []).length ? 'NEEDS_REVIEW' : 'COMPLETED',
        output_summary: `${(financialAnalysis.ratios || []).length} ratio(s) (${(financialAnalysis.anomalies || []).length} anomaly review), ${(financialAnalysis.not_calculated || []).length} NOT_CALCULATED, ${(financialAnalysis.growth_metrics || []).length} growth metric(s)`,
      };
    },

    stage6: async ({ doc: d, executionId: eid, savedOutputs, override, options: runOpts }) => {
      if (override) {
        await override(savedOutputs.financial_analysis);
      }
      const validatedExtraction = savedOutputs.validation.validated_extraction;
      const financialAnalysis = savedOutputs.financial_analysis;
      const redFlags = runRedFlags(d, validatedExtraction, financialAnalysis);
      const riskAnalysis = runRiskAnalysisAgent(d, validatedExtraction, financialAnalysis, redFlags);
      const extraStageErrors = [];

      let ragMeta = { indexed_chunks: 0, embedded_chunks: 0, vector_status: 'embeddings_unavailable', embedding_status: 'embeddings_unavailable', embedding_model: null, embedding_dimensions: null, embedding_error: null, persistence: 'in_memory_fallback' };
      let retrievedChunks = 0;
      let ragStatus = 'partial';
      let ragError = null;
      try {
        const chunks = buildSemanticChunks(d, eid);
        ragMeta = await vectorStore.indexChunks(runOpts?.userId ?? userId, eid, chunks, { tables: d.tables || [] });
        const probe = await vectorStore.search('revenue profit cash flow debt', {
          userId: runOpts?.userId ?? userId,
          filters: { document_id: eid },
          topK: 6,
        });
        retrievedChunks = probe.results.length;
        ragStatus = ragMeta.vector_status === 'embedded' ? 'success' : 'partial';
        ragError = ragMeta.embedding_error;
      } catch (err) {
        ragStatus = 'failed';
        ragError = err.message;
        extraStageErrors.push({ stage: 'rag', error: err.message });
      }

      const evidenceVerification = runEvidenceVerificationAgent({
        extraction: savedOutputs.extraction,
        validation: savedOutputs.validation,
        financialAnalysis,
        riskAnalysis,
        docFilename: d.filename,
      });

      const evaluation = runEvaluation(savedOutputs.extraction, savedOutputs.validation, redFlags);
      const synthesis = runSynthesisAgent({
        doc: d,
        validatedExtraction,
        financialAnalysis,
        riskAnalysis,
        verification: evidenceVerification,
        ragMeta,
      });

      let analysis = buildDeterministicSummary(d, validatedExtraction, redFlags, evaluation, ragMeta);
      let synthesisWarning = null;
      if (hasConfiguredProvider() && validatedExtraction.metrics.length && !runOpts?.skipLlmExtraction) {
        try {
          const verifiedEvidenceRefs = filterVerifiedMetrics(validatedExtraction.metrics || []).slice(0, 40).map((m) => ({
            metric: m.name,
            value: m.value,
            currency: m.currency,
            unit: m.unit,
            period: m.period,
            scope: m.reporting_scope,
            verification_status: m.verification_status || 'VERIFIED',
            evidence: m.evidence || buildEvidenceObject(m, d.filename, eid),
            citation: formatEvidenceRef(m.evidence || buildEvidenceObject(m, d.filename, eid)),
          }));
          const response = await complete(eid, 'analysis', {
            messages: [
              {
                role: 'system',
                content: 'Summarize ONLY the supplied verified financial metrics, ratios, and 8-part risk findings. Preserve exact figures, periods, standalone/consolidated scope, and exact source citations (document, page, table, row, column). NEVER make unsupported claims or invent numbers.',
              },
              {
                role: 'user',
                content: JSON.stringify({
                  filename: d.filename,
                  document_id: eid,
                  synthesis,
                  verified_metrics_with_evidence: verifiedEvidenceRefs,
                  ratios: (financialAnalysis.ratios || []).filter((r) => r.calculation_status === 'CALCULATED').slice(0, 25),
                  anomalies: (financialAnalysis.anomalies || []).slice(0, 10),
                  risks: (riskAnalysis.findings_8part || []).slice(0, 12).map((r) => ({ title: r.title, severity: r.severity, what: r.framework.what, evidence: r.framework.evidence })),
                }),
              },
            ],
            temperature: 0.1,
            maxCompletionTokens: 900,
            userId: runOpts?.userId ?? userId,
          });
          if (response.text) analysis = response.text;
        } catch (err) {
          synthesisWarning = `LLM synthesis unavailable; deterministic evidence summary retained (${err.message}).`;
          extraStageErrors.push({ stage: 'synthesis_llm', error: err.message });
        }
      }

      const warnings = [
        ...(synthesisWarning ? [synthesisWarning] : []),
        ...(redFlags.suppressed_boilerplate || []).length
          ? [`Suppressed ${redFlags.suppressed_boilerplate.length} boilerplate/negated audit reference(s) from high-severity alerts.`]
          : [],
      ];
      const conflicts = (evidenceVerification.disagreements || []).map((x) => x.summary);
      const status = conflicts.length || redFlags.status === 'needs_review' ? 'NEEDS_REVIEW' : 'COMPLETED';

      return {
        output: {
          status,
          source_references: synthesis?.source_references || [],
          indexed_chunks: Number(ragMeta?.indexed_chunks || ragMeta?.chunks_indexed || 0),
          table_count: Array.isArray(d.tables) ? d.tables.length : 0,
        },
        records_processed: (riskAnalysis.findings_8part || []).length + (evidenceVerification.disagreements || []).length,
        warnings,
        conflicts,
        status,
        output_summary: `${(riskAnalysis.findings_8part || []).length} risk finding(s), ${(evidenceVerification.disagreements || []).length} disagreement(s), eval ${evaluation.overall_score}/100`,
        extraStageErrors,
        reportingBundle: {
          redFlags,
          riskAnalysis,
          evidenceVerification,
          evaluation,
          evaluationStatus: 'success',
          synthesis,
          ragMeta,
          retrievedChunks,
          ragStatus,
          ragError,
          analysis,
          analysisStatus: 'success',
          synthesisWarning,
        },
      };
    },
  };

  const { workflow, savedOutputs, stageErrors, agentTrace, reportingBundle, workflowStatus } =
    await runLangGraphSixAgentWorkflow({ doc, executionId, options, runners });

  const stages = workflow.stages;
  const bundle = reportingBundle || {
    redFlags: { status: 'blocked', findings: [], review_required: [], suppressed_boilerplate: [] },
    riskAnalysis: { status: 'blocked', findings_8part: [], category_counts: {}, severity_counts: {} },
    evidenceVerification: { status: 'blocked', total_facts_checked: 0, verified_facts: 0, citation_coverage_percent: 0, disagreements: [] },
    evaluation: { overall_score: 0, verdict: 'Blocked', issues: ['Upstream stage failed.'], recommendations: [] },
    evaluationStatus: 'blocked',
    synthesis: { headline: 'Analysis blocked due to upstream pipeline failure.', key_highlights: [], risk_summary: 'Blocked', recommended_actions: [], disagreement_count: 0, citation_coverage_percent: 0, limitations: [] },
    ragMeta: { indexed_chunks: 0, embedded_chunks: 0, vector_status: 'embeddings_unavailable', embedding_status: 'embeddings_unavailable', embedding_model: null, embedding_dimensions: null, embedding_error: null, persistence: 'in_memory_fallback' },
    retrievedChunks: 0,
    ragStatus: 'blocked',
    ragError: null,
    analysis: 'Pipeline execution was blocked by an upstream stage failure.',
    analysisStatus: 'blocked',
    synthesisWarning: null,
  };

  const extraction = savedOutputs.extraction || { status: 'failed', metrics: [], calculations: [], missing_metrics: [], failed_sections: [], review_metrics: [] };
  const validation = savedOutputs.validation || { status: 'failed', checked_metrics: 0, validated_metrics: [], rejected_metrics: [], review_required_metrics: [], errors: [], validated_extraction: extraction };
  const validatedExtraction = validation.validated_extraction || extraction;
  const financialAnalysis = savedOutputs.financial_analysis || { status: 'blocked', ratios: [], anomalies: [], not_calculated: [], growth_metrics: [], missing_indicators: [], explained_findings: [] };
  const normalization = savedOutputs.normalization || { status: 'blocked', original_records_count: 0, normalized_records_count: 0, original_metrics: [], normalized_metrics: [], alias_merges: [], warnings: [], conflicts: [], audit_trail: [] };
  const completenessDiagnostics = buildCompletenessDiagnostics(doc, extraction, validation, normalization);

  const orchestrationStatus = workflowStatus === 'FAILED' || workflowStatus === 'BLOCKED'
    ? 'failed'
    : workflowStatus === 'NEEDS_REVIEW' || bundle.ragStatus !== 'success'
      ? 'partial'
      : 'success';

  return {
    workflow,
    document_agent: savedOutputs.document_agent || { status: 'failed' },
    completeness_diagnostics: completenessDiagnostics,
    extraction_status: stages[1].status === 'COMPLETED' ? 'success' : stages[1].status === 'NEEDS_REVIEW' ? 'partial' : stages[1].status.toLowerCase(),
    extraction,
    validated_extraction: validatedExtraction,
    extraction_error: stages[1].error_details,
    validation_status: stages[2].status === 'COMPLETED' ? 'success' : stages[2].status === 'NEEDS_REVIEW' ? 'partial' : stages[2].status.toLowerCase(),
    validation,
    normalization_status: stages[3].status.toLowerCase(),
    normalization,
    financial_analysis_status: stages[4].status.toLowerCase(),
    financial_analysis: financialAnalysis,
    red_flag_status: bundle.redFlags.status,
    red_flags: {
      ...bundle.redFlags,
      findings_8part: bundle.riskAnalysis.findings_8part,
      category_counts: bundle.riskAnalysis.category_counts,
      severity_counts: bundle.riskAnalysis.severity_counts,
    },
    risk_analysis: bundle.riskAnalysis,
    red_flag_error: null,
    evidence_verification: bundle.evidenceVerification,
    synthesis: bundle.synthesis,
    agent_trace: agentTrace,
    rag_status: bundle.ragStatus,
    rag_error: bundle.ragError,
    rag_metadata: bundle.ragMeta,
    indexed_chunks: bundle.ragMeta.indexed_chunks,
    embedded_chunks: bundle.ragMeta.embedded_chunks,
    retrieved_chunks: bundle.retrievedChunks,
    analysis_status: bundle.analysisStatus,
    analysis: bundle.analysis,
    consolidated_analysis: bundle.analysis,
    analysis_error: bundle.synthesisWarning,
    evaluation_status: bundle.evaluationStatus,
    evaluation: bundle.evaluation,
    evaluation_error: null,
    orchestration_status: orchestrationStatus,
    stage_errors: stageErrors,
  };
}
