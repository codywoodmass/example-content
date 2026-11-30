# EC Time Tracker (floating desktop widget)

A tiny Electron shell that opens the studio portal's time-tracker page
(`/portal/studio/widget` on the live site) in a floating, frameless,
always-on-top, semi-transparent panel — visible over every app, not just
the browser. All the actual logic (project list, start/stop, the
counter) lives on the real site; this project only supplies the window
chrome around it, so it never needs updating when the portal changes.

## Run it (each person, on their own Mac)

```bash
cd desktop-widget
npm install
npm start
```

A small panel appears top-right of your screen. Sign in once (your
normal studio login) — pick a project, hit Start, and it'll show a red
counter while tracking. Drag it anywhere by its header strip. The ✕
hides it (the timer keeps running); reopen it from the menu-bar icon
(the pale/dark emblem) near the clock, or relaunch the app, which also
installs it to launch automatically at login from then on.

## Package it into a real .app (optional, to hand to the team)

```bash
cd desktop-widget
npm install
npm run dist:mac
```

The finished app lands in `desktop-widget/release/mac*/EC Time
Tracker.app` (and a matching `.zip` next to it, handy for sending to
someone else). It's unsigned (no Apple Developer account used), so the
first time anyone opens it, Gatekeeper will say it's from an
unidentified developer — right-click the app → **Open** → **Open**
gets past that once; after that it opens normally like any other app.

## Notes

- It points at `https://examplecontent.co.nz/portal/studio/widget` by
  default. To test against a local `npm run dev` server instead, run
  `EC_WIDGET_URL=http://localhost:3000/portal/studio/widget npm start`.
- It's a menu-bar-only app (no Dock icon) by design — quit it from the
  tray menu's "Quit EC Time Tracker", not Cmd+Q (there's no app window
  focus to send that to).
