/* ── Helpers ─────────────────────────────────────────────────────────── */

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function lineIcon(pathData) {
  const namespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(namespace, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("width", "14");
  icon.setAttribute("height", "14");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", pathData);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  icon.append(path);
  return icon;
}

function formatDate(value, timeZone) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone }).format(d);
}

function extLink(url, text, cls) {
  const a = el("a", cls, text);
  a.href = url;
  a.target = "_blank";
  a.rel = "noreferrer";
  return a;
}

function statusPill(workflow) {
  const s = workflow.status;
  const c = workflow.conclusion;
  if (s === "queued" || s === "pending" || s === "waiting") return ["Queued", "pill-info"];
  if (s === "in_progress") return ["Running", "pill-warn"];
  if (c === "success") return ["Passed", "pill-ok"];
  if (c === "failure" || c === "timed_out") return ["Failed", "pill-bad"];
  if (c === "cancelled") return ["Cancelled", "pill-neutral"];
  if (c === "skipped") return ["Skipped", "pill-neutral"];
  return ["No data", "pill-neutral"];
}

function repositoryLabel(repo) {
  if (repo.startsWith("opendatahub-io/")) return `Midstream · ${repo}`;
  if (repo.startsWith("red-hat-data-services/")) return `Downstream · ${repo}`;
  return repo;
}

/* ── Pagination ─────────────────────────────────────────────────────── */

const PAGE_SIZE = 6;

function paginate(items, page, pageSize = PAGE_SIZE) {
  const start = (page - 1) * pageSize;
  return {
    items: items.slice(start, start + pageSize),
    start,
    page,
    totalPages: Math.max(1, Math.ceil(items.length / pageSize)),
    total: items.length,
  };
}

function renderPager(page, totalPages, onPage, { arrowsOnly = false } = {}) {
  if (totalPages <= 1) return null;
  const bar = el("div", "pager");
  const prev = el("button", "pager-btn", arrowsOnly ? "←" : "← Previous");
  prev.type = "button";
  prev.setAttribute("aria-label", "Previous page");
  prev.disabled = page <= 1;
  prev.addEventListener("click", () => onPage(page - 1));
  bar.append(prev);
  bar.append(el("span", "pager-info", `Page ${page} of ${totalPages}`));
  const next = el("button", "pager-btn", arrowsOnly ? "→" : "Next →");
  next.type = "button";
  next.setAttribute("aria-label", "Next page");
  next.disabled = page >= totalPages;
  next.addEventListener("click", () => onPage(page + 1));
  bar.append(next);
  return bar;
}

const copyAttempts = new WeakMap();

async function copyCmd(text, feedback, original = feedback.textContent) {
  const previous = copyAttempts.get(feedback);
  const attempt = { original: previous?.original ?? original };
  copyAttempts.set(feedback, attempt);
  let copied;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    copied = false;
  }
  if (copyAttempts.get(feedback) !== attempt) return;
  feedback.textContent = copied ? "Copied!" : "Error";
  if (copied) feedback.dataset.copied = "";
  else delete feedback.dataset.copied;
  setTimeout(() => {
    if (copyAttempts.get(feedback) !== attempt) return;
    feedback.textContent = attempt.original;
    delete feedback.dataset.copied;
    copyAttempts.delete(feedback);
  }, 1400);
}

function cmdBlock(value, label) {
  const pull = el("div", "image-pull");
  const command = el("code", "image-command");
  command.textContent = value;
  command.tabIndex = 0;
  const copy = el("button", "image-copy");
  const feedback = el("span", "image-copy-icon");
  feedback.setAttribute("aria-live", "polite");
  copy.type = "button";
  copy.title = label;
  copy.setAttribute("aria-label", label);
  copy.append(feedback);
  copy.addEventListener("click", () => copyCmd(command.textContent, feedback, ""));
  pull.append(command, copy);
  function setCommand(value) {
    if (command.textContent === value) return;
    copyAttempts.delete(feedback);
    feedback.textContent = "";
    delete feedback.dataset.copied;
    command.textContent = value;
  }
  return { pull, setCommand };
}

function copyPullButton(command, text = "Copy pull command") {
  const button = el("button", "image-build-copy");
  button.type = "button";
  const label = el("span", "image-build-copy-label", text);
  label.setAttribute("aria-live", "polite");
  const icon = el("span", "image-copy-icon");
  icon.setAttribute("aria-hidden", "true");
  button.append(label, icon);
  button.addEventListener("click", () => copyCmd(command, label));
  return button;
}

/* ── Data fetching ──────────────────────────────────────────────────── */

let catalog = null;
let liveData = null;
let liveDataError = false;

async function fetchJson(path) {
  const response = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`GET ${path} failed: HTTP ${response.status}`);
  return response.json();
}

function requireRecord(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`Invalid ${path}: expected an object`);
  }
}

function requireText(value, path) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`Invalid ${path}: expected nonempty text`);
  }
}

function textFields(value, fields, path) {
  for (const key of fields) {
    if (value[key] != null && typeof value[key] !== "string") {
      throw new TypeError(`Invalid ${path}.${key}: expected text`);
    }
  }
}

function webLink(value, path) {
  requireText(value, path);
  if (!["https:", "http:"].includes(new URL(value).protocol)) {
    throw new TypeError(`Invalid ${path}: expected an HTTP(S) URL`);
  }
}

function githubLink(value, path) {
  webLink(value, path);
  if (new URL(value).origin !== "https://github.com") throw new TypeError(`Invalid ${path}: expected a GitHub URL`);
}

function entries(value, key, path, validate, required = false) {
  const list = value[key];
  if (list == null && !required) return;
  if (!Array.isArray(list)) throw new TypeError(`Invalid ${path}.${key}: expected an array`);
  list.forEach((entry, index) => {
    const itemPath = `${path}.${key}[${index}]`;
    requireRecord(entry, itemPath);
    validate(entry, itemPath);
  });
}

function validateTag(tag, path, checkName = true) {
  textFields(tag, ["name", "digest", "lastModified"], path);
  if (checkName && tag.name != null && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag.name)) {
    throw new TypeError(`Invalid ${path}.name`);
  }
  if (tag.digest != null && !/^sha256:[0-9a-f]{64}$/.test(tag.digest)) {
    throw new TypeError(`Invalid ${path}.digest`);
  }
}

