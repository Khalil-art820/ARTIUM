import React from "react";

const base = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true, focusable: "false" };

export const ChevronLeftIcon = ({ size = 22 }) => (<svg width={size} height={size} viewBox="0 0 24 24" {...base} strokeWidth={2}><path d="M15 5l-7 7 7 7" /></svg>);
export const CloseIcon = ({ size = 20 }) => (<svg width={size} height={size} viewBox="0 0 24 24" {...base} strokeWidth={2}><path d="M6 6l12 12M18 6L6 18" /></svg>);
export const HelpIcon = ({ size = 22 }) => (<svg width={size} height={size} viewBox="0 0 24 24" {...base}><circle cx="12" cy="12" r="9.5" /><path d="M9.6 9.4a2.5 2.5 0 114 2c-.9.6-1.6 1.1-1.6 2.1" /><path d="M12 16.8v.2" strokeWidth="2.2" /></svg>);
export const CaretIcon = ({ size = 16 }) => (<svg width={size} height={size} viewBox="0 0 24 24" {...base} strokeWidth={2}><path d="M6 9l6 6 6-6" /></svg>);
export const CheckIcon = ({ size = 12 }) => (<svg width={size} height={size} viewBox="0 0 24 24" {...base} stroke="#fff" strokeWidth={3.2}><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>);
export const InfoIcon = ({ size = 20, color }) => (<svg width={size} height={size} viewBox="0 0 24 24" {...base} style={{ color }}><circle cx="12" cy="12" r="9.5" /><path d="M12 7.5v5.2" /><path d="M12 16.4v.2" strokeWidth="2.4" /></svg>);
export const LockIcon = ({ size = 16 }) => (<svg width={size} height={size} viewBox="0 0 24 24" {...base} strokeWidth={2}><rect x="5" y="11" width="14" height="9.5" rx="2.2" /><path d="M8 11V8a4 4 0 118 0v3" /></svg>);
export const OkCircleIcon = ({ size = 18 }) => (<svg width={size} height={size} viewBox="0 0 24 24" {...base} strokeWidth={2}><circle cx="12" cy="12" r="9.5" /><path d="M7.8 12.4l3 3 5.4-6" /></svg>);

// Hero glyphs: white outline on the brand circle.
export const DocGlyph = () => (<svg width="26" height="26" viewBox="0 0 24 24" {...base} stroke="#fff" strokeWidth={1.7}><path d="M14 3H7.5A2.5 2.5 0 005 5.5v13A2.5 2.5 0 007.5 21h9a2.5 2.5 0 002.5-2.5V8l-5-5z" /><path d="M14 3v4a1 1 0 001 1h4" /><path d="M8.5 13h7M8.5 16.5h5" /></svg>);
export const IdCardGlyph = () => (<svg width="26" height="26" viewBox="0 0 24 24" {...base} stroke="#fff" strokeWidth={1.7}><path d="M6.5 6.5V6A2 2 0 018.5 4h10A2 2 0 0120.5 6v8a2 2 0 01-2 2H18" /><rect x="3.5" y="7.5" width="14" height="12.5" rx="2" /><circle cx="8.6" cy="12.4" r="1.7" /><path d="M5.8 17.4c.5-1.5 1.6-2.2 2.8-2.2s2.3.7 2.8 2.2" /><path d="M13 12h2.8M13 15h2.8" /></svg>);
export const CardGlyph = () => (<svg width="26" height="26" viewBox="0 0 24 24" {...base} stroke="#fff" strokeWidth={1.7}><g transform="rotate(-35 12 12)"><rect x="3" y="6.5" width="18" height="11.5" rx="2.2" /><path d="M3 10.5h18" /><path d="M6.5 14.5h4" /></g></svg>);
