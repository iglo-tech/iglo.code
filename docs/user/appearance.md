# Appearance and themes

In **Settings → Appearance** choose light, dark or system mode and a theme for each. Use **Change theme** in the command palette to switch without leaving chat.

- Enable **Composer context** to keep branch controls after the first message.
- Enable **Render math** for LaTeX in replies and Markdown previews. Escape literal dollar signs with `\$`.
- Set **Panel animations** to zero for instant transitions.

## Custom themes

Choose **Create theme** in **Settings → Appearance** to edit a palette, import an iglo.code or VS Code theme, or export your theme as JSON. An imported VS Code theme also colors code with its syntax colors.

### Custom CSS

Open **Custom CSS** in the theme editor for styling beyond palette colors. Custom CSS applies after iglo.code's own styles, is saved with the theme and is included in exports.

- Use `.dark` or `:root:not(.dark)` to target one appearance.
- Target `data-slot` and other `data-` attributes (such as `[data-chat-header]` or `[data-slot="button"]`) rather than class names, which change between releases.
- External resource loading (`@import`, `image-set()`, and non-`data:`/`#id` `url()`) is blocked for security. Use a [background image](#background-image) for full-size images.
- **Recovery**: If custom CSS hides something you need, run `iglo.code theme set t3-chat` on the server or press `Cmd+Option+A` / `Ctrl+Alt+A` to switch themes.

### Ask an agent

Ask a Full access agent to publish an [environment theme](#environment-themes) or arrange sidebar rows, for example "put the branch on the top line and hide the project name". Each browser applies the layout once. Your later edits in **Settings → Appearance** win.

## Environment themes

Environment themes and defaults come from the server serving your web app. Other environments it connects to do not apply theirs.

Select a published theme in **Settings → Appearance** to track server updates, or **Duplicate** it for an independent editable copy.

Manage the server default from the CLI:

```bash
iglo.code theme set nightfall   # Set default and switch connected/reconnecting clients once
iglo.code theme clear           # Remove the default without changing current client themes
iglo.code theme show            # List the default and all published themes
```

### Publish a theme

Save an exported theme JSON into `~/.iglo.code/userdata/themes/` on the server (or `themes/` under your custom state directory). The filename sets the theme ID (e.g. `nightfall.json` → `iglo.code theme set nightfall`). Avoid reserved IDs (`system`, `light`, `dark`, or built-in theme IDs).

You can also use a minimal palette format—iglo.code generates the remaining tokens:

```json
{
  "name": "Nightfall",
  "appearance": "dark",
  "canvas": "#1a1b26",
  "accent": "#7aa2f7",
  "colors": {
    "terminalSelection": "#292e42",
    "error": "#f7768e"
  }
}
```

Include an optional `css` string for [custom CSS](#custom-css). Write updates atomically (temp file + rename) so clients never read a partial file.

### Background image

Place a JPEG, PNG, or WebP file (up to 16 MB) next to a published theme file with the same base name (e.g. `nightfall.jpg` beside `nightfall.json`), or ask an agent to set one. Reference it in the theme's CSS:

```css
[data-workspace-area="conversation"] {
  background: var(--theme-background-image) center / cover no-repeat;
}
```

Delete the image file to remove it.
