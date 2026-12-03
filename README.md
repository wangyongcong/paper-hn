# [Paper HN](https://www.wolfgangfaust.com/project/paper-hn/)
Hacker News front page in the style of a print newspaper.

![](screenshot.png)

## How to run
```
yarn install
yarn generate
```
This creates `index.html`, an archived `editions/YYYY-MM-DD.html`, and `editions.json`.

To fetch fresh stories from Hacker News (bypassing the local HN API cache):
```
yarn generate:fresh
```

To automatically regenerate the output as you make changes:
```
yarn run watch
```

## Automatic daily publishing (free on GitHub Pages)
- `.github/workflows/daily-edition.yml` builds a new daily edition at 12:00 UTC and publishes it to the `gh-pages` branch (with `CNAME` set to `hn.ycwang.me`) while preserving all previous editions and their JSON snapshots (`data/YYYY-MM-DD.json`) for calendar navigation.
- `.github/workflows/rebuild-style.yml` re-renders saved editions from `data/*.json` **without fetching HN feeds** whenever `index.pug` is pushed to `main` (or manually via **Actions → Rebuild Paper HN Style**).

1. Push to a public GitHub repository.
2. Run **Actions → Daily Paper HN Edition → Run workflow** once (or wait for the next scheduled run).
3. In your DNS provider for `ycwang.me`, add a `CNAME` record for `hn` pointing to `wangyongcong.github.io`.
4. In **Settings → Pages**, set **Source** to **Deploy from a branch** → `gh-pages` / `/ (root)`, set **Custom domain** to `hn.ycwang.me`, and enable **Enforce HTTPS**.
