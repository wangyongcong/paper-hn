# [Paper HN](https://hn.ycwang.me)

Hacker News front page in the style of a print newspaper — read the daily edition at **[hn.ycwang.me](https://hn.ycwang.me)**.

[![Paper HN front page on hn.ycwang.me](screenshot.png)](https://hn.ycwang.me)

## Features

- **Newspaper Broadsheet Layout** — Organizes stories into a front-page lead, featured stories, a balanced multi-column grid, News in Brief, and Classifieds, adapting cleanly across desktop, tablet, and mobile screens.
- **Print Typography & Smart Image Layout** — Pairs classic newspaper serif typography with a warm paper palette, adjusts story cards automatically for portrait or landscape images, and shows direct Hacker News comment links.
- **Daily Archive & Calendar** — Browse past daily editions using the date picker in the masthead, **Prev / Next** buttons, or `[` and `]` keyboard shortcuts.
- **Cleaner Story Excerpts** — Pulls concise, readable previews from linked articles while filtering out clutter like cookie notices, bylines, and navigation text.
- **Automatic Daily Publishing** — Builds and publishes a fresh edition every day on GitHub Pages while preserving the full archive of past editions.

## How to Run

```bash
yarn install
yarn generate
```

This generates `index.html`, a dated archive in `editions/YYYY-MM-DD.html`, and `editions.json`.

Fetch fresh stories from Hacker News (bypassing the local cache):

```bash
yarn generate:fresh
```

Automatically regenerate as you edit:

```bash
yarn run watch
```

## Automatic Daily Publishing (GitHub Pages)

[`.github/workflows/daily-edition.yml`](.github/workflows/daily-edition.yml) builds a new daily edition at 12:17 UTC and publishes it to the `gh-pages` branch (with `CNAME` set to `hn.ycwang.me`) while preserving previous editions.

1. Push to a public GitHub repository.
2. Run **Actions → Daily Paper HN Edition → Run workflow** once (or wait for the next scheduled run).
3. In your DNS provider for `ycwang.me`, add a `CNAME` record for `hn` pointing to `wangyongcong.github.io`.
4. In **Settings → Pages**, set **Source** to **Deploy from a branch** → `gh-pages` / `/ (root)`, set **Custom domain** to `hn.ycwang.me`, and enable **Enforce HTTPS**.

---

Forked from [wolfgang42/paper-hn](https://github.com/wolfgang42/paper-hn) by [Wolfgang Faust](https://www.wolfgangfaust.com/project/paper-hn/).
