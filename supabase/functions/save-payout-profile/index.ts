import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const JSON_HEADERS = { ...CORS, "Content-Type": "application/json" };

// Bump when the certification text the teacher ticks changes.
const CERTIFICATION_VERSION = "2026-11-29";

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

class Invalid extends Error {
  constructor(public code: string, public field: string) {
    super(code);
  }
}

// ---------------------------------------------------------------------
// Encryption: AES-256-GCM, key from TAX_DATA_KEY (base64, 32 bytes). Stored
// as base64(key version 0x01 || iv (12 bytes) || ciphertext). The additional
// data binds each cipher to its row and field ("<profile_id>:<field>"), so a
// blob copied to another row or column fails to decrypt. Values are never
// logged.
const KEY_VERSION = 1;
const aad = (profileId: string, field: string) => new TextEncoder().encode(`${profileId}:${field}`);
// ---------------------------------------------------------------------
function b64decode(s: string) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function b64encode(b: Uint8Array) {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

async function loadKey() {
  const raw = Deno.env.get("TAX_DATA_KEY");
  if (!raw) throw new Error("TAX_DATA_KEY missing");
  const bytes = b64decode(raw.trim());
  if (bytes.length !== 32) throw new Error("TAX_DATA_KEY wrong length");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encrypt(key: CryptoKey, plain: string, profileId: string, field: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(profileId, field) },
    key,
    new TextEncoder().encode(plain),
  ));
  const out = new Uint8Array(1 + iv.length + ct.length);
  out[0] = KEY_VERSION;
  out.set(iv, 1);
  out.set(ct, 1 + iv.length);
  return b64encode(out);
}

// Only used to tell which identifiers changed on a re-submit. A failure just
// counts as "changed".
async function decrypt(key: CryptoKey, cipher: string | null, profileId: string, field: string) {
  if (!cipher) return null;
  try {
    const bytes = b64decode(cipher);
    if (bytes[0] !== KEY_VERSION) return null;
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(1, 13), additionalData: aad(profileId, field) },
      key,
      bytes.slice(13),
    );
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const compact = (v: unknown) => str(v).replace(/\s+/g, "");

const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} '’.\-]*$/u;
function name(v: unknown, field: string) {
  const s = str(v);
  if (s.length < 1 || s.length > 60 || !NAME_RE.test(s)) throw new Invalid("invalid_name", field);
  return s;
}

function birthDate(v: unknown) {
  const s = str(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new Invalid("invalid_birth_date", "birth_date");
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new Invalid("invalid_birth_date", "birth_date");
  }
  const now = new Date();
  let age = now.getUTCFullYear() - y;
  if (now.getUTCMonth() + 1 < mo || (now.getUTCMonth() + 1 === mo && now.getUTCDate() < d)) age -= 1;
  if (age < 0 || age > 120) throw new Invalid("invalid_birth_date", "birth_date");
  // Stripe requires an adult account holder.
  if (age < 18) throw new Invalid("too_young", "birth_date");
  return s;
}

