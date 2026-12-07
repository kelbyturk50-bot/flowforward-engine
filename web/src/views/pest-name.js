// Company-name gate for the CRM, matching isPestCompanyName in
// src/scoring/industry.js. Pest Control stays excluded, so the gate is on.
// ASCII A-Z only, the same space class, the 200 code-point cap, and the
// street-name strip. A folded name longer than 200 code points is a match.
// The parity test in held-followup.test.jsx compares this with the server.

const PEST_WORD_ALTERNATION = 'pests?|exterminat(or|ors|ing|ion)?|termites?';
const DISTINCTIVE_ALTERNATION = 'terminix|orkin|rentokil|truly[- ]*nolen';
const AMBIGUOUS_ALTERNATION = 'rollins|aptive|hawx|massey|bulwark|moxie|arrow|western|ecolab';
const CONTEXT_ALTERNATION = 'bugs?|rodents?|mosquitoe?s?';
const MULTIWORD_ALTERNATION = [
  'ecolab[- ]+pests?',
  'arrow[- ]+exterminators',
  'western[- ]+exterminator',
  'massey[- ]+services',
  'moxie[- ]+pests?',
  'bulwark[- ]+exterminating',
  'rollins[- ,]+inc',
].join('|');
const STREET_SUFFIX_ALTERNATION = 'street|avenue|drive|road|ave|rd|st|dr';
const STREET_BRAND_PATTERN = `(^|[^a-z0-9_])(terminix|orkin)[- ]+(${STREET_SUFFIX_ALTERNATION})([^a-z0-9_]|$)`;

const COMPANY_SPACE_CODE_POINTS = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20,
  0xa0,
  0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x200b,
  0x2028, 0x2029,
  0x202f,
  0x205f,
  0x3000,
  0xfeff,
];
const COMPANY_SPACE_PATTERN = `[${COMPANY_SPACE_CODE_POINTS.map((cp) => String.fromCodePoint(cp)).join('')}]+`;
const COMPANY_NAME_LIMIT = 200;

function bounded(alternation) {
  return `(?:^|[^a-z0-9_])(?:${alternation})(?:[^a-z0-9_]|$)`;
}

function eitherOrder(left, right) {
  const forward = `(?:^|[^a-z0-9_])(?:${left})(?:[^a-z0-9_]|$)(?:.*(?:^|[^a-z0-9_]))?(?:${right})(?:[^a-z0-9_]|$)`;
  const reverse = `(?:^|[^a-z0-9_])(?:${right})(?:[^a-z0-9_]|$)(?:.*(?:^|[^a-z0-9_]))?(?:${left})(?:[^a-z0-9_]|$)`;
  return `${forward}|${reverse}`;
}

const PEST_COMPANY_PATTERN = [
  bounded(PEST_WORD_ALTERNATION),
  bounded(DISTINCTIVE_ALTERNATION),
  bounded(MULTIWORD_ALTERNATION),
  eitherOrder(AMBIGUOUS_ALTERNATION, CONTEXT_ALTERNATION),
].join('|');
const PEST_COMPANY_RE = new RegExp(PEST_COMPANY_PATTERN);

function stripStreetBrand(key) {
  if (!key) return '';
  return key.replace(new RegExp(STREET_BRAND_PATTERN, 'g'), '$1$4');
}

function takePrefix(value, limit) {
  let units = 0;
  let i = 0;
  while (i < value.length && units < limit) {
    const cp = value.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    units += 1;
  }
  return i === value.length ? value : value.slice(0, i);
}

function codePointLength(value) {
  let count = 0;
  for (let i = 0; i < value.length;) {
    const cp = value.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

function foldedCompanyName(value) {
  if (value == null) return '';
  return String(value)
    .replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))
    .replace(new RegExp(COMPANY_SPACE_PATTERN, 'g'), ' ')
    .trim();
}

export function isPestCompanyName(company) {
  const folded = foldedCompanyName(company);
  if (codePointLength(folded) > COMPANY_NAME_LIMIT) return true;
  const key = stripStreetBrand(takePrefix(folded, COMPANY_NAME_LIMIT));
  return key !== '' && PEST_COMPANY_RE.test(key);
}
