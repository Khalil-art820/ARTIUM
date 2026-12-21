// Content type for a storage upload. Browsers leave File.type empty for some
// formats (.m4a, .flac, .heic, .docx on some systems) and Storage would then
// get application/octet-stream and refuse it on a bucket with a mime list, so
// fall back to the extension. Same idea as EVIDENCE_CT in App.jsx.
const EXT_CT = {
  pdf: "application/pdf",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
  heic: "image/heic", heif: "image/heif", avif: "image/avif",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg",
  oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", weba: "audio/webm", mid: "audio/midi", midi: "audio/midi",
  mp4: "video/mp4", mov: "video/quicktime",
  zip: "application/zip", rtf: "application/rtf", txt: "text/plain", csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  musicxml: "application/vnd.recordare.musicxml+xml",
  mxl: "application/vnd.recordare.musicxml",
};
export function uploadContentType(file) {
  if (file.type) return file.type;
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  return EXT_CT[ext];
}

// Storage's refusals, as a sentence a person can act on; anything else keeps
// the generic "Upload failed: ..." text.
export function uploadErrMsg(message) {
  const m = String(message || "");
  if (/mime type .*not supported|not supported/i.test(m)) return "This file type isn't supported.";
  if (/exceeded the maximum allowed size|too large|maximum allowed size/i.test(m)) return "That file is too large.";
  return "Upload failed: " + m;
}
