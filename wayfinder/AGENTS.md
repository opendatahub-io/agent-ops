# Wayfinder agent guide

Wayfinder is a public, static status site for AI platform components. OpenShell
is its initial catalog entry. Read `README.md` in this directory for the current
data sources, release semantics, and local setup.

## Structure

- `products.json` is the catalog of products, guides, images, and workflows.
- `sync.py` fetches public sources and generates `data/status.json`.
- `index.html`, `app.js`, and `styles.css` are the browser application; there
  is no build step or frontend framework.
- `tests/test_sync.py` tests the sync and `tests/test_app.mjs` exercises the
  renderer using a minimal DOM adapter.
- `../.github/workflows/wayfinder-tests.yml` runs checks; `wayfinder-pages.yml`
  refreshes data and packages and deploys the site to GitHub Pages.

## Data and correctness

- Use public data only. Do not add private data, secrets, or credentials to the
  catalog, generated snapshot, or site. The sync may use `GITHUB_TOKEN` or a
  local `gh` token for public GitHub API rate limits.
- Keep the catalog, sync output, frontend validation and renderer, and tests in
  agreement when changing data fields. `data/status.json` is generated and
  ignored by Git; change the catalog or sync code rather than committing it.
- Preserve useful guides and navigation when status data is unavailable, and
  preserve the selected product and tab when status updates arrive. Treat
  missing, stale, or unverified data as such; do not imply image availability
  or an independent CI run proves deployment validation. Keep ODH midstream and
  RHDS downstream sources clearly labeled.
- Keep each status, build, test result, digest, and link clearly associated
  with the exact image, release, or workflow it describes. Check both the data
  mapping and its visual placement: a sandbox image's status must not appear
  to describe the CLI image, for example. Label shared or independent results
  clearly rather than implying an association the evidence does not support.
- For OpenShell, release entries come from ODH version tags and the core images
  marked `release: true`; `odh-stable` tracks builds separately. Do not silently
  fall back to an older release when the newest one is incomplete.

## Links

- Make link text and context clear about the destination. Open and verify links
  to ensure they show what is advertised; a URL that includes a tag is not
  enough if the page only displays all tags. If a destination cannot be
  verified, report that limitation rather than claiming it was verified.
- Quay browser links currently cannot reliably open a specific tag or build.
  Unless a working method is verified, link to and label the repository or
  tags page instead. Pull commands can still specify a tag or digest.

## UI, accessibility, and mobile

- Preserve the current static, dependency-light setup and responsive behavior.
  For UI changes, inspect the site in a browser as well as running relevant
  tests. Check narrow/mobile screens and interactions, including navigation and
  controls. Actively preserve the mobile experience: if a change harms it,
  provide mobile-specific styling, an alternative layout, or another suitable
  solution.
- Make controls accessible: use appropriate semantic elements, accessible
  names and state attributes where needed, keyboard interaction, and visible
  focus. Ensure icons and status information are understandable to screen
  readers and do not rely on color alone.
- Keep equivalent elements consistent across tabs: reuse styles for top-level
  headings, descriptions, subtitles, and other shared patterns where possible.
  Deviate only for a clear reason that improves readability, usability, or
  the user experience.
- Prefer existing styles and conventions to new ones. Reuse status badges with
  the appropriate meaning and the same copy icon; use the monospace typeface
  for digests and code. Image links and other links generally underline on
  hover, light buttons and clickable cards use a red border on hover, and
  external links generally use an upward arrow. Reuse the existing red and
  text colors; primary red buttons may use the existing darker hover color.
  Introduce new colors or shades only when the design calls for them to
  improve readability, layout, usability, or visibility.
- When independently introducing a new style that departs from existing
  conventions, mention the change and its reason to the developer after
  implementing it. There is no need to call out styling explicitly requested
  or naturally implied by the task.

## Navigation and content

- Keep the project sidebar minimal and uncluttered, with room for additional
  projects to be added while keeping navigation clear.
- Prefer scrolling to pagination. Use the Releases tab as a guide for when a
  section is long enough to paginate; do not introduce pagination solely for
  one overflowing item. Once pagination is established, a single item may
  overflow onto a later page. For Documentation sections, paginate when there
  are more than six cards, with at most six per page, and keep the section at
  the same height even when the final page has fewer cards.
- When using pagination, put the most useful and commonly needed information
  first, unless a natural ordering or existing sort and filter controls make
  more sense. For example, releases belong in chronological order; setup guides
  should generally precede niche documentation.
- Make important sections and features discoverable. Where a long page could
  hide sections below the fold, use a minimal quick navigation like the one on
  Container Images to show what exists and help users reach it.
- Make significant changes to familiar workflows or page structure
  deliberately. Consider how returning users find and use frequent actions,
  such as copying pull commands. Changes that correct misleading information
  or substantially improve usability, accessibility, or the user experience
  can justify disrupting a familiar flow.

## Deployment and documentation

- If adding a runtime asset or changing asset paths, update the Pages packaging
  workflow too: it explicitly copies the files it publishes.
- Update the README when behavior or setup changes.

## Verification

Run from `wayfinder/`; CI uses Python 3.12 and Node 22:

```sh
python3 -m unittest discover tests/ -v
node --check app.js
node --test tests/test_app.mjs
```

The tests do not require live registry or inference-provider requests. For local
visual inspection, run `python3 sync.py` to fetch a fresh snapshot, then
`python3 -m http.server 8787`. Sync contacts public services and may use a local
GitHub token; it writes the ignored status snapshot.
