// Visual tokens for the payment account flow. The layout, sizes, radii and
// greys follow Meta's "Set up payout account" screens; the colours that were
// Meta blue are Artium's Ocean brand (the app icon: ink blue #1E3A8A to
// cyan #06B6D4, middle #1375AD). Change the look here only.
export const PO = {
  // Brand: primary button, active progress segments, selected controls.
  primary: "#1375AD",
  primaryPressed: "#0F5F8C",
  grad: "linear-gradient(45deg, #1E3A8A 0%, #1375AD 50%, #06B6D4 100%)",   // hero circle
  // Focus ring, focused label and links.
  link: "#1E3A8A",
  tint: "#E3F2F9",            // badge fill (was Meta's light blue)
  // Meta's greys, unchanged.
  text: "#080809",
  textSecondary: "#717171",
  placeholder: "#737373",
  border: "#DDDDDD",
  borderSelect: "#DDDDDD",
  calloutBg: "#F7F7F7",
  secondaryBg: "#F2F2F2",
  disabledText: "#B0B3B8",
  progressOff: "#EDEDED",
  radio: "#65676B",
  checkbox: "#8A8D91",
  handle: "#84878B",
  cardBorder: "#EBEBEB",
  // The app's card language (white, thin border, radius 16, soft shadow).
  cardRadius: 16,
  cardShadow: "0 2px 4px rgba(0,0,0,.04), 0 10px 24px rgba(0,0,0,.06)",
  // States Meta's screens never showed.
  error: "#C4251C",
  ok: "#31A24C",
  okBg: "#EFF8F1",
  amber: "#9A5B00",
  amberBg: "#FFF6E5",
  redBg: "#FDECEA",
  // Sizes (css px at 375 wide).
  fieldH: 52,
  radius: 10,
  btnH: 44,
  btnRadius: 999,
};

// Stripe's embedded onboarding picks these up so it looks like the rest of the flow.
export const stripeVariables = (fontFamily) => ({
  colorPrimary: PO.primary,
  colorText: PO.text,
  colorSecondaryText: PO.textSecondary,
  colorBorder: "#DDDDDD",
  colorDanger: PO.error,
  borderRadius: "10px",
  formBorderRadius: "10px",
  buttonBorderRadius: "999px",
  fontFamily,
  buttonPrimaryColorBackground: PO.primary,
  buttonPrimaryColorBorder: PO.primary,
  buttonPrimaryColorText: "#FFFFFF",
  actionPrimaryColorText: PO.link,
  formHighlightColorBorder: PO.link,
});