function validateData(data, kind) {
  requireRecord(data, kind);
  textFields(data, ["generatedAt"], kind);
  entries(data, "products", kind, (product, path) => {
    requireText(product.key, `${path}.key`);
    if (kind === "catalog") {
      requireText(product.name, `${path}.name`);
      textFields(product, ["tagline", "description", "sourceLabel", "releaseRepo"], path);
      if (product.source != null) webLink(product.source, `${path}.source`);
      for (const key of ["docs", "downloads"]) {
        entries(product, key, path, (item, itemPath) => {
          requireText(item.title, `${itemPath}.title`);
          textFields(item, ["detail", "value", "icon", "group"], itemPath);
          if (key === "downloads") textFields(item, ["callout", "requirements"], itemPath);
          if (key === "docs" || item.url != null) webLink(item.url, `${itemPath}.url`);
        });
      }
    }
    if (product.docsVersions != null) {
      requireRecord(product.docsVersions, `${path}.docsVersions`);
      entries(product.docsVersions, "versions", `${path}.docsVersions`, (version, versionPath) => {
        requireText(version.id, `${versionPath}.id`);
        requireText(version.label, `${versionPath}.label`);
        if (!/^(latest|dev|v\d+\.\d+\.\d+)$/.test(version.id)) throw new TypeError(`Invalid ${versionPath}.id`);
      }, true);
      requireRecord(product.docsVersions.pages, `${path}.docsVersions.pages`);
      for (const [source, versions] of Object.entries(product.docsVersions.pages)) {
        webLink(source, `${path}.docsVersions.pages key`);
        requireRecord(versions, `${path}.docsVersions.pages entry`);
        for (const url of Object.values(versions)) {
          webLink(url, `${path}.docsVersions.pages URL`);
          if (new URL(url).origin !== "https://docs.nvidia.com") throw new TypeError("Invalid documentation host");
        }
      }
    }
    entries(product, "images", path, (image, imagePath) => {
      requireText(image.name, `${imagePath}.name`);
      requireText(image.repository, `${imagePath}.repository`);
      textFields(image, ["role", "pullTag", "lastModified", "group"], imagePath);
      if (image.unavailable !== undefined && typeof image.unavailable !== "boolean") {
        throw new TypeError(`Invalid ${imagePath}.unavailable`);
      }
      if (image.pullLookupFailed != null && typeof image.pullLookupFailed !== "boolean") {
        throw new TypeError(`Invalid ${imagePath}.pullLookupFailed`);
      }
      if (image.pull != null) {
        requireRecord(image.pull, `${imagePath}.pull`);
        validateTag(image.pull, `${imagePath}.pull`);
      }
      if (image.konfluxBuild != null) {
        const buildPath = `${imagePath}.konfluxBuild`;
        requireRecord(image.konfluxBuild, buildPath);
        requireText(image.konfluxBuild.digest, `${buildPath}.digest`);
        const build = image.konfluxBuild;
        githubLink(build.url, `${buildPath}.url`);
        if (build.revision != null && (typeof build.revision !== "string" || !/^[0-9a-f]{40}$/.test(build.revision))) {
          throw new TypeError(`Invalid ${buildPath}.revision`);
        }
        if (build.commitUrl != null) githubLink(build.commitUrl, `${buildPath}.commitUrl`);
        if (build.commitsBehind != null && (!Number.isSafeInteger(build.commitsBehind) || build.commitsBehind < 0)) {
          throw new TypeError(`Invalid ${buildPath}.commitsBehind`);
        }
        if (build.mainBuild != null) {
          const mainPath = `${buildPath}.mainBuild`;
          requireRecord(build.mainBuild, mainPath);
          textFields(build.mainBuild, ["state", "label"], mainPath);
          githubLink(build.mainBuild.url, `${mainPath}.url`);
        }
      }
      for (const key of ["builds", "channels"]) {
        entries(image, key, imagePath, (tag, tagPath) => {
          requireText(tag.name, `${tagPath}.name`);
          validateTag(tag, tagPath);
        });
      }
    });
    entries(product, "workflows", path, (workflow, workflowPath) => {
      requireText(workflow.name, `${workflowPath}.name`);
      requireText(workflow.repo, `${workflowPath}.repo`);
      textFields(workflow, ["status", "conclusion", "branch", "sha", "updatedAt"], workflowPath);
      if (workflow.url != null) webLink(workflow.url, `${workflowPath}.url`);
    });
    entries(product, "releases", path, (release, releasePath) => {
      requireText(release.tag, `${releasePath}.tag`);
      requireText(release.upstreamVersion, `${releasePath}.upstreamVersion`);
      if (typeof release.allBuilt !== "boolean") throw new TypeError(`Invalid ${releasePath}.allBuilt`);
      entries(release, "components", releasePath, (component, componentPath) => {
        requireText(component.repository, `${componentPath}.repository`);
        requireText(component.tag, `${componentPath}.tag`);
        if (!/^quay\.io\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/.test(component.repository)) {
          throw new TypeError(`Invalid ${componentPath}.repository`);
        }
        if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(component.tag)) {
          throw new TypeError(`Invalid ${componentPath}.tag`);
        }
        if (component.found !== null && typeof component.found !== "boolean") throw new TypeError(`Invalid ${componentPath}.found`);
        textFields(component, ["name", "digest", "lastModified"], componentPath);
        validateTag(component, componentPath, false);
        if (component.found || component.registryUrl != null) webLink(component.registryUrl, `${componentPath}.registryUrl`);
      }, true);
    });
  }, true);
  return data;
}

async function loadData() {
  catalog = validateData(await fetchJson("products.json"), "catalog");
}

async function loadStatus() {
  liveDataError = false;
  try {
    liveData = validateData(await fetchJson("data/status.json"), "status");
  } catch (error) {
    liveDataError = true;
    liveData = null;
    console.error("Live status unavailable", {
      stage: "load_status", code: "STATUS_LOAD_FAILED", resource: "data/status.json", cause: error,
    });
  }
  updateSyncTime();
  const product = catalog.products.find(p => p.key === activeKey);
  if (!product) return;
  const destination = document.activeElement?.dataset.quickNavDestination;
  const openHistories = [...contentInner.querySelectorAll(".image-builds")].filter(node => node.open).map(node => node.id);
  const focusedHistory = document.activeElement?.parentElement?.classList.contains("image-builds")
    ? document.activeElement.parentElement.id : null;
  renderProduct(product);
  for (const id of openHistories) {
    const history = document.getElementById(id);
    if (history) {
      history.open = true;
      if (id === focusedHistory) history.firstElementChild?.focus({ preventScroll: true });
    }
  }
  const heading = destination && [...contentInner.querySelectorAll("[data-quick-nav-destination]")]
    .find(node => node.dataset.quickNavDestination === destination);
  if (heading) heading.focus({ preventScroll: true });
  else updateQuickNav?.();
}

function liveProduct(key) {
  return (liveData?.products || []).find(p => p.key === key) || null;
}

/* ── Sidebar ────────────────────────────────────────────────────────── */

