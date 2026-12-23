import { supabase } from "../../lib/supabase.js";

// The "tax-statement" edge function (the yearly DAC7 copy each paid teacher
// gets). Returns { data } or { error: code }; never throws.
export async function taxStatement(body) {
  try {
    const { data, error } = await supabase.functions.invoke("tax-statement", { body });
    if (error) {
      const detail = await error.context?.json?.().catch(() => null);
      return { error: detail?.error || "server_error" };
    }
    if (!data || data.error) return { error: data?.error || "server_error" };
    return { data };
  } catch {
    return { error: "server_error" };
  }
}
