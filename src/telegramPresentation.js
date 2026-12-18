export const BRAND_NAME = "✞ 𝚅𝙾⃠𝗜𝗗 𝚂𝙿𝙰𝙼";
const SANS_BOLD = Object.freeze({
  A: "𝗔", B: "𝗕", C: "𝗖", D: "𝗗", E: "𝗘", F: "𝗙", G: "𝗚",
  H: "𝗛", I: "𝗜", J: "𝗝", K: "𝗞", L: "𝗟", M: "𝗠", N: "𝗡",
  O: "𝗢", P: "𝗣", Q: "𝗤", R: "𝗥", S: "𝗦", T: "𝗧", U: "𝗨",
  V: "𝗩", W: "𝗪", X: "𝗫", Y: "𝗬", Z: "𝗭",
  0: "𝟬", 1: "𝟭", 2: "𝟮", 3: "𝟯", 4: "𝟰", 5: "𝟱",
  6: "𝟲", 7: "𝟳", 8: "𝟴", 9: "𝟵",
});

function toSansBold(value) {
  return [...value].map((char) => SANS_BOLD[char] || char).join("");
}

/**
 * Telegram cannot load arbitrary font files. Use Unicode styling for the
 * brand and headings, while leaving body copy in Telegram's native readable
 * typeface. This keeps copy/paste, accessibility and normal text intact.
 */
export function styleTelegramText(value) {
  return String(value ?? "")
    .replace(/WA BROADCASTER CONTROL CENTRE/gi, BRAND_NAME + " · " + toSansBold("CONTROL CENTRE"))
    .replace(/(?:✞\s*)?\bVOID\s*SPAM\b|\bVOIDSPAM\b/gi, BRAND_NAME)
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!/^[A-Z][A-Z0-9 &/·:_()!?+.-]{2,48}$/.test(trimmed)) return line;
      const start = line.indexOf(trimmed);
      return line.slice(0, start) + toSansBold(trimmed) + line.slice(start + trimmed.length);
    })
    .join("\n");
}

export function styleInlineKeyboard(markup) {
  if (!markup || !Array.isArray(markup.inline_keyboard)) return markup;
  return {
    ...markup,
    inline_keyboard: markup.inline_keyboard.map((row) => row.map((button) => {
      if (!button || typeof button !== "object") return button;
      const styledButton = {
        ...button,
        ...(typeof button.text === "string" ? { text: styleTelegramText(button.text) } : {}),
      };
      if (button.style || !button.callback_data) return styledButton;
      const action = String(button.callback_data).toLowerCase();
      const label = String(button.text || "").toLowerCase();
      const key = action + " " + label;
      let style;
      if (/(^|[ :_])(cancel|stop|logout|delete|remove|disconnect|abort)([ :_]|$)/.test(key)) style = "danger";
      else if (/(pair|confirm|resume|reply|save|publish|join|enable|start|send|add|retry)/.test(key)) style = "success";
      else if (/(dashboard|sessions|status|groups|vault|help|commands|inbox|campaign|menu|info|admins|section|read|search|history|settings)/.test(key)) style = "primary";
      return style ? { ...styledButton, style } : styledButton;
    })),
  };
}