const nav = document.getElementById("product-nav");
const syncEl = document.getElementById("sync-time");
const contentInner = document.getElementById("content-inner");
const sidebar = document.getElementById("sidebar");
const toggle = document.getElementById("menu-toggle");
const brandIcon = document.getElementById("sidebar-brand-icon");
let activeKey = null;
let activeTab = null;
let updateQuickNav = null;
const selectedCIRepositories = new Map();

window.addEventListener("scroll", () => updateQuickNav?.(), { passive: true });
window.addEventListener("resize", () => updateQuickNav?.(true));
window.addEventListener("click", event => {
  if (window.innerWidth <= 768 && sidebar.classList.contains("open")
    && !sidebar.contains(event.target) && !toggle.contains(event.target)) {
    sidebar.classList.remove("open");
    event.stopPropagation();
  }
  const filter = document.getElementById("release-filter");
  if (filter?.open && !event.composedPath().includes(filter)) filter.open = false;
}, { capture: true });

toggle.addEventListener("click", () => sidebar.classList.toggle("open"));
brandIcon.addEventListener("click", () => {
  if (window.innerWidth <= 768) sidebar.classList.remove("open");
});

function buildNav() {
  const products = catalog?.products || [];
  products.forEach(product => {
    const item = el("a", "nav-item", product.name);
    item.href = "#" + encodeURIComponent(product.key);
    item.dataset.key = product.key;
    item.addEventListener("click", event => {
      if (event.button > 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      selectProduct(product.key);
    });
    nav.append(item);
  });
  updateSyncTime();
}

function updateSyncTime() {
  if (liveData?.generatedAt) {
    syncEl.textContent = "Synced " + formatDate(liveData.generatedAt);
  } else if (liveDataError) {
    syncEl.textContent = "Status unavailable";
  } else {
    syncEl.textContent = "Loading status…";
  }
}

function selectProduct(key) {
  activeKey = key;
  activeTab = null;
  nav.querySelectorAll(".nav-item").forEach(item => {
    item.classList.toggle("active", item.dataset.key === key);
  });
  sidebar.classList.remove("open");
  const product = (catalog?.products || []).find(p => p.key === key);
  if (!product) return;
  renderProduct(product);
  window.scrollTo(0, 0);
  history.replaceState(null, "", "#" + key);
}

/* ── Tab system ─────────────────────────────────────────────────────── */

const TABS = [
  { id: "install", label: "Install" },
  { id: "images", label: "Container Images" },
  { id: "docs", label: "Documentation" },
  { id: "status", label: "Status" },
  { id: "releases", label: "Releases" },
];

function renderTabs(product, live) {
  const bar = el("div", "tab-bar");
  for (const tab of TABS) {
    if (tab.id === "status" && !product.workflows?.length) continue;
    if (tab.id === "releases" && !product.releaseRepo) continue;
    const btn = el("button", "tab-btn", tab.label);
    btn.id = `tab-${tab.id}`;
    btn.dataset.tab = tab.id;
    btn.type = "button";
    if (tab.id === (activeTab || "install")) btn.classList.add("active");
    btn.addEventListener("click", () => switchTab(tab.id, product, live));
    bar.append(btn);
  }
  return bar;
}

function switchTab(tabId, product, live) {
  if (activeTab === tabId) return;
  activeTab = tabId;
  document.querySelectorAll(".tab-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.tab === tabId);
  });
  const pane = document.getElementById("tab-pane");
  if (!pane) return;
  pane.replaceChildren(renderTabContent(tabId, product, live));
  pane.scrollTop = 0;
  updateQuickNav?.();
}

function renderTabContent(tabId, product, live) {
  updateQuickNav = null;
  const frag = document.createDocumentFragment();
  switch (tabId) {
    case "status": frag.append(renderStatus(product, live)); break;
    case "releases": frag.append(renderReleases(product, live)); break;
    case "images": frag.append(renderImages(product, live)); break;
    case "install": frag.append(renderInstall(product, live)); break;
    case "docs": frag.append(renderDocs(product, live)); break;
  }
  return frag;
}

/* ── Renderers ──────────────────────────────────────────────────────── */

function renderHero(p) {
  const hero = el("div", "hero");
  hero.append(el("div", "hero-eyebrow", "Red Hat OpenShift AI"));
  hero.append(el("h1", null, p.name));
  if (p.tagline) hero.append(el("p", "hero-tagline", p.tagline));
  if (p.description) hero.append(el("p", "hero-description", p.description));
  const actions = el("div", "hero-actions");
  const primaryDoc = (p.docs || []).find(d => d.url);
  if (primaryDoc) actions.append(extLink(primaryDoc.url, "Get started →", "btn btn-primary"));
  if (p.source) actions.append(extLink(p.source, p.sourceLabel || "Source code", "btn btn-secondary"));
  hero.append(actions);
  return hero;
}

function renderE2eImage(image, observed, product, live) {
  const card = el("section", "image-card e2e-image");
  const tag = observed?.pull?.name || defaultImageTag(image);
  const digest = observed?.pull?.digest;
  const timestamp = observed?.pull?.lastModified;
  const build = digest && observed.konfluxBuild?.digest === digest ? observed.konfluxBuild : null;
  const header = el("header", "e2e-image-header");
  header.append(el("h3", null, "E2E test runner image"), renderE2eBuildBadge(build));
  card.append(header);

  if (image.role || build) {
    const role = el("p", "role", image.role || "");
    if (build) {
      if (image.role) role.append(document.createTextNode(" "));
      role.append(extLink(build.url, "View published image build ↗", "check-link e2e-konflux-link"));
    }
    card.append(role);
  }
  if (digest) card.append(renderE2eBuildDetails(build));
  const { pull } = cmdBlock(`podman pull ${image.repository}:${tag}`, "Copy pull command");
  const details = imageTagDetails(image, `e2e-sha-${imageIdentity(image)}`);
  const meta = [tag === "odh-stable" ? `${tag} (rolling tag)` : tag];
  if (timestamp) meta.push(`Published ${formatDate(timestamp, "UTC")} UTC`);
  details.update(meta.join(" · "), digest);
  card.append(pull, details.meta, details.digest);
  if (!observed || observed.unavailable) {
    card.append(el("p", "e2e-notice", "Registry snapshot unavailable."));
  } else if (observed.pullLookupFailed) {
    card.append(el("p", "e2e-notice", `Registry lookup for tag ${tag} failed during sync.`));
  } else if (!observed.pull) {
    card.append(el("p", "e2e-notice", `Tag ${tag} was missing from the registry snapshot.`));
  } else if (!digest) {
    card.append(el("p", "e2e-notice", "Image digest unavailable."));
  }

  const actions = el("footer", "image-builds e2e-actions");
  const history = el("a", "check-link", "View build history");
  const historyId = imageBuildHistoryId(image);
  history.href = "#tab-images";
  history.addEventListener("click", event => {
    event.preventDefault();
    switchTab("images", product, live);
    const builds = document.getElementById(historyId);
    builds.open = true;
    const summary = builds.firstElementChild;
    summary.focus();
    summary.scrollIntoView({ block: "start" });
  });
  actions.append(history);
  card.append(actions);
  return card;
}

