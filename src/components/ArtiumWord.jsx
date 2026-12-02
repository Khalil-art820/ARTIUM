import React from "react";
import ArtiumWordmark from "./ArtiumWordmark";

/**
 * The "artium" wordmark sized to sit in running text ("Why artium",
 * "© 2026 artium"…): the drawn SumUp-style wordmark (owner, 2026-12-02),
 * its letters matched to the surrounding lowercase. Screen readers hear
 * "Artium".
 */
export default function ArtiumWord({ className = "" }) {
  return (
    <span className={`aw-mark ${className}`.trim()} role="img" aria-label="Artium">
      <ArtiumWordmark className="awm awm--inline" title="" />
    </span>
  );
}
