# MiniVault

register: product

MiniVault is a free desktop app for small CAD teams (mostly SolidWorks) who keep their files in a
GitHub repository. It checks files out and in, locks them so two people don't edit the same part,
shows versions, releases, change orders, comments and to-dos, and works offline when it has to.

**Who uses it:** engineers and students in a small team, at a desk next to SolidWorks, often for
hours. They want to see at once who has what and get back to modelling.

**Tone:** calm and exact. The interface disappears into the task; colour carries meaning only
(green fine, orange attention, red problem, blue mine). No decoration, no celebration.

**Motion:** 120–240 ms, eased out, state only (loading, feedback, something new, something gone).
Transform and opacity; never an animated blur; nothing stays invisible if an animation pauses.
Reduced motion: changes happen at once, short fades excepted. One block in `styles.css` handles it.

**Platforms:** macOS (WKWebView in v2, Electron in 1.x) and Windows (WebView2 / Electron).
English and Swedish (`src/i18n`). Light and dark, glass on the sidebar, action bar, menus and
overlay only, with solid fallbacks for reduced transparency and increased contrast.