function renderE2eBuildBadge(build) {
  const behind = build?.commitsBehind;
  const badgeClass = "pill e2e-build-badge";
  if (behind === 0) return el("span", `${badgeClass} pill-ok`, "Up-to-date");
  if (!(behind > 0)) return el("span", `${badgeClass} pill-neutral`, "Unknown");

  const newer = build.mainBuild;
  switch (newer?.state ?? newer?.label) {
    case "queued":
    case "Latest build queued":
      return extLink(newer.url, "Main build queued", `${badgeClass} pill-warn`);
    case "in_progress":
    case "Latest build in progress":
      return extLink(newer.url, "Main build in progress", `${badgeClass} pill-warn`);
    case "failed":
    case "Latest build failed":
      return extLink(newer.url, "Main build failed", `${badgeClass} pill-bad`);
    default:
      return el("span", `${badgeClass} pill-bad`, "Stale");
  }
}

function renderE2eBuildDetails(build) {
  const details = el("div", "image-meta e2e-build-details");
  const behind = build?.commitsBehind;
  let freshness = "Freshness unknown";
  if (behind === 0) freshness = "Current with main";
  else if (behind > 0) freshness = `${behind} ${behind === 1 ? "commit" : "commits"} behind main`;

  if (build?.revision && build.commitUrl) {
    const source = el("span", null, "Built from ");
    const commit = extLink(build.commitUrl, `${build.revision.slice(0, 7)} ↗`, "check-link commit-link");
    commit.setAttribute("aria-label", `Source commit ${build.revision}`);
    source.append(commit, el("span", "e2e-build-freshness", ` (${freshness.toLowerCase()})`));
    details.append(source);
  } else {
    details.append(el("span", null, freshness));
  }

  return details;
}

function renderReleaseRows(releases) {
  const rows = document.createDocumentFragment();
  for (const rel of releases) {
    const row = el("div", "release-row");
    const header = el("div", "release-header");
    const title = el("div", "release-title");
    title.append(el("strong", null, `OpenShell ${rel.upstreamVersion}`));
    title.append(el("span", "release-tag", rel.tag));
    header.append(title);
    const unknown = rel.components?.some(comp => comp.found === null);
    const pillText = rel.allBuilt ? "Images available" : unknown ? "Image checks incomplete" : "Images incomplete";
    const pillCls = rel.allBuilt ? "pill pill-ok" : "pill pill-warn";
    header.append(el("span", pillCls, pillText));
    row.append(header);

    const compList = el("div", "release-components");
    for (const comp of rel.components || []) {
      const item = el("div", "release-comp");
      const statusIcon = comp.found === null ? "?" : comp.found ? "✓" : "✗";
      const statusCls = comp.found === null ? null : comp.found ? "comp-ok" : "comp-missing";
      const status = el("span", statusCls, statusIcon);
      status.setAttribute("role", "img");
      status.setAttribute("aria-label", comp.found === null ? "Image tag lookup failed" : comp.found ? "Image tag found" : "Image tag missing");
      item.append(status);
      const nameShort = comp.repository.replace("quay.io/opendatahub/", "");
      item.append(el("span", "comp-label", `${nameShort}:${comp.tag}`));
      if (comp.found && comp.lastModified) {
        item.append(el("span", "comp-meta", formatDate(comp.lastModified)));
      }
      compList.append(item);
    }
    row.append(compList);
    rows.append(row);
  }
  return rows;
}

function renderReleaseList(releases, heading) {
  const container = el("div");
  const controls = el("header", "image-group-header release-controls");
  const label = el("div");
  const note = el("p", null, "All four component image tags are required for an available release.");
  label.append(el("h3", null, "Release availability"), note);
  const list = el("div");
  list.id = "release-list";
  const pagerContainer = el("div");

  const tagOrder = new Intl.Collator("en", { numeric: true });
  const newestFirst = [...releases].sort((a, b) => tagOrder.compare(b.tag, a.tag));
  const latestAvailable = newestFirst[0]?.allBuilt && newestFirst[0].components?.length ? newestFirst[0] : null;
  if (latestAvailable) {
    const commands = latestAvailable.components.map(({ repository, tag }) => `podman pull ${repository}:${tag}`);
    const copy = copyPullButton(commands.join("\n"), "Quick copy latest release pull");
    copy.classList.add("release-quick-copy");
    copy.title = `Copy pull commands for ${latestAvailable.tag}`;
    note.append(document.createTextNode(" "), copy);
  }
  const versions = [...new Set(newestFirst.map(release => release.upstreamVersion))];
  const releaseRevision = release => /-(rhaiv\.\d+)$/.exec(release.tag)?.[1];
  const version = imageTagPicker("OpenShell version", [["", "All versions"], ...versions.map(v => [v, `v${v}`])]);
  const revision = imageTagPicker("RHAIV revision", []);
  const filter = el("details", "release-filter");
  filter.id = "release-filter";
  const filterToggle = el("summary", "release-control");
  filterToggle.append(lineIcon("M3 7h18M6 12h12M9 17h6"), el("span", null, "Filter"));
  const filterPanel = el("div", "release-filter-panel");
  const clearFilters = el("button", "release-clear-filters");
  clearFilters.type = "button";
  clearFilters.append(lineIcon("M4 7h16m-14 0 1 13h10l1-13M9 7V4h6v3m-5 3v7m4-7v7"), el("span", null, "Clear filters"));
  filterPanel.append(version.field, revision.field, clearFilters);
  filter.append(filterToggle, filterPanel);
  function closeFilter() {
    if (!filter.open) return;
    filter.open = false;
    filterToggle.focus({ preventScroll: true });
  }
  filter.addEventListener("keydown", event => {
    if (event.key === "Escape") closeFilter();
  });

  const sort = el("button", "release-control release-sort", "Newest ↓");
  sort.type = "button";
  let oldestFirst = false;
  sort.addEventListener("click", () => {
    oldestFirst = !oldestFirst;
    sort.textContent = oldestFirst ? "Oldest ↑" : "Newest ↓";
    filter.open = false;
    updateList();
  });
  const count = el("p", "release-count");
  count.setAttribute("role", "status");
  const actions = el("div", "release-actions");
  actions.append(filter, sort);
  controls.append(label, actions);
  container.append(controls, list, pagerContainer, count);

  function releasesForVersion() {
    return newestFirst.filter(release => !version.select.value || release.upstreamVersion === version.select.value);
  }

  function updateList(page = 1) {
    const visible = releasesForVersion().filter(release =>
      !revision.select.value || releaseRevision(release) === revision.select.value);
    if (oldestFirst) visible.reverse();
    const { items, start, total, totalPages } = paginate(visible, page, 12);
    list.replaceChildren(renderReleaseRows(items));
    const range = items.length > 1 ? `${start + 1}–${start + items.length}` : items.length ? start + 1 : 0;
    count.textContent = `Showing ${range} of ${total} ${total === 1 ? "release" : "releases"}`;
    const pager = renderPager(page, totalPages, nextPage => {
      updateList(nextPage);
      heading.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }, { arrowsOnly: true });
    pagerContainer.replaceChildren(...(pager ? [pager] : []));
  }

  function updateRevisionOptions() {
    const selected = revision.select.value;
    const revisions = [...new Set(releasesForVersion().map(releaseRevision).filter(Boolean))];
    revisions.sort((a, b) => tagOrder.compare(b, a));
    revision.setOptions([["", "All revisions"], ...revisions.map(value => [value, value])]);
    if (revisions.includes(selected)) revision.select.value = selected;
    updateList();
  }

  version.select.addEventListener("change", () => {
    updateRevisionOptions();
    closeFilter();
  });
  revision.select.addEventListener("change", () => {
    updateList();
    closeFilter();
  });
  clearFilters.addEventListener("click", () => {
    version.select.value = "";
    revision.select.value = "";
    updateRevisionOptions();
    closeFilter();
  });
  updateRevisionOptions();
  return container;
}

