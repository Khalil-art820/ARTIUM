/**
 * Whether this application has to wait for a human.
 *
 * Two kinds do. A document names a school we cannot check by machine, and a
 * domain request names one that is not on the roster at all — in both cases
 * the only thing that can settle it is somebody looking.
 *
 * It lives here, next to the row it decides, because it used to live only in
 * App.jsx while toDbProfile carried its own half-version of the same rule:
 * `verifyMethod === "document"`. A domain request comes through the email
 * door, so its verifyMethod is "otp", and the row went in already approved.
 * Signup still showed "under review" — that part read the full rule — so the
 * screen said one thing and the database another, and logging out and back in
 * let the applicant straight in.
 */
// The version of the Terms a user accepted (bump when they change).
export const TERMS_VERSION = "2026-11-29.1";

export function needsReview(draft) {
  return draft.verifyMethod === "document" || !!draft.domainReq;
}

/**
 * Up to two instruments, kept in two columns rather than one array column.
 *
 * `instrument` stays exactly what it was — the principal study, the value
 * every existing row already holds and every existing query already reads —
 * and the second study goes in a nullable `instrument_2` beside it. Nothing
 * has to be backfilled and nothing that reads only `instrument` breaks.
 *
 * Order is the student's, not ours: whichever tile they pressed first is the
 * one their profile is headed by.
 */
export const MAX_INSTRUMENTS = 2;

export function instrumentsOf(source) {
  if (!source) return [];
  const list = Array.isArray(source.instruments)
    ? source.instruments
    : [source.instrument, source.instrument2];
  return list.filter(Boolean).slice(0, MAX_INSTRUMENTS);
}

export function toDbProfile(draft, id) {
  const [instrument, instrument2] = instrumentsOf(draft);
  return {
    id,
    role: "student",
    name: draft.name,
    instrument: instrument || null,
    instrument_2: instrument2 || null,
    conservatory_id: draft.conservatoryId,
    // Country of residence (ISO2); never sent empty, so a save can't erase it.
    ...(draft.countryCode ? { country_code: draft.countryCode } : {}),
    year: draft.years,
    bio: draft.bio,
    tastes: draft.tastes,
    pieces: draft.pieces,
    // Where to find them, as one object. video_link is left unwritten: it
    // held a single performance-video URL and has been backfilled into this.
    links: draft.links || {},
    top: draft.top,
    flop: draft.flop,
    composer_day: draft.composerDay,
    photo_url: draft.photoUrl,
    // A URL into the student-video bucket, not the file. The cover photo it
    // replaces was a base64 data URI written straight into the row.
    cover_video_url: draft.coverVideoUrl || null,
    cover_photo_url: draft.coverPhotoUrl || null,
    // Up to three performance videos (sign-up step 5), URLs into student-video.
    performance_videos: Array.isArray(draft.performanceVideos) ? draft.performanceVideos.slice(0, 3) : [],
    conservatory_email: draft.conservatoryEmail || null,
    conservatory_verified: !!draft.conservatoryVerified,
    is_online: true,
    // Anything awaiting a human stays unapproved, and so hidden from the map,
    // until that human clicks. One rule, shared with the screen that tells the
    // applicant they are waiting.
    approved: !needsReview(draft),
    teaching_open: draft.teaching.open,
    teaching_mode: draft.teaching.mode,
    teaching_price: draft.teaching.price,
    // Step 7 — concerts. concert_open is also what concert hirers filter on.
    ...(draft.concerts && draft.concerts.answered ? {
      concert_open: !!draft.concerts.open,
      concert_regions: draft.concerts.open ? (draft.concerts.regions || []) : [],
      concert_formats: draft.concerts.open ? (draft.concerts.formats || []) : [],
      concert_fee: draft.concerts.open ? (String(draft.concerts.fee || "").trim() || null) : null,
    } : {}),
    // Terms acceptance is written only when the draft carries a fresh tick
    // (termsAcceptedNow, set by the sign-up submit dialog's TermsCheck).
    // draft.termsAcceptedAt alone isn't enough: an edit draft is built from
    // the stored profile, so it carries the old date, and sending it would
    // stamp the CURRENT TERMS_VERSION onto terms the person never re-read.
    ...(draft.termsAcceptedNow === true && draft.termsAcceptedAt ? { terms_accepted_at: draft.termsAcceptedAt, terms_version: TERMS_VERSION } : {}),
    // Home city (optional), only to place them on the globe; never shown on
    // the profile. Written only once they touch the field, so a save from
    // before the columns existed never sends them.
    ...(draft.homeCityTouched ? {
      city_name: draft.homeCity?.name || null,
      city_country: draft.homeCity?.country || null,
      city_lat: Number.isFinite(draft.homeCity?.lat) ? draft.homeCity.lat : null,
      city_lng: Number.isFinite(draft.homeCity?.lng) ? draft.homeCity.lng : null,
    } : {}),
    // In-person cities (sign-up step 6); empty when teaching online only.
    teaching_cities: draft.teaching.open && draft.teaching.mode !== "online" ? (draft.teaching.cities || []) : [],
    // Only meaningful while they are open to teaching, so closing the door
    // clears what was said behind it rather than leaving it to reappear.
    teaching_pitch: draft.teaching.open ? (draft.teaching.pitch || null) : null,
  };
}

export function fromDbProfile(row) {
  return {
    id: row.id,
    name: row.name,
    // Both shapes. `instruments` is what the app reads; `instrument` stays for
    // the principal study alone, which is what a row written before this
    // carried and what anything reading a single value still expects.
    instruments: instrumentsOf({ instrument: row.instrument, instrument2: row.instrument_2 }),
    instrument: row.instrument,
    conservatoryId: row.conservatory_id,
    countryCode: row.country_code || "",
    // "Graduated" was renamed "Diploma"; older rows still carry the old word.
    year: typeof row.year === "string" ? row.year.replace(/\bGraduated\b/g, "Diploma") : row.year,
    bio: row.bio,
    tastes: row.tastes || [],
    pieces: row.pieces || [],
    links: row.links || {},
    top: row.top,
    flop: row.flop,
    composerDay: row.composer_day,
    photoUrl: row.photo_url,
    coverVideoUrl: row.cover_video_url || "",
    coverPhotoUrl: row.cover_photo_url || "",
    performanceVideos: Array.isArray(row.performance_videos) ? row.performance_videos : [],
    // Home city for the globe only (not shown on the profile).
    homeCity: row.city_name && Number.isFinite(row.city_lat) && Number.isFinite(row.city_lng)
      ? { name: row.city_name, country: row.city_country || "", lat: row.city_lat, lng: row.city_lng } : null,
    conservatoryEmail: row.conservatory_email || "",
    conservatoryVerified: !!row.conservatory_verified,
    teaching: { open: !!row.teaching_open, mode: row.teaching_mode || "", price: row.teaching_price || "", pitch: row.teaching_pitch || "", cities: Array.isArray(row.teaching_cities) ? row.teaching_cities : [] },
    // The concert side. Default open: a pianist is bookable unless they said
    // otherwise, and rows older than the column read as never having said it.
    concertOpen: row.concert_open ?? true,
    concertFee: row.concert_fee || "",
    // Sign-up step 7. Rows from before the step read as already answered.
    concerts: {
      answered: row.concert_regions != null,
      open: row.concert_open ?? true,
      regions: Array.isArray(row.concert_regions) ? row.concert_regions : [],
      formats: Array.isArray(row.concert_formats) ? row.concert_formats : [],
      fee: row.concert_fee || "",
    },
    termsAcceptedAt: row.terms_accepted_at || null,
    online: row.is_online ?? true,
  };
}
