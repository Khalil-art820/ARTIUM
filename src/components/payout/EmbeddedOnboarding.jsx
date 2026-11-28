import React, { useMemo, useRef } from "react";
import { loadConnectAndInitialize } from "@stripe/connect-js";
import { ConnectComponentsProvider, ConnectAccountOnboarding } from "@stripe/react-connect-js";
import { stripeVariables } from "./tokens.js";
import { clientSecretFetcher, stripeKey } from "./api.js";

// Stripe's embedded onboarding, styled to match the flow. Loaded lazily so the
// Stripe scripts only exist for teachers who reach this step.
export default function EmbeddedOnboarding({ firstSecret, locale, fontFamily, onExit, onLoadError }) {
  const first = useRef(firstSecret || null);
  const instance = useMemo(() => loadConnectAndInitialize({
    publishableKey: stripeKey(),
    // The session we already opened to check eligibility is used once; any
    // refresh (Stripe asks again when it expires) gets a new one.
    fetchClientSecret: async () => {
      if (first.current) { const s = first.current; first.current = null; return s; }
      return clientSecretFetcher();
    },
    appearance: { overlays: "drawer", variables: stripeVariables(fontFamily) },
    locale,
  }), [locale, fontFamily]);
  return (
    <ConnectComponentsProvider connectInstance={instance}>
      <ConnectAccountOnboarding onExit={onExit} onLoadError={onLoadError} />
    </ConnectComponentsProvider>
  );
}