function renderReleases(product, live) {
  const section = el("div", "section");
  const header = el("header", null);
  const heading = el("h2", null, "Version releases");
  heading.tabIndex = -1;
  const core = (product.images || []).filter(image => image.release);
  const lead = el("p", "section-lead", "See which component images had a matching ODH midstream release tag in Quay at the last sync.");
  if (core.length) {
    const link = el("a", "section-lead-link", "Core images in Container Images");
    link.href = "#core-images";
    link.addEventListener("click", event => {
      event.preventDefault();
      switchTab("images", product, live);
      const heading = document.getElementById("core-images");
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: "start" });
    });
    lead.append(document.createTextNode(" For pull commands, see "), link, document.createTextNode("."));
  }
  const links = el("div", "release-links");
  const description = el("div", "release-description");
  description.append(lead);
  links.append(description);
  if (core.length) {
    const repositories = el("nav", "release-repos");
    repositories.setAttribute("aria-label", "Quay repositories");
    repositories.append(el("strong", null, "View on Quay:"), document.createTextNode(" "));
    core.forEach((image, index) => {
      if (index > 0) repositories.append(el("span", "release-repo-separator", " · "));
      const link = extLink(imageRepoUrl(image), image.name);
      const arrow = el("span", null, " ↗");
      arrow.setAttribute("aria-hidden", "true");
      link.append(arrow);
      repositories.append(link);
    });
    description.append(repositories);
  }
  if (product.releaseRepo) {
    links.append(extLink(`https://github.com/${product.releaseRepo}/tags`, "ODH midstream release tags →", "btn btn-primary"));
  }
  header.append(heading, links);
  section.append(header);
  if (!live) {
    section.append(el("p", "section-lead", "Release data unavailable."));
    return section;
  }
  const releases = live?.releases || [];
  if (!releases.length) {
    section.append(el("p", "section-lead", "No version-tagged releases found."));
    return section;
  }
  const latest = [...releases].sort((a, b) => new Intl.Collator("en", { numeric: true }).compare(b.tag, a.tag))[0];
  if (!latest.allBuilt || !latest.components?.length) {
    const message = latest.components?.some(comp => comp.found === null)
      ? "Some image tags for the latest versioned release could not be checked."
      : "The latest versioned release has missing images.";
    section.append(el("p", "section-lead", message + " Check component availability below."));
  }
  section.append(renderReleaseList(releases, heading));
  return section;
}

function imageTagPicker(label, options) {
  const field = el("label", "image-tag-picker", label);
  const select = el("select");
  function setOptions(items) {
    select.replaceChildren(...items.map(([value, title]) => {
      const option = el("option", null, title);
      option.value = value;
      return option;
    }));
    select.value = items[0]?.[0] ?? "";
  }
  setOptions(options);
  field.append(select);
  return { field, select, setOptions };
}

function defaultImageTag(img) {
  return img.pullTag || "odh-stable";
}

