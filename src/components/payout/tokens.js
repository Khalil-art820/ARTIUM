// Visual tokens for the payment account flow. The layout, sizes, radii and
// greys follow Meta's "Set up payout account" screens; the colours that were
// Meta blue are Artium's indigo/magenta brand (the .aw-g gradient in
// theme-modern.css and the app icon, #6C3578). Change the look here only.
export const PO = {
  // Brand: primary button, active progress segments, selected controls.
  primary: "#6C3578",
  primaryPressed: "#582A62",
  grad: "linear-gradient(45deg, #AD2868 0%, #6C3578 50%, #2B4385 100%)",   // hero circle
  // Focus ring, focused label and links.
  link: "#2B4385",
  tint: "#EFE7F3",            // badge fill (was Meta's light blue)
  // Meta's greys, unchanged.
  text: "#080809",
  textSecondary: "#65686C",
  placeholder: "#737373",
  border: "#E6E6E6",
  borderSelect: "#D0D3D7",
  calloutBg: "#F8F9FB",
  secondaryBg: "#E2E5E9",
  disabledText: "#B0B3B8",
  progressOff: "#F2F4F7",
  radio: "#65676B",
  checkbox: "#8A8D91",
  handle: "#84878B",
  cardBorder: "#DCDEE2",
  // States Meta's screens never showed.
  error: "#C4251C",
  ok: "#31A24C",
  okBg: "#EFF8F1",
  amber: "#9A5B00",
  amberBg: "#FFF6E5",
  redBg: "#FDECEA",
  // Sizes (css px at 375 wide).
  fieldH: 52,
  radius: 5,
  btnH: 44,
  btnRadius: 10,
};

// Stripe's embedded onboarding picks these up so it looks like the rest of the flow.
export const stripeVariables = (fontFamily) => ({
  colorPrimary: PO.primary,
  colorText: PO.text,
  colorSecondaryText: PO.textSecondary,
  colorBorder: "#E6E6E6",
  colorDanger: PO.error,
  borderRadius: "5px",
  formBorderRadius: "5px",
  buttonBorderRadius: "10px",
  fontFamily,
  buttonPrimaryColorBackground: PO.primary,
  buttonPrimaryColorBorder: PO.primary,
  buttonPrimaryColorText: "#FFFFFF",
  actionPrimaryColorText: PO.link,
  formHighlightColorBorder: PO.link,
});
