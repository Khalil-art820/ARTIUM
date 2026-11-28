// Client-side rules for the payout profile. They only save a round trip: the
// server (save-payout-profile) checks everything again and is the real check.

export const FR_STATUS = ["individual", "sole_trader", "company", "association"];
export const OTHER_STATUS = ["individual", "company"];

export const statusOptions = (establishment) => (establishment === "FR" ? FR_STATUS : OTHER_STATUS);
export const needsCompanyName = (status) => status === "company" || status === "association";

// Strips what people paste in: spaces, dots, dashes.
export const digits = (s) => String(s || "").replace(/\D/g, "");
export const compact = (s) => String(s || "").replace(/[\s.\-]/g, "");

export function ageOn(birth, today = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birth || "");
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || y < 1900) return null;
  // UTC, as the server computes it.
  let age = today.getUTCFullYear() - y;
  if (today.getUTCMonth() + 1 < mo || (today.getUTCMonth() + 1 === mo && today.getUTCDate() < d)) age -= 1;
  return age;
}
export function maxBirthDate(today = new Date()) {
  const d = new Date(Date.UTC(today.getUTCFullYear() - 18, today.getUTCMonth(), today.getUTCDate()));
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// Numéro fiscal: 13 digits, first one 0-3.
export const validNumeroFiscal = (s) => /^[0-3]\d{12}$/.test(digits(s));
// SIRET: 14 digits and the Luhn check. La Poste's establishments (SIREN
// 356000000) are the one known exception: their digits sum to a multiple of 5.
export function validSiret(s) {
  const v = digits(s);
  if (!/^\d{14}$/.test(v)) return false;
  // La Poste (SIREN 356000000): either rule is accepted.
  if (v.startsWith("356000000") && [...v].reduce((a, c) => a + +c, 0) % 5 === 0) return true;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let n = +v[13 - i];
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
// Intra-community VAT: two letters (country) then 2 to 12 letters/digits.
export const normVat = (s) => String(s || "").replace(/[\s.\-]/g, "").toUpperCase();
// French numbers also carry a key: (12 + 3 x (SIREN mod 97)) mod 97, and the
// SIREN is the SIRET's first nine digits when a SIRET is given.
export function validVat(s, siret) {
  const v = normVat(s);
  if (!/^[A-Z]{2}[A-Z0-9]{2,12}$/.test(v)) return false;
  if (v.startsWith("FR")) {
    const m = /^FR([0-9A-Z]{2})(\d{9})$/.exec(v);
    if (!m) return false;
    if (/^\d{2}$/.test(m[1]) && +m[1] !== (12 + 3 * (+m[2] % 97)) % 97) return false;
    const sd = digits(siret);
    if (sd.length >= 9 && sd.slice(0, 9) !== m[2]) return false;
  }
  return true;
}
// Names: letters (accents too), space, ' ’ - . ; 1-60 characters, starting with a letter.
export const validName = (s) => /^\p{L}[\p{L}\p{M} '’.\-]{0,59}$/u.test(String(s || "").trim());
export const validFrPostcode = (s) => /^\d{5}$/.test(String(s || "").trim());
export const normBizReg = (s) => String(s || "").replace(/[\s.\-/]/g, "");
export const validEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s || "").trim());
export const validTinGeneric = (s) => /^[A-Za-z0-9][A-Za-z0-9 \-./]{3,29}$/.test(String(s || "").trim());
export const validBizReg = (s) => /^[A-Za-z0-9]{2,30}$/.test(normBizReg(s));

// Which tax fields a given situation needs.
export function taxPlan({ establishment, taxResidence, status }) {
  const fr = establishment === "FR";
  const business = status === "sole_trader" || status === "company" || status === "association";
  return {
    // Outside France with French tax residence the server wants it whatever the status.
    numeroFiscal: taxResidence === "FR" && (!fr || status === "individual" || status === "sole_trader"),
    siret: fr && business,
    tin: taxResidence !== "FR" && !!taxResidence,
    bizReg: !fr && needsCompanyName(status),
    vat: !(fr && status === "individual"),
  };
}

// Label for the tax number by country of tax residence, where we know it.
export function tinLabel(country) {
  if (country === "DE") return "Steuer-ID";
  if (country === "GB") return "UTR or National Insurance number";
  if (country === "US") return "SSN or ITIN";
  return "Tax identification number";
}