function imageRepoUrl(img) {
  const repo = img.repository.replace(/^quay\.io\//, "");
  return `https://quay.io/repository/${repo}`;
}

function imageTagsUrl(img) {
  return `${imageRepoUrl(img)}?tab=tags`;
}

function imageIdentity(img) {
  return encodeURIComponent(JSON.stringify([img.repository, defaultImageTag(img)]));
}

function imageBuildHistoryId(img) {
  return `image-builds-${imageIdentity(img)}`;
}

function metadataSeparator() {
  const separator = el("span", "image-meta-separator", "·");
  separator.setAttribute("aria-hidden", "true");
  return separator;
}

function imageTagDetails(image, digestId) {
  const meta = el("div", "image-tag-meta");
  const updated = el("span", "image-meta image-timestamp");
  const separator = metadataSeparator();
  const toggle = el("button", "image-digest-toggle");
  toggle.type = "button";
  const digest = el("code", "image-digest image-selected-digest");
  digest.id = digestId;
  toggle.setAttribute("aria-controls", digest.id);
  toggle.addEventListener("click", () => showDigest(digest.hidden));
  meta.append(updated, separator, toggle, extLink(imageTagsUrl(image), "View on Quay ↗", "image-quay-link"));

  function showDigest(visible) {
    digest.hidden = !visible;
    toggle.textContent = visible ? "Hide digest" : "Show digest";
    toggle.setAttribute("aria-expanded", String(visible));
  }

  function update(label, value) {
    updated.textContent = label;
    digest.textContent = value || "";
    toggle.hidden = !value;
    separator.hidden = toggle.hidden || !label;
    showDigest(false);
  }

  return { meta, digest, update };
}

function renderImageCard(img, liveImg, sharedTag) {
  const card = el("article", "image-card");
  const header = el("header", "image-header");
  const title = el("div", "image-title");
  title.append(el("h4", null, img.name));
  if (img.role) title.append(el("p", "role", img.role));
  header.append(title);
  card.append(header);
  if (liveImg?.unavailable) card.append(el("p", "image-meta", "Image repository unavailable in this snapshot."));

  const defaultTag = defaultImageTag(img);
  const tagsUrl = imageTagsUrl(img);
  if (liveImg?.pullLookupFailed) {
    card.append(el("p", "image-meta", `Registry lookup for default tag ${defaultTag} failed during sync.`));
  } else if (liveImg && !liveImg.unavailable && !liveImg.pull) {
    card.append(el("p", "image-meta", `Default tag ${defaultTag} was not observed in this snapshot.`));
  }

  const tags = new Map([[defaultTag, {}]]);
  const builds = liveImg?.builds || [];
  const versionTags = builds.filter(tag => /^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(tag.name));
  for (const tag of [...(liveImg?.channels || []), ...versionTags]) tags.set(tag.name, tag);
  if (liveImg?.pull) tags.set(liveImg.pull.name || liveImg.pullTag || defaultTag, liveImg.pull);

  let picker;
  if (!sharedTag && tags.size > 1) {
    picker = imageTagPicker(null, [...tags.keys()].map(tag => [tag, tag]));
    picker.select.setAttribute("aria-label", `Tag for ${img.name}`);
    header.append(picker.field);
  }

  const { pull, setCommand } = cmdBlock("", `Copy pull command for ${img.name}`);
  const details = imageTagDetails(img, `image-sha-${imageIdentity(img)}`);
  card.append(pull, details.meta, details.digest);

  function update() {
    const component = sharedTag?.();
    const tag = component?.tag || picker?.select.value || defaultTag;
    const metadata = component || tags.get(tag);
    setCommand(`podman pull ${img.repository}:${tag}`);
    details.update(metadata?.lastModified ? `Tag updated ${formatDate(metadata.lastModified)}` : "", metadata?.digest);
  }

  if (picker) {
    picker.select.value = defaultTag;
    picker.select.addEventListener("change", update);
  }
  update();

  const history = el("details", "image-builds");
  history.id = imageBuildHistoryId(img);
  const historyLabel = builds.length ? `Recent builds (${builds.length} cached)` : "Recent builds";
  history.append(el("summary", null, historyLabel));
  if (!builds.length) history.append(el("p", "image-meta", "No recent builds in this snapshot."));
  for (const build of builds) {
    const row = el("div", "image-build-row");
    row.append(el("code", "image-build-tag", build.name));
    if (build.lastModified) row.append(el("p", "image-meta image-timestamp", `Tag updated ${formatDate(build.lastModified)}`));
    const registry = el("div", "image-registry");
    registry.append(el("code", "image-digest", build.digest || "Digest unavailable"));
    const copyDigest = copyPullButton(`podman pull ${img.repository}@${build.digest}`);
    copyDigest.disabled = !build.digest;
    registry.append(copyDigest);
    row.append(registry);
    history.append(row);
  }
  history.append(extLink(tagsUrl, "Browse all tags on Quay ↗", "image-tags-link"));
  card.append(history);
  return { card, update };
}

function coreImageReleases(core, live) {
  const releases = new Map();
  for (const release of live?.releases || []) {
    if (!release.allBuilt) continue;
    const components = new Map(release.components.filter(c => c.found).map(c => [c.repository, c]));
    if (core.every(image => components.has(image.repository))) releases.set(release.tag, components);
  }
  return releases;
}

function renderQuickNav(destinations) {
  const nav = el("nav", "quick-nav");
  nav.setAttribute("aria-labelledby", "quick-nav-title");
  const navTitle = el("p", "quick-nav-title", "Quick navigation");
  navTitle.id = "quick-nav-title";
  const links = el("ul");
  nav.append(navTitle, links);
  let currentJump = null;
  let jumpScrollY = null;

  function markCurrent(jump) {
    if (jump === currentJump) return;
    currentJump?.removeAttribute("aria-current");
    jump.setAttribute("aria-current", "location");
    currentJump = jump;
  }

  const jumps = destinations.map(({ group, heading }) => {
    heading.tabIndex = -1;
    heading.dataset.quickNavDestination = heading.textContent;
    const item = el("li");
    const jump = el("button", "quick-nav-jump", heading.textContent);
    jump.type = "button";
    heading.addEventListener("focus", () => {
      markCurrent(jump);
      jumpScrollY = window.scrollY;
    });
    jump.addEventListener("click", () => {
      markCurrent(jump);
      heading.focus({ preventScroll: true });
      group.scrollIntoView({ block: "start", behavior: "instant" });
      jumpScrollY = window.scrollY;
    });
    item.append(jump);
    links.append(item);
    return { group, jump };
  });

  markCurrent(jumps[0].jump);
  updateQuickNav = (resized = false) => {
    // Keep the clicked section active if the jump hits the page's scroll limit.
    if (!resized && jumpScrollY === window.scrollY) return;
    jumpScrollY = null;
    const page = document.scrollingElement;
    const last = jumps[jumps.length - 1];
    let readingLine = Math.max(64, window.innerHeight * .15);
    if (page?.scrollTop > 0) {
      const scrollRange = page.scrollHeight - page.clientHeight;
      const remaining = scrollRange - page.scrollTop;
      const lastTop = last.group.getBoundingClientRect().top;
      if (remaining <= 1 && lastTop < window.innerHeight) {
        markCurrent(last.jump);
        return;
      }
      // Move the reading line toward the last heading as the page runs out of scroll room.
      if (scrollRange > 0) {
        const endLine = Math.min(window.innerHeight, lastTop - remaining);
        readingLine += Math.max(0, endLine - readingLine) * Math.min(1, page.scrollTop / scrollRange);
      }
    }
    let current = jumps[0].jump;
    for (const { group, jump } of jumps) {
      if (group.getBoundingClientRect().top > readingLine) break;
      current = jump;
    }
    markCurrent(current);
  };
  return nav;
}

function renderImages(product, live) {
  const section = el("div", "section section-with-quick-nav");
  const intro = el("header", "quick-nav-intro");
  intro.append(el("h2", null, "Container images"));
  intro.append(el("p", "section-lead", "Published to the Open Data Hub and AIPCC Quay organisations. Pull with Podman or Docker."));
  const imageGroups = el("div", "image-groups");
  const destinations = [];

  function addGroup(title, description) {
    const group = el("section", "image-group");
    const header = el("header", "image-group-header");
    const heading = el("h3", null, title);
    const label = el("div");
    label.append(heading);
    if (description) label.append(el("p", null, description));
    header.append(label);
    group.append(header);
    imageGroups.append(group);
    destinations.push({ group, heading });
    return { group, header, heading };
  }

  const observedImage = image => (live?.images || []).find(observed =>
    observed.repository === image.repository && defaultImageTag(observed) === defaultImageTag(image));
  const images = product.images || [];
  const core = images.filter(image => image.release);
  const groups = new Map();
  for (const image of images.filter(image => !image.release)) {
    const title = image.group || "Additional images";
    if (!groups.has(title)) groups.set(title, []);
    groups.get(title).push(image);
  }

  if (core.length) {
    const { group, header, heading } = addGroup("Core images", "Each release tag is available for all core images.");
    heading.id = "core-images";
    const releases = coreImageReleases(core, live);
    const defaults = new Set(core.map(defaultImageTag));
    const defaultLabel = defaults.size !== 1 ? "Default tags"
      : defaults.has("odh-stable") ? "odh-stable (rolling)" : defaultImageTag(core[0]);
    const picker = imageTagPicker("Core tag", [["", defaultLabel], ...[...releases.keys()].map(tag => [tag, tag])]);
    header.append(picker.field);

    const cards = core.map(image => renderImageCard(image, observedImage(image),
      () => releases.get(picker.select.value)?.get(image.repository)));
    picker.select.addEventListener("change", () => cards.forEach(({ update }) => update()));
    group.append(...cards.map(({ card }) => card));
  }

  const groupDescriptions = new Map([
    ["Dashboard and testing", "Manage workspaces in the web UI or run end-to-end tests."],
    ["Alternative runtimes", "Choose a sandbox image with your preferred agent harness built in."],
  ]);
  for (const [title, members] of groups) {
    const { group } = addGroup(title, groupDescriptions.get(title));
    group.append(...members.map(image => renderImageCard(image, observedImage(image)).card));
  }
  if (!images.length) {
    imageGroups.append(el("p", "section-lead", "No container images listed."));
  }
  section.append(intro);
  if (destinations.length) section.append(renderQuickNav(destinations));
  section.append(imageGroups);
  return section;
}

function renderWorkflowPage(container, workflows, page) {
  if (!workflows.length) {
    container.replaceChildren(el("p", "docs-group-note", "No CI workflow data available."));
    return;
  }
  const { items, totalPages } = paginate(workflows, page);
  const list = el("ul", "checks-list");
  for (const wf of items) {
    const row = el("li", "check-row");
    const [label, cls] = statusPill(wf);
    const badge = el("span", "pill " + cls);
    if (cls === "pill-ok" || cls === "pill-bad") {
      const icon = el("span", null, cls === "pill-ok" ? "✓" : "✕");
      icon.setAttribute("aria-hidden", "true");
      badge.append(icon, document.createTextNode(` ${label}`));
    } else {
      badge.textContent = label;
    }
    const info = el("div", "check-info");
    const heading = el("div", "check-heading");
    heading.append(el("h4", "check-name", wf.name));
    if (wf.url) {
      const label = wf.status === "missing" ? "View Actions" : "View run";
      const link = extLink(wf.url, "↗", "check-link");
      link.setAttribute("aria-label", `${label} for ${wf.name} in ${wf.repo}`);
      heading.append(link);
    }
    info.append(heading);
    const meta = el("div", "check-meta");
    const fields = [];
    if (wf.branch) fields.push(el("code", null, wf.branch));
    if (wf.sha) {
      const commit = extLink(`https://github.com/${wf.repo}/commit/${encodeURIComponent(wf.sha)}`, `${wf.sha.slice(0, 7)} ↗`, "check-link commit-link");
      commit.setAttribute("aria-label", `Commit ${wf.sha}`);
      fields.push(commit);
    }
    if (wf.updatedAt) fields.push(el("span", "image-timestamp", `${formatDate(wf.updatedAt, "UTC")} UTC`));
    fields.forEach((field, index) => {
      const item = el("span", "check-meta-item");
      if (index > 0) item.append(metadataSeparator());
      item.append(field);
      meta.append(item);
    });
    if (fields.length) info.append(meta);
    row.append(info, badge);
    list.append(row);
  }
  container.replaceChildren(list);
  const pager = renderPager(page, totalPages, p => renderWorkflowPage(container, workflows, p));
  if (pager) container.append(pager);
}

function renderCIStatus(product, workflows) {
  const group = el("section", "ci-status");
  const header = el("header", "docs-group-header");
  const heading = el("div", "docs-group-heading");
  heading.append(
    el("h3", "docs-group-title", "CI status"),
    el("p", "docs-group-note", "Public GitHub Actions workflows from ODH midstream and RHDS downstream. Workflow results are independent of the displayed E2E image digests."),
  );
  header.append(heading);
  group.append(header);

  const failed = wf => statusPill(wf)[1] === "pill-bad";
  workflows.sort((a, b) => Number(failed(b)) - Number(failed(a)));
  const repos = [...new Set([...(product.workflows || []), ...workflows].map(wf => wf.repo))].sort();
  const results = el("div");
  if (repos.length > 1) {
    results.id = "ci-workflows";
    const bar = el("div", "sub-tab-bar");
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "CI repository");
    const buttons = repos.map(repo => {
      const button = el("button", "sub-tab-btn", repositoryLabel(repo));
      button.type = "button";
      button.setAttribute("aria-controls", results.id);
      button.addEventListener("click", () => selectRepository(repo));
      return button;
    });
    function selectRepository(repo) {
      selectedCIRepositories.set(product.key, repo);
      buttons.forEach((button, index) => {
        const selected = repos[index] === repo;
        button.classList.toggle("active", selected);
        button.setAttribute("aria-pressed", String(selected));
      });
      renderWorkflowPage(results, workflows.filter(wf => wf.repo === repo), 1);
    }
    bar.append(...buttons);
    group.append(bar);
    const selected = selectedCIRepositories.get(product.key);
    selectRepository(repos.includes(selected) ? selected : repos[0]);
  } else {
    renderWorkflowPage(results, workflows, 1);
  }
  group.append(results);
  return group;
}