// SIRET: 14 digits, Luhn. La Poste (SIREN 356000000) is the known exception:
// its SIRETs are valid when the digit sum is a multiple of 5.
function validSiret(s: string) {
  if (!/^\d{14}$/.test(s)) return false;
  const digits = s.split("").map(Number);
  // La Poste (SIREN 356000000) uses the digit-sum rule for its branches, but
  // its head office passes plain Luhn: accept either.
  if (s.startsWith("356000000") && digits.reduce((a, b) => a + b, 0) % 5 === 0) return true;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let d = digits[13 - i];
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

// French VAT: FR + key (2 digits) + SIREN (9 digits), key = (12 + 3 * (SIREN mod 97)) mod 97.
function validFrVat(s: string, siret: string | null) {
  const m = /^FR(\d{2})(\d{9})$/.exec(s);
  if (!m) return false;
  const siren = Number(m[2]);
  if (Number(m[1]) !== (12 + 3 * (siren % 97)) % 97) return false;
  if (siret && m[2] !== siret.slice(0, 9)) return false;
  return true;
}

// Control and bidi characters have no place in an address, a company name or
// an e-mail, and would let a value display as something it isn't.
const BAD_CHARS = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ---------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return reply({ error: "Unauthorized" }, 401);

  const anonClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: { user }, error: userError } = await anonClient.auth.getUser();
  if (userError || !user) return reply({ error: "Unauthorized" }, 401);

  const adminClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    // Only an approved teacher (role 'student') may have a payment account.
    const { data: profile, error: profileError } = await adminClient
      .from("profiles")
      .select("id, role, approved")
      .eq("id", user.id)
      .maybeSingle();
    if (profileError) throw new Error("profile read failed");
    if (!profile || profile.role !== "student" || profile.approved !== true) {
      return reply({ error: "not_eligible" }, 403);
    }

    const { data: compliance, error: complianceError } = await adminClient
      .from("teacher_compliance")
      .select("establishment_country, tax_residence_country")
      .eq("profile_id", user.id)
      .maybeSingle();
    if (complianceError) throw new Error("compliance read failed");
    const establishment = compliance?.establishment_country;
    const taxResidence = compliance?.tax_residence_country;
    if (!establishment || !taxResidence) return reply({ error: "where_you_work_missing" }, 409);

    // The key is checked before anything is validated or stored: no key, no save.
    const key = await loadKey();

    let body: any;
    try {
      body = await req.json();
    } catch {
      return reply({ error: "invalid_request", field: "body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply({ error: "invalid_request", field: "body" }, 400);
    }

    const fr = establishment === "FR";

    // ---- identity ----
    const firstName = name(body.legal_first_name, "legal_first_name");
    const lastName = name(body.legal_last_name, "legal_last_name");
    const birth = birthDate(body.birth_date);

    const status = str(body.legal_status);
    const allowedStatuses = fr
      ? ["individual", "sole_trader", "company", "association"]
      : ["individual", "company"];
    if (!allowedStatuses.includes(status)) throw new Invalid("invalid_status", "legal_status");

    let companyName: string | null = null;
    if (status === "company" || status === "association") {
      companyName = str(body.company_name);
      if (!companyName || companyName.length > 120 || BAD_CHARS.test(companyName)) throw new Invalid("missing_company_name", "company_name");
    }

    // ---- address ----
    const a = body.address && typeof body.address === "object" ? body.address : {};
    const line1 = str(a.line1);
    const line2 = str(a.line2) || null;
    const postalCode = str(a.postal_code);
    const city = str(a.city);
    const addrCountry = str(a.country).toUpperCase();
    if (!line1 || line1.length > 100 || BAD_CHARS.test(line1)) throw new Invalid("invalid_address", "address.line1");
    if (line2 && (line2.length > 100 || BAD_CHARS.test(line2))) throw new Invalid("invalid_address", "address.line2");
    if (!city || city.length > 80 || BAD_CHARS.test(city)) throw new Invalid("invalid_address", "address.city");
    if (!/^[A-Z]{2}$/.test(addrCountry)) throw new Invalid("invalid_address", "address.country");
    const { data: countryRow, error: countryError } = await adminClient
      .from("countries")
      .select("iso2")
      .eq("iso2", addrCountry)
      .maybeSingle();
    if (countryError) throw new Error("country read failed");
    if (!countryRow) throw new Invalid("invalid_address", "address.country");
    if (addrCountry === "FR" ? !/^\d{5}$/.test(postalCode) : (!postalCode || postalCode.length > 20 || BAD_CHARS.test(postalCode))) {
      throw new Invalid("invalid_address", "address.postal_code");
    }

    // ---- contact ----
    const phone = compact(body.phone);
    if (!/^\+[1-9][0-9]{6,14}$/.test(phone)) throw new Invalid("invalid_phone", "phone");
    const payoutEmail = str(body.payout_email);
    if (payoutEmail.length > 254 || BAD_CHARS.test(payoutEmail) || !EMAIL_RE.test(payoutEmail)) throw new Invalid("invalid_email", "payout_email");

    // ---- tax identifiers ----
    const t = body.tax && typeof body.tax === "object" ? body.tax : {};

    // "Keep what's stored": a key that is ABSENT from tax (not "") keeps the
    // stored identifier, if there is one and it still applies to the
    // submitted status and country. It then counts as present for the
    // required checks below. An explicit "" removes it (and is an error for a
    // required one). The stored value is decrypted only to run the same
    // validation as a new value, and its cipher is stored back unchanged.
    const { data: prevTax } = await adminClient
      .from("teacher_tax_ids")
      .select("*")
      .eq("profile_id", user.id)
      .maybeSingle();
    const kept: Record<string, boolean> = {};
    const stored = async (field: string, applies: boolean) => {
      if (t[field] !== undefined || !applies) return "";
      const plain = await decrypt(key, prevTax?.[`${field}_cipher`] ?? null, user.id, field);
      if (plain) kept[field] = true;
      return plain ?? "";
    };
    // "My country issues no TIN" (outside France) never keeps a stored TIN:
    // it is removed, and no_tin_issued is stored true below.
    const dropTin = body.no_tin_issued === true && taxResidence !== "FR";
    const rawTin = t.tin === undefined
      ? await stored("tin", !dropTin && prevTax?.tin_country === taxResidence)
      : compact(t.tin);
    const rawSiret = t.siret === undefined ? await stored("siret", fr && status !== "individual") : compact(t.siret);
    const rawVat = (t.vat === undefined ? await stored("vat", true) : compact(t.vat)).toUpperCase();
    const rawBizReg = t.business_reg === undefined ? await stored("business_reg", !fr && status === "company") : compact(t.business_reg).replace(/[.\-/]/g, "");

    // TIN: issued by the tax residence country.
    let tin: string | null = null;
    let noTinIssued = false;
    if (rawTin) {
      const ok = taxResidence === "FR" ? /^[0-3]\d{12}$/.test(rawTin) : /^[A-Za-z0-9\-./]{4,30}$/.test(rawTin);
      if (!ok) throw new Invalid("invalid_tin", "tax.tin");
      tin = taxResidence === "FR" ? rawTin : rawTin.toUpperCase();
    } else {
      // Required unless it is a French company/association (the SIREN
      // identifies it) or the teacher says their country issues none, which
      // is accepted outside France only.
      const frEntity = fr && (status === "company" || status === "association");
      if (!frEntity) {
        if (body.no_tin_issued === true && taxResidence !== "FR") noTinIssued = true;
        else throw new Invalid("tin_required", "tax.tin");
      }
    }

    // SIRET: French sole traders, companies and associations.
    let siret: string | null = null;
    if (fr && status !== "individual") {
      if (!rawSiret) throw new Invalid("siret_required", "tax.siret");
      if (!validSiret(rawSiret)) throw new Invalid("invalid_siret", "tax.siret");
      siret = rawSiret;
    }

    // VAT: optional.
    let vat: string | null = null;
    if (rawVat) {
      const ok = rawVat.startsWith("FR") ? validFrVat(rawVat, siret) : /^[A-Z]{2}[0-9A-Z]{2,13}$/.test(rawVat);
      if (!ok) throw new Invalid("invalid_vat", "tax.vat");
      vat = rawVat;
    }

    // Company registration number: companies established outside France.
    let businessReg: string | null = null;
    if (!fr && status === "company") {
      if (!rawBizReg) throw new Invalid("business_reg_required", "tax.business_reg");
      if (!/^[A-Za-z0-9]{2,30}$/.test(rawBizReg)) throw new Invalid("invalid_business_reg", "tax.business_reg");
      businessReg = rawBizReg.toUpperCase();
    }

    if (body.certified !== true) throw new Invalid("certification_required", "certified");
    if (typeof body.paperless_dac7 !== "boolean") throw new Invalid("invalid_request", "paperless_dac7");
    const paperless: boolean = body.paperless_dac7;

    // Additional activity: the teacher declares Artium teaching as an
    // additional activity of their existing registration. Only meaningful for
    // a French sole trader (SIRET is already required for that status above);
    // anything else is stored false whatever was sent. Absent = false.
    if (body.additional_activity !== undefined && typeof body.additional_activity !== "boolean") {
      throw new Invalid("invalid_request", "additional_activity");
    }
    const additionalActivity: boolean = fr && status === "sole_trader" && body.additional_activity === true;

    // ---- what changed (field names only, never values) ----
    const [{ data: prevProfile }, { data: prevPrivate }] = await Promise.all([
      adminClient.from("teacher_payout_profile").select("*").eq("profile_id", user.id).maybeSingle(),
      adminClient.from("profile_private").select("phone").eq("id", user.id).maybeSingle(),
    ]);
    const next: Record<string, unknown> = {
      legal_first_name: firstName,
      legal_last_name: lastName,
      birth_date: birth,
      legal_status: status,
      company_name: companyName,
      address_line1: line1,
      address_line2: line2,
      postal_code: postalCode,
      city,
      address_country: addrCountry,
      payout_email: payoutEmail,
      paperless_dac7: paperless,
      additional_activity: additionalActivity,
    };
    const changed: string[] = [];
    for (const [k, v] of Object.entries(next)) {
      if (!prevProfile || prevProfile[k] !== v) changed.push(k);
    }
    if (prevPrivate?.phone !== phone) changed.push("phone");

    const ciphers: Record<string, string | null> = {};
    for (const [field, value] of [["tin", tin], ["siret", siret], ["vat", vat], ["business_reg", businessReg]] as const) {
      ciphers[field] = value === null ? null : kept[field] ? prevTax[`${field}_cipher`] : await encrypt(key, value, user.id, field);
      const prev = await decrypt(key, prevTax?.[`${field}_cipher`] ?? null, user.id, field);
      if (prev !== value) changed.push(field);
    }
    if ((prevTax?.no_tin_issued ?? false) !== noTinIssued) changed.push("no_tin_issued");
    if ((prevTax?.tin_country ?? null) !== (tin ? taxResidence : null)) changed.push("tin_country");

    // ---- store ----
    // One transaction: phone, tax identifiers and payout profile land
    // together or not at all. The function receives ciphers, never plaintext,
    // and stamps submitted_at / certified_at itself.
    const last2 = (v: string | null) => (v ? v.slice(-2) : null);
    const { error: saveError } = await adminClient.rpc("save_payout_profile_tx", {
      p_profile_id: user.id,
      p_phone: phone,
      p_profile: { ...next, certification_version: CERTIFICATION_VERSION },
      p_tax: {
        tin_cipher: ciphers.tin,
        tin_last2: last2(tin),
        tin_country: tin ? taxResidence : null,
        no_tin_issued: noTinIssued,
        siret_cipher: ciphers.siret,
        siret_last2: last2(siret),
        vat_cipher: ciphers.vat,
        vat_last2: last2(vat),
        business_reg_cipher: ciphers.business_reg,
        business_reg_last2: last2(businessReg),
      },
    });
    if (saveError) throw new Error("save transaction failed");

    // The data is saved from here on: nothing below may turn the answer into
    // an error. Field names only, never values; the actor is null (service
    // role), so the entity id names the teacher and "by" says who acted.
    const { error: auditError } = await adminClient.rpc("write_audit_log", {
      p_action: "payout_profile.submit",
      p_entity: "teacher_payout_profile",
      p_entity_id: user.id,
      p_changes: { by: "self", fields: changed },
    });
    if (auditError) console.error("save-payout-profile audit failed", auditError.message);

    // Read back through the caller's own session: same shape the page loads.
    const { data: result, error: resultError } = await anonClient.rpc("my_payout_profile");
    if (resultError) console.error("save-payout-profile read-back failed", resultError.message);

    return reply({ ok: true, profile: resultError ? null : result });
  } catch (err) {
    if (err instanceof Invalid) return reply({ error: err.code, field: err.field }, 400);
    // Messages above never carry identifier values.
    console.error("save-payout-profile failed", (err as Error)?.message);
    return reply({ error: "server_error" }, 500);
  }
});
