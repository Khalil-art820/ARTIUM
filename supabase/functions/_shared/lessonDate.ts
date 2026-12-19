// "Sat 2 Jan 2027, 18:00 (Paris time)" for the automatic chat messages.
// session_date (YYYY-MM-DD) and session_time (HH:MM) are Paris wall clock,
// so no timezone maths: the date is read as UTC only to get the weekday.
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatLessonDate(dateStr: string, timeStr?: string | null): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  // Unreadable date: show the stored value rather than "NaN".
  if (!Number.isFinite(d.getTime())) return dateStr;
  const day = `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  const time = typeof timeStr === "string" ? timeStr.slice(0, 5) : "";
  return /^\d{2}:\d{2}$/.test(time) ? `${day}, ${time} (Paris time)` : day;
}
