export function styleInlineKeyboard(markup) {
  if (!markup || !Array.isArray(markup.inline_keyboard)) return markup;
  return {
    ...markup,
    inline_keyboard: markup.inline_keyboard.map((row) => row.map((button) => {
      if (!button || typeof button !== "object" || button.style || !button.callback_data) return button;
      const action = String(button.callback_data).toLowerCase();
      const label = String(button.text || "").toLowerCase();
      const key = action + " " + label;
      let style;
      if (/(^|[ :_])(cancel|stop|logout|delete|remove|disconnect|abort)([ :_]|$)/.test(key)) style = "danger";
      else if (/(pair|confirm|resume|reply|save|publish|join|enable|start|send|add|retry)/.test(key)) style = "success";
      else if (/(dashboard|sessions|status|groups|vault|help|commands|inbox|campaign|menu|info|admins|section|read|search|history|settings)/.test(key)) style = "primary";
      return style ? { ...button, style } : button;
    })),
  };
}
