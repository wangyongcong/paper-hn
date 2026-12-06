# [Paper HN](https://hn.ycwang.me)

Hacker News front page in the style of a print newspaper — read the daily edition at **[hn.ycwang.me](https://hn.ycwang.me)**.

[![Paper HN front page on hn.ycwang.me](screenshot.png)](https://hn.ycwang.me)

## Features

- **Newspaper Broadsheet Layout** — Organizes stories into a front-page lead, featured stories, a balanced multi-column grid, News in Brief, and Classifieds, adapting cleanly across desktop, tablet, and mobile screens.
- **Print Typography & Smart Image Layout** — Pairs classic newspaper serif typography with a warm paper palette, adjusts story cards automatically for portrait or landscape images, and shows direct Hacker News comment links.
- **Daily Archive & Calendar** — Browse past daily editions using the date picker in the masthead, **Prev / Next** buttons, or `[` and `]` keyboard shortcuts.
- **Cleaner Story Excerpts** — Pulls concise, readable previews from linked articles while filtering out clutter like cookie notices, bylines, and navigation text.
- **Full-Page Broadsheet Screenshot** — Capture and download the entire front page as a clean, margin-free desktop PNG directly in the browser from the Colophon (**Save front page as image**), ready for sharing.
- **Automatic Daily Publishing** — Builds and publishes a fresh edition every day on GitHub Pages while preserving the full archive of past editions.

## How to Run

```bash
yarn install
yarn generate
```

This generates `index.html`, a dated archive in `editions/YYYY-MM-DD.html`, a companion snapshot in `data/YYYY-MM-DD.json`, and `editions.json`.

Fetch fresh stories from Hacker News (bypassing the local cache):

```bash
yarn generate:fresh
```

Re-layout saved editions without fetching (defaults to the latest edition; supports `--date`, `--from`/`--to`, `--days`, and optional `--reextract` to refresh article previews while keeping the saved HN lineup):

```bash
yarn rebuild
yarn rebuild --date 2026-12-04
yarn rebuild --from 2026-12-01 --to 2026-12-04
yarn rebuild --days 7
yarn rebuild --days 3 --reextract
```

Automatically regenerate as you edit:

```bash
yarn run watch
```

## Automatic Daily Publishing (GitHub Pages)

- [`.github/workflows/daily-edition.yml`](.github/workflows/daily-edition.yml) builds a new daily edition at 7:07 AM `America/Chicago` (CST/CDT) (with backup slots at 8:23 AM and 9:41 AM that automatically skip if today's edition is already published) and publishes it to the `gh-pages` branch (with `CNAME` set to `hn.ycwang.me`) along with a compact companion snapshot (`data/YYYY-MM-DD.json`) while preserving previous editions.
- [`.github/workflows/rebuild-style.yml`](.github/workflows/rebuild-style.yml) is manually triggered via **Actions → Rebuild Paper HN Style** to re-render **only the latest edition by default** (or a chosen date / day period) from its saved snapshot (falling back to existing HTML if no JSON snapshot exists yet) **without fetching**, with an optional `reextract` checkbox to re-extract article previews while keeping the exact saved HN lineup.

1. Push to a public GitHub repository.
2. Run **Actions → Daily Paper HN Edition → Run workflow** once (or wait for the next scheduled run).
3. In your DNS provider for `ycwang.me`, add a `CNAME` record for `hn` pointing to `wangyongcong.github.io`.
4. In **Settings → Pages**, set **Source** to **Deploy from a branch** → `gh-pages` / `/ (root)`, set **Custom domain** to `hn.ycwang.me`, and enable **Enforce HTTPS**.

---

Forked from [wolfgang42/paper-hn](https://github.com/wolfgang42/paper-hn) by [Wolfgang Faust](https://www.wolfgangfaust.com/project/paper-hn/).