function renderStatus(product, live) {
  const section = el("div", "section");
  const header = el("header", "image-group-header status-header");
  header.append(el("h2", null, "Status"));
  const synced = liveData?.generatedAt;
  header.append(el("span", "image-timestamp", synced
    ? `Snapshot synced ${formatDate(synced, "UTC")} UTC`
    : "Snapshot time unavailable"));
  section.append(header);

  const workflows = [...(live?.workflows || [])];
  if (workflows.length) {
    section.append(el("p", "section-lead", "Latest E2E image and GitHub Actions status, based on most recent sync."));
  }

  const image = (product.images || []).find(i => i.name === "E2E Tests");
  if (image) {
    const observed = (live?.images || []).find(i => i.repository === image.repository && defaultImageTag(i) === defaultImageTag(image));
    section.append(renderE2eImage(image, observed, product, live));
  }

  section.append(renderCIStatus(product, workflows));
  return section;
}

function renderInstallGrid(downloads, page, groupId) {
  const container = el("div", null);
  container.id = groupId;
  const { items, totalPages } = paginate(downloads, page);
  const grid = el("div", "cards install-options");
  for (const dl of items) {
    const card = el("div", "card");
    const header = el("header", "image-header");
    const info = el("div", "install-info image-title");
    const heading = el("div", "install-heading");
    heading.append(el("h4", null, dl.title));
    if (dl.callout) {
      heading.append(el("span", "install-callout", dl.callout));
    }
    info.append(heading);
    if (dl.detail) info.append(el("p", null, dl.detail));
    if (dl.requirements) {
      const requirements = el("p", "install-requirements");
      requirements.append(el("strong", null, "Requirements: "), document.createTextNode(dl.requirements));
      info.append(requirements);
    }
    header.append(info);
    card.append(header);
    const actions = el("div", "install-actions");
    if (dl.value) {
      const { pull } = cmdBlock(dl.value, `Copy command for ${dl.title}`);
      actions.append(pull);
    }
    if (dl.url) {
      const footer = el("footer", "install-guide");
      footer.append(extLink(dl.url, "Open guide →", "btn btn-secondary"));
      actions.append(footer);
    }
    if (dl.value || dl.url) card.append(actions);
    grid.append(card);
  }
  container.append(grid);
  const pager = renderPager(page, totalPages, p => {
    document.getElementById(groupId).replaceWith(renderInstallGrid(downloads, p, groupId));
  });
  if (pager) container.append(pager);
  return container;
}

