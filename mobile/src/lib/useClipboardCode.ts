import { useCallback, useEffect, useRef } from "react";
import { AppState } from "react-native";
import * as Clipboard from "expo-clipboard";

/** The first 6-digit number in a piece of text (WhatsApp's "Copy code" copies just the code). */
export function findCode(text: string | null | undefined): string | null {
  const m = /(?:^|\D)(\d{6})(?!\d)/.exec(text ?? "");
  return m ? m[1]! : null;
}

/**
 * Sign-in codes come by WhatsApp, which phones can't autofill the way they do SMS codes.
 * When the person taps "Copy code" in WhatsApp and comes back, this fills the code in for them.
 * Each copied code is used once, so a wrong code isn't sent again and again.
 */
export function useClipboardCode(enabled: boolean, onCode: (code: string) => void) {
  const used = useRef<string | null>(null);
  const cb = useRef(onCode);
  cb.current = onCode;

  const check = useCallback(async (manual = false) => {
    try {
      if (!manual && !(await Clipboard.hasStringAsync())) return false;
      const code = findCode(await Clipboard.getStringAsync());
      if (!code || (!manual && code === used.current)) return false;
      used.current = code;
      cb.current(code);
      return true;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    // Only when the person comes back to the app (from WhatsApp): reading earlier would make
    // iPhones ask "Allow Paste?" before anything was copied.
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") void check();
    });
    return () => sub.remove();
  }, [enabled, check]);

  /** For a "Paste code" button. */
  return () => check(true);
}
