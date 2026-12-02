import React from "react";

/**
 * The "artium" wordmark in the SumUp style the owner chose (2026-12-02):
 * drawn, not typed, so the u and m have no spurs. Monoline strokes,
 * straight stems, rounded corners, flat ends. The viewBox keeps room above
 * the x-height for the t and the i's dot (x-height = 100 of 142 units), so
 * callers that centre it on something else may need to lift it a little.
 * Colour follows the text (currentColor). Screen readers hear "Artium";
 * pass title="" when a parent already names it.
 */
export default function ArtiumWordmark({ className = "", title = "Artium" }) {
  return (
    <svg className={className} {...(title ? { role: "img", "aria-label": title } : { "aria-hidden": true })} viewBox="-2 -40 497.0 142" fill="none" stroke="currentColor" strokeWidth="18"
      strokeLinecap="butt" strokeLinejoin="round">
      <path d="M73.0,100 V39.0 A30,30 0 0 0 43.0,9.0 H39.0 A30,30 0 0 0 9.0,39.0 V61.0 A30,30 0 0 0 39.0,91.0 H43.0 A30,30 0 0 0 73.0,61.0 M107.0,100 V39.0 A30,30 0 0 1 137.0,9.0 H152 M179,-30 V65.0 A26,26 0 0 0 205,91.0 H215 M161,9.0 H211 M238.0,0 V100 M272.0,0 V61.0 A30,30 0 0 0 302.0,91.0 H306.0 A30,30 0 0 0 336.0,61.0 V0 M370.0,100 V37.5 A28.5,28.5 0 0 1 398.5,9.0 H398.5 A28.5,28.5 0 0 1 427.0,37.5 V100 M427.0,37.5 A28.5,28.5 0 0 1 455.5,9.0 H455.5 A28.5,28.5 0 0 1 484.0,37.5 V100" />
      <rect x="229" y="-34" width="18.0" height="18.0" rx="5.0" fill="currentColor" stroke="none" />
    </svg>
  );
}