function renderInstall(p, live) {
  const section = el("div", "section install-section");
  section.append(el("h2", null, "Install"));
  function tabLink(tabId, label) {
    const link = el("a", "section-lead-link", label);
    const targetId = `tab-${tabId}`;
    link.href = `#${targetId}`;
    link.addEventListener("click", event => {
      event.preventDefault();
      switchTab(tabId, p, live);
      document.getElementById(targetId)?.focus();
    });
    return link;
  }
  const lead = el("p", "section-lead");
  lead.append(
    document.createTextNode("Start with the project's installation guide. For more info, see the "),
    tabLink("docs", "documentation"),
    document.createTextNode(" tab. For a full list of available images, see "),
    tabLink("images", "Container Images"),
    document.createTextNode("."),
  );
  section.append(lead);
  const downloads = p.downloads || [];
  const groups = [
    ["Getting started", "install-getting-started", downloads.filter(dl => dl.url)],
    ["Quick reference", "install-quick", downloads.filter(dl => !dl.url)],
  ];
  for (const [title, id, items] of groups) {
    if (!items.length) continue;
    const group = el("section", "install-group");
    const header = el("header", "image-group-header install-group-header");
    header.append(el("h3", null, title));
    group.append(header, renderInstallGrid(items, 1, id));
    section.append(group);
  }
  return section;
}

function renderDocs(p, live) {
  const section = el("div", "section section-with-quick-nav");
  const intro = el("header", "quick-nav-intro");
  intro.append(el("h2", null, "Documentation"));
  intro.append(el("p", "section-lead", "Everything you need to deploy, configure, and operate."));
  const docsGroups = el("div");
  const destinations = [];
  const groupDescriptions = new Map([
    ["Agent Ops guides", "Step-by-step guides and demos to get you started."],
    ["NVIDIA OpenShell documentation", "Choose the docs that match your deployment. Versions reflect the last sync, Dev follows development builds."],
    ["Midstream/downstream reference", "OpenShell references for Open Data Hub (ODH) midstream and Red Hat Data Services (RHDS) downstream."],
  ]);
  const groups = new Map();
  for (const doc of p.docs || []) {
    const group = doc.group || "Documentation";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(doc);
  }
  for (const [name, docs] of groups) {
    const group = el("section", "docs-group");
    const header = el("header", "docs-group-header");
    const heading = el("div", "docs-group-heading");
    const title = el("h3", "docs-group-title", name);
    heading.append(title);
    const description = groupDescriptions.get(name);
    if (description) heading.append(el("p", "docs-group-note", description));
    header.append(heading);
    const nvidia = name === "NVIDIA OpenShell documentation";
    const metadata = live?.docsVersions;
    const grid = el("div", "cards docs-cards");
    function updateCards(version) {
      const cards = docs.map(doc => {
        const url = !nvidia || !metadata ? doc.url : metadata.pages[doc.url]?.[version];
        const card = url ? extLink(url, null, "card doc-card") : el("div", "card doc-card doc-unavailable");
        card.append(el("h4", null, doc.title));
        if (doc.detail) card.append(el("p", null, doc.detail));
        const missingMetadata = nvidia && metadata && !Object.hasOwn(metadata.pages, doc.url);
        card.append(el("span", "doc-open", url ? "Open ↗" : missingMetadata ? "Version information unavailable" : "Not available in this version"));
        return card;
      });
      grid.replaceChildren(...cards);
    }
    if (nvidia) {
      const versions = metadata?.versions || [{ id: "latest", label: "Latest" }];
      const picker = imageTagPicker("Docs version", versions.map(v => [v.id, v.id === "latest" ? "Latest" : v.label]));
      picker.field.classList.add("docs-version-picker");
      picker.select.value = "latest";
      picker.select.addEventListener("change", () => updateCards(picker.select.value));
      header.append(picker.field);
    }
    group.append(header);
    if (nvidia && !metadata) group.append(el("p", "docs-group-note docs-version-notice", "Version information is unavailable; use the selector on NVIDIA’s site."));
    updateCards("latest");
    group.append(grid);
    docsGroups.append(group);
    destinations.push({ group, heading: title });
  }
  section.append(intro);
  if (destinations.length) section.append(renderQuickNav(destinations));
  section.append(docsGroups);
  return section;
}

/* ── Product page assembly ──────────────────────────────────────────── */

function renderProduct(p) {
  const live = liveProduct(p.key);
  const fragment = document.createDocumentFragment();
  fragment.append(renderHero(p));
  if (liveDataError) {
    const notice = el("p", "requirements", "Live image, CI, and release status is unavailable. Documentation and install links remain available.");
    notice.setAttribute("role", "alert");
    fragment.append(notice);
  }
  fragment.append(renderTabs(p, live));
  const pane = el("div", null);
  pane.id = "tab-pane";
  activeTab = activeTab || "install";
  pane.append(renderTabContent(activeTab, p, live));
  fragment.append(pane);
  contentInner.replaceChildren(fragment);
}

/* ── Init ───────────────────────────────────────────────────────────── */

(async () => {
  try {
    await loadData();
    buildNav();
    const hash = location.hash.replace("#", "");
    const first = (catalog?.products || [])[0];
    const initial = hash && (catalog?.products || []).find(p => p.key === hash) ? hash : first?.key;
    if (initial) selectProduct(initial);
    await loadStatus();
  } catch (err) {
    console.error("Page initialization failed", {
      stage: "initialize_page", code: "PAGE_INIT_FAILED", cause: err,
    });
    const splash = el("div", "splash");
    splash.append(el("h1", null, "Could not load"));
    splash.append(el("p", null, "The page could not be loaded. Please try again later."));
    contentInner.replaceChildren(splash);
  }
})();
