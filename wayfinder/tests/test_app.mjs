import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const catalog = JSON.parse(readFileSync(new URL("../products.json", import.meta.url), "utf8"));
const guide = "https://github.com/opendatahub-io/agent-ops/blob/main/guides/getting-started-openshell-openshift.md";

// Minimal DOM adapter so the shipped renderer and its click handlers run without dependencies.
class Element {
  constructor(tag, ownerDocument) {
    this.tagName = tag;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.className = "";
    this._text = "";
    this.classList = {
      contains: cls => this.className.split(/\s+/).includes(cls),
      add: cls => { this.className += ` ${cls}`; },
      remove: cls => { this.className = this.className.split(/\s+/).filter(c => c !== cls).join(" "); },
      toggle: (cls, on = !this.className.split(/\s+/).includes(cls)) => {
        this.classList.remove(cls);
        if (on) this.classList.add(cls);
      },
    };
  }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(""); }
  get firstElementChild() { return this.children.find(child => child.tagName !== "text"); }
  get parentElement() { return this.parent; }
  append(...nodes) {
    for (const node of nodes) { node.parent = this; this.children.push(node); }
  }
  replaceChildren(...nodes) { this._text = ""; this.children = []; this.append(...nodes); }
  replaceWith(node) {
    const index = this.parent.children.indexOf(this);
    node.parent = this.parent;
    this.parent.children[index] = node;
  }
  setAttribute(key, value) { this.attributes[key] = value; }
  removeAttribute(key) { delete this.attributes[key]; }
  addEventListener(event, handler) { this.listeners[event] = handler; }
  focus() {
    this.focused = true;
    this.ownerDocument.activeElement = this;
    this.listeners.focus?.();
  }
  scrollIntoView() { this.scrolled = true; }
  getBoundingClientRect() { return { top: this.top ?? Infinity }; }
  querySelectorAll(selector) {
    if (selector === "[data-quick-nav-destination]") {
      return descendants(this).filter(node => "quickNavDestination" in node.dataset);
    }
    return descendants(this).filter(node => node.className.split(/\s+/).includes(selector.slice(1)));
  }
}

function descendants(node) { return node.children.flatMap(child => [child, ...descendants(child)]); }

async function boot({ status = { products: [] }, catalogData = catalog, statusFailure, catalogFailure, statusGate } = {}) {
  const roots = Object.fromEntries(
    ["product-nav", "sync-time", "content-inner", "sidebar", "menu-toggle", "sidebar-brand-icon"].map(id => {
      const node = new Element("div");
      node.id = id;
      return [id, node];
    }),
  );
  const errors = [];
  const document = {
    createElement: tag => new Element(tag, document),
    createElementNS: (_namespace, tag) => new Element(tag, document),
    createDocumentFragment: () => new Element("fragment"),
    createTextNode: text => { const node = new Element("text"); node.textContent = text; return node; },
    getElementById: id => roots[id] || Object.values(roots).flatMap(descendants).find(n => n.id === id),
    querySelectorAll: selector => Object.values(roots).flatMap(root => root.querySelectorAll(selector)),
  };
  const context = vm.createContext({
    document, Intl, Date, URL, setTimeout, AbortSignal,
    location: { hash: "#openshell" },
    history: { replaceState() {} },
    window: {
      innerHeight: 800,
      scrollY: 0,
      listeners: {},
      addEventListener(event, handler) { this.listeners[event] = handler; },
      scrollTo() {},
    },
    console: { error: (...args) => errors.push(args) },
    fetch: async path => {
      if (path !== "products.json" && statusGate) await statusGate;
      const failure = path === "products.json" ? catalogFailure : statusFailure;
      if (failure === "network") throw new TypeError("Network unavailable");
      return {
        ok: failure !== "http",
        status: failure === "http" ? 503 : 200,
        json: async () => {
          if (failure === "json") throw new SyntaxError("Invalid JSON");
          return path === "products.json" ? catalogData : status;
        },
      };
    },
  });
  vm.runInContext(source, context);
  await new Promise(setImmediate);
  return { roots, document, context, errors };
}

test("Get started and the first install card open the Agent Ops guide", async () => {
  const { roots } = await boot();
  const nodes = descendants(roots["content-inner"]);
  assert.equal(nodes.find(n => n.textContent === "Get started →").href, guide);
  const card = nodes.find(n => n.className === "card");
  const callouts = nodes.filter(n => n.className === "install-callout");
  assert.deepEqual(callouts.map(n => n.textContent), ["Start Here"]);
  assert.deepEqual(callouts[0].parent.children.map(n => n.textContent), ["OpenShift walkthrough", "Start Here"]);
  const requirements = nodes.filter(n => n.textContent && n.tagName === "strong" && n.textContent.trim() === "Requirements:");
  assert.equal(requirements.length, 1);
  assert.ok(descendants(card).includes(requirements[0]));
  assert.match(requirements[0].parent.textContent, /validated on 4\.19\.55/);
  assert.equal(descendants(card).find(n => n.tagName === "a").href, guide);
  assert.equal(descendants(card).filter(n => n.tagName === "code").length, 0);
  assert.equal(roots["content-inner"].textContent.includes("undefined"), false);
});

test("OCE navigation renders its guides and images without OpenShell status or releases", async () => {
  const { roots, document } = await boot();
  descendants(roots["product-nav"]).find(n => n.dataset.key === "oce").listeners.click({ preventDefault() {} });
  const nodes = descendants(roots["content-inner"]);
  assert.deepEqual(nodes.filter(n => n.dataset.tab).map(n => n.dataset.tab), ["install", "images", "docs"]);
  assert.match(document.getElementById("tab-pane").textContent, /OCE OpenShift installation guide/);
  assert.match(nodes.find(n => n.textContent === "Get started →").href, /openclaw-enterprise\/tree\/main\/deploy\/rhoai$/);
  document.getElementById("tab-images").listeners.click();
  assert.match(document.getElementById("tab-pane").textContent, /oce-controller:latest/);
  assert.match(document.getElementById("tab-pane").textContent, /oce-runtime:latest/);
  document.getElementById("tab-docs").listeners.click();
  assert.match(document.getElementById("tab-pane").textContent, /OCE Helm chart/);
  assert.doesNotMatch(document.getElementById("tab-pane").textContent, /undefined/);
});

test("OpenShell Console install and docs link to the existing dashboard chart", async () => {
  const { roots, document } = await boot();
  const chart = "https://github.com/opendatahub-io/openshell-dashboard/tree/main/deploy/helm/console";
  assert.ok(descendants(roots["content-inner"]).some(n => n.tagName === "a" && n.href === chart));
  document.getElementById("tab-docs").listeners.click();
  assert.ok(descendants(document.getElementById("tab-pane")).some(n => n.tagName === "a" && n.href === chart));
});

for (const failure of [false, true]) {
  test(`catalog and tabs work before status ${failure ? "fails" : "loads"}`, async () => {
    let resolve, reject;
    const statusGate = new Promise((yes, no) => { resolve = yes; reject = no; });
    const { roots, document, errors } = await boot({ statusGate, status: { generatedAt: "2026-11-24T10:00:00Z", products: [] } });
    assert.equal(descendants(roots["content-inner"]).find(n => n.textContent === "Get started →").href, guide);
    assert.equal(roots["sync-time"].textContent, "Loading status…");
    descendants(roots["content-inner"]).find(n => n.dataset.tab === "docs").listeners.click();
    const accessSection = "User authentication and access";
    const accessShortcut = pane => pane.querySelectorAll(".quick-nav-jump").find(n => n.textContent === accessSection);
    accessShortcut(document.getElementById("tab-pane")).listeners.click();
    const focusedBeforeRefresh = document.activeElement;
    assert.equal(focusedBeforeRefresh.textContent, accessSection);
    if (failure) reject(new Error("Status request timed out"));
    else resolve();
    await new Promise(setImmediate);
    const pane = document.getElementById("tab-pane");
    assert.match(pane.textContent, /Documentation/);
    assert.equal(document.activeElement, pane.querySelectorAll(".docs-group-title").find(n => n.textContent === accessSection));
    assert.notEqual(document.activeElement, focusedBeforeRefresh);
    assert.equal(accessShortcut(pane).attributes["aria-current"], "location");
    assert.equal(descendants(roots["product-nav"]).filter(n => n.dataset.key).length, catalog.products.length);
    if (failure) {
      assert.equal(roots["sync-time"].textContent, "Status unavailable");
      assert.equal(errors[0][1].code, "STATUS_LOAD_FAILED");
    } else assert.match(roots["sync-time"].textContent, /^Synced /);
  });
}

test("open build history and focus survive a status refresh", async () => {
  let resolve;
  const statusGate = new Promise(yes => { resolve = yes; });
  const { document } = await boot({ statusGate });
  document.getElementById("tab-status").listeners.click();
  const pane = document.getElementById("tab-pane");
  descendants(pane).find(n => n.tagName === "a" && n.textContent === "View build history").listeners.click({ preventDefault() {} });
  const id = `image-builds-${encodeURIComponent(JSON.stringify(["quay.io/opendatahub/odh-openshell-e2e", "odh-stable"]))}`;
  assert.ok(document.getElementById(id).open);
  resolve();
  await new Promise(setImmediate);
  const history = document.getElementById(id);
  assert.ok(history.open);
  assert.equal(document.activeElement, history.firstElementChild);
});

test("CI repository selection survives status refresh and stays product-specific", async () => {
  let resolve;
  const statusGate = new Promise(yes => { resolve = yes; });
  const repo = "red-hat-data-services/openshell";
  const status = { products: [{ key: "openshell", workflows: [{ name: "Downstream CI", repo }] }] };
  const { document, context } = await boot({ statusGate, status });
  document.getElementById("tab-status").listeners.click();
  let tabs = document.getElementById("tab-pane").querySelectorAll(".sub-tab-btn");
  tabs[1].listeners.click();
  resolve();
  await new Promise(setImmediate);
  const pane = document.getElementById("tab-pane");
  tabs = pane.querySelectorAll(".sub-tab-btn");
  assert.deepEqual(tabs.map(tab => tab.attributes["aria-pressed"]), ["false", "true"]);
  assert.match(pane.querySelectorAll(".check-row")[0].textContent, /Downstream CI/);
  context.other = { key: "other", workflows: [{ repo: "a/repo" }, { repo: "b/repo" }] };
  const other = vm.runInContext("renderCIStatus(other, [])", context);
  assert.deepEqual(other.querySelectorAll(".sub-tab-btn").map(tab => tab.attributes["aria-pressed"]), ["true", "false"]);
});

test("images match observations by repository and configured tag", async () => {
  const { context } = await boot();
  context.product = { images: [{ name: "One", repository: "quay.io/example/image", pullTag: "1.0.0" }, { name: "Two", repository: "quay.io/example/image", pullTag: "2.0.0" }] };
  context.live = { images: [{ repository: "quay.io/example/image", pullTag: "1.0.0", pullLookupFailed: true }, { repository: "quay.io/example/image", pullTag: "2.0.0", pull: { name: "2.0.0" } }] };
  const section = vm.runInContext("renderImages(product, live)", context);
  const cards = section.querySelectorAll(".image-card");
  assert.match(cards[0].textContent, /lookup for default tag 1\.0\.0 failed/);
  assert.doesNotMatch(cards[1].textContent, /lookup.*failed/);
});

test("different pins retain separate histories and digest controls across refresh", async () => {
  let resolve;
  const statusGate = new Promise(yes => { resolve = yes; });
  const images = ["1.0.0", "2.0.0"].map(pullTag => ({ name: pullTag, repository: "quay.io/example/image", pullTag }));
  const { document } = await boot({ statusGate, catalogData: { products: [{ key: "openshell", name: "OpenShell", images }] } });
  document.getElementById("tab-images").listeners.click();
  let pane = document.getElementById("tab-pane");
  let histories = pane.querySelectorAll(".image-builds");
  const digests = pane.querySelectorAll(".image-selected-digest");
  assert.notEqual(histories[0].id, histories[1].id);
  assert.notEqual(digests[0].id, digests[1].id);
  histories[1].open = true;
  histories[1].firstElementChild.focus();
  resolve();
  await new Promise(setImmediate);
  pane = document.getElementById("tab-pane");
  histories = pane.querySelectorAll(".image-builds");
  assert.ok(!histories[0].open);
  assert.ok(histories[1].open);
  assert.equal(document.activeElement, histories[1].firstElementChild);
});

test("modified product clicks retain native navigation", async () => {
  const { roots } = await boot();
  const link = descendants(roots["product-nav"]).find(n => n.dataset.key);
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    link.listeners.click({ ...modifier, preventDefault() { assert.fail("modified click was intercepted"); } });
  }
});

test("release quick copy is available only when the newest release has images", async () => {
  const { context } = await boot();
  context.fixture = { releases: [{ tag: "v0.1.8-rhaiv.2", upstreamVersion: "0.1.8", allBuilt: true, components: [
    { repository: "quay.io/opendatahub/gateway", tag: "v0.1.8-rhaiv.2", found: true },
  ] }] };
  let section = vm.runInContext("renderReleases({}, fixture)", context);
  assert.doesNotMatch(section.textContent, /podman pull/);
  assert.equal(section.querySelectorAll(".image-copy").length, 0);
  assert.equal(section.querySelectorAll(".release-quick-copy").length, 1);
  context.fixture.releases.unshift({ tag: "v0.1.9-rhaiv.0", upstreamVersion: "0.1.9", allBuilt: false, components: [] });
  section = vm.runInContext("renderReleases({}, fixture)", context);
  assert.match(section.textContent, /latest versioned release has missing images/);
  assert.doesNotMatch(section.textContent, /podman pull/);
  assert.equal(section.querySelectorAll(".release-quick-copy").length, 0);
});

test("Install description links open and focus their dashboard tabs", async () => {
  const { document } = await boot();
  const pane = document.getElementById("tab-pane");
  for (const [id, label, heading] of [
    ["docs", "documentation", "Documentation"],
    ["images", "Container Images", "Container images"],
  ]) {
    const lead = pane.querySelectorAll(".section-lead")[0];
    const link = lead.children.find(child => child.textContent === label);
    const tab = document.getElementById(`tab-${id}`);
    assert.equal(link.href, `#${tab.id}`);
    let prevented = false;
    link.listeners.click({ preventDefault() { prevented = true; } });
    assert.ok(prevented);
    assert.ok(tab.focused);
    assert.match(tab.className, /\bactive\b/);
    assert.equal(descendants(pane).find(node => node.tagName === "h2").textContent, heading);
    document.getElementById("tab-install").listeners.click();
  }
});

test("Quick install shows the stable pull commands and Python SDK command", async () => {
  const { document } = await boot();
  const grid = document.getElementById("install-quick");
  const pickers = descendants(grid).filter(node => node.tagName === "select");
  assert.equal(pickers.length, 0);
  const commands = descendants(grid).filter(node => node.tagName === "code");
  assert.equal(commands.length, 3);
  for (const command of commands) {
    assert.equal(command.parent.className, "image-pull");
    const actions = command.parent.parent;
    assert.equal(actions.className, "install-actions");
    assert.equal(actions.parent.children[0].tagName, "header");
    assert.equal(command.parent.children[1].className, "image-copy");
  }
  assert.match(commands[0].textContent, /:odh-stable$/);
  assert.ok(commands[1].textContent.endsWith("${img}:odh-stable; done"));
  assert.equal(commands[2].textContent, "uv add openshell");
});

test("Dashboard and testing appears before the alternative sandboxes without a fresh snapshot", async () => {
  const { context } = await boot();
  context.product = catalog.products[0];
  const section = vm.runInContext("renderImages(product, null)", context);
  const groups = section.querySelectorAll(".image-group");
  assert.deepEqual(groups.map(group => descendants(group).find(node => node.tagName === "h3").textContent), [
    "Core images", "Dashboard and testing", "Alternative runtimes",
  ]);
  const cards = groups[2].querySelectorAll(".image-card");
  assert.deepEqual(cards.map(card => descendants(card).find(node => node.tagName === "h4").textContent), [
    "Sandbox (OpenClaw)", "Sandbox (OpenCode)",
    "Sandbox (Pi)", "Sandbox (Codex)", "Sandbox (Goose)",
  ]);
  const codex = cards[3];
  assert.equal(codex.querySelectorAll(".image-command")[0].textContent,
    "podman pull quay.io/aipcc/base-images/agentic/codex:0.167.0");
});

for (const [tab, groupClass, cardClass, groupCount] of [
  ["images", ".image-group", ".image-card", 3],
  ["docs", ".docs-group", ".doc-card", 4],
]) {
  test(`${tab} shortcuts scroll to and focus the corresponding visible groups`, async () => {
    const { document } = await boot();
    document.getElementById(`tab-${tab}`).listeners.click();
    const pane = document.getElementById("tab-pane");
    const groups = pane.querySelectorAll(groupClass);
    const shortcuts = pane.querySelectorAll(".quick-nav-jump");
    assert.equal(shortcuts.length, groups.length);
    assert.equal(groups.length, groupCount);

    for (const [index, group] of groups.entries()) {
      assert.equal(group.tagName, "section");
      assert.ok(group.querySelectorAll(cardClass).length > 0);
      const heading = descendants(group).find(node => node.tagName === "h3");
      assert.equal(shortcuts[index].textContent, heading.textContent);
      group.scrollIntoView = () => { group.scrolled = true; };
      shortcuts[index].listeners.click();
      assert.equal(heading.focused, true);
      assert.equal(group.scrolled, true);
      assert.deepEqual(shortcuts.filter(node => node.attributes["aria-current"] === "location"), [shortcuts[index]]);
    }
  });
}

test("the image nav marker follows scrolling in either direction", async () => {
  const { document, context } = await boot();
  document.getElementById("tab-images").listeners.click();
  const pane = document.getElementById("tab-pane");
  const groups = pane.querySelectorAll(".image-group");
  const shortcuts = pane.querySelectorAll(".quick-nav-jump");
  const current = () => shortcuts.findIndex(node => node.attributes["aria-current"] === "location");
  assert.equal(current(), 0);

  for (const [tops, expected] of [
    [[-720, 100, 620], 1],
    [[-1290, -470, 50], 2],
    [[-710, 110, 630], 1],
    [[-620, 200, 720], 0],
  ]) {
    groups.forEach((group, index) => { group.top = tops[index]; });
    context.window.listeners.scroll();
    assert.equal(current(), expected);
  }

  document.getElementById("tab-install").listeners.click();
  groups[1].top = 100;
  context.window.listeners.scroll();
  assert.equal(current(), 0);
});

test("the documentation marker visits every section when headings stay low on a tall screen", async () => {
  const { document, context } = await boot();
  document.getElementById("tab-images").listeners.click();
  document.getElementById("tab-docs").listeners.click();
  const pane = document.getElementById("tab-pane");
  const groups = pane.querySelectorAll(".docs-group");
  const shortcuts = pane.querySelectorAll(".quick-nav-jump");
  const current = () => shortcuts.findIndex(node => node.attributes["aria-current"] === "location");
  context.window.innerHeight = 1400;
  const page = { scrollTop: 0, scrollHeight: 2050, clientHeight: 1400 };
  document.scrollingElement = page;
  const headingOffsets = [450, 980, 1310, 1700];

  for (const [offset, expected] of [[0, 0], [400, 1], [550, 2], [650, 3], [550, 2], [400, 1], [0, 0]]) {
    page.scrollTop = context.window.scrollY = offset;
    groups.forEach((group, index) => { group.top = headingOffsets[index] - offset; });
    context.window.listeners.scroll();
    assert.equal(current(), expected);
  }
});

test("clicking the NVIDIA shortcut keeps it active when the jump hits the page bottom", async () => {
  const { document, context } = await boot();
  document.getElementById("tab-docs").listeners.click();
  const pane = document.getElementById("tab-pane");
  const groups = pane.querySelectorAll(".docs-group");
  const shortcuts = pane.querySelectorAll(".quick-nav-jump");
  const current = () => shortcuts.findIndex(node => node.attributes["aria-current"] === "location");
  const page = { scrollTop: 0, scrollHeight: 1750, clientHeight: 800 };
  document.scrollingElement = page;

  const headingOffsets = [400, 800, 1065, 1450];
  function scrollTo(offset) {
    page.scrollTop = context.window.scrollY = offset;
    groups.forEach((group, index) => { group.top = headingOffsets[index] - offset; });
  }

  const nvidia = shortcuts.findIndex(node => node.textContent === "NVIDIA OpenShell documentation");
  groups[nvidia].scrollIntoView = () => scrollTo(950);
  shortcuts[nvidia].listeners.click();
  context.window.listeners.scroll();
  assert.equal(current(), nvidia);

  context.window.listeners.resize();
  assert.equal(current(), shortcuts.length - 1);

  scrollTo(350);
  context.window.listeners.scroll();
  assert.equal(current(), 0);
  scrollTo(950);
  context.window.listeners.scroll();
  assert.equal(current(), shortcuts.length - 1);
});

test("the SHA disclosure follows the selected tag and hides when a digest is unavailable", async () => {
  const { context } = await boot();
  context.image = { name: "Gateway", repository: "quay.io/example/gateway" };
  context.liveImage = {
    pull: { name: "odh-stable", digest: "sha256:stable", lastModified: "2026-11-27T05:09:00Z" },
    channels: [{ name: "next", digest: "sha256:next" }, { name: "pending" }],
  };
  const { card } = vm.runInContext("renderImageCard(image, liveImage)", context);
  const [toggle] = card.querySelectorAll(".image-digest-toggle");
  const [digest] = card.querySelectorAll(".image-selected-digest");
  const [separator] = card.querySelectorAll(".image-meta-separator");
  const [quayLink] = card.querySelectorAll(".image-quay-link");
  const picker = descendants(card).find(node => node.tagName === "select");

  assert.equal(toggle.parent, quayLink.parent);
  assert.equal(toggle.attributes["aria-controls"], digest.id);
  assert.equal(toggle.attributes["aria-expanded"], "false");
  assert.equal(toggle.textContent, "Show digest");
  assert.equal(digest.hidden, true);
  assert.equal(separator.hidden, false);

  toggle.listeners.click();
  assert.equal(toggle.attributes["aria-expanded"], "true");
  assert.equal(toggle.textContent, "Hide digest");
  assert.equal(digest.hidden, false);
  assert.equal(digest.textContent, "sha256:stable");
  toggle.listeners.click();
  assert.equal(digest.hidden, true);
  toggle.listeners.click();

  picker.value = "next";
  picker.listeners.change();
  assert.equal(digest.hidden, true);
  assert.equal(separator.hidden, true);
  toggle.listeners.click();
  assert.equal(digest.textContent, "sha256:next");

  picker.value = "pending";
  picker.listeners.change();
  assert.equal(toggle.hidden, true);
  assert.equal(digest.hidden, true);
});

test("image notices distinguish unavailable repositories, failed lookups, and unobserved default tags", async () => {
  const { context } = await boot();
  context.image = { name: "Gateway", repository: "quay.io/example/gateway", pullTag: "stable" };
  context.liveImage = { unavailable: true, pull: null };
  let card = vm.runInContext("renderImageCard(image, liveImage).card", context);
  assert.match(card.textContent, /Image repository unavailable/);
  assert.doesNotMatch(card.textContent, /not observed/);
  card = vm.runInContext("renderE2eImage(image, liveImage, {}, {})", context);
  assert.match(card.textContent, /Registry snapshot unavailable/);
  assert.doesNotMatch(card.textContent, /was missing/);
  context.liveImage = { unavailable: false, pull: null };
  card = vm.runInContext("renderImageCard(image, liveImage).card", context);
  assert.match(card.textContent, /Default tag stable was not observed in this snapshot/);
  context.liveImage.pullLookupFailed = true;
  card = vm.runInContext("renderImageCard(image, liveImage).card", context);
  assert.match(card.textContent, /Registry lookup for default tag stable failed/);
  assert.doesNotMatch(card.textContent, /not observed/);
  card = vm.runInContext("renderE2eImage(image, liveImage, {}, {})", context);
  assert.match(card.textContent, /Registry lookup for tag stable failed/);
  assert.doesNotMatch(card.textContent, /was missing/);
  delete context.liveImage.pullLookupFailed;
  context.liveImage.pull = { name: "stable" };
  card = vm.runInContext("renderImageCard(image, liveImage).card", context);
  assert.doesNotMatch(card.textContent, /not observed/);
});

test("documentation shows all grouped guides without pagination", async () => {
  const { context } = await boot();
  context.product = catalog.products[0];
  const section = vm.runInContext("renderDocs(product)", context);
  const cards = section.querySelectorAll(".doc-card");
  assert.equal(cards.length, catalog.products[0].docs.length);
  assert.equal(section.querySelectorAll(".pager").length, 0);
  assert.equal(cards.find(card => card.textContent.includes("Architecture")).href,
    "https://docs.nvidia.com/openshell/latest/about/architecture");
  const accessGuides = section.querySelectorAll(".docs-group")
    .find(group => group.querySelectorAll(".docs-group-title")[0].textContent === "User authentication and access");
  assert.deepEqual(accessGuides.querySelectorAll(".doc-card").map(card => card.href), [
    "https://github.com/opendatahub-io/agent-ops/blob/main/guides/user-auth-keycloak.md",
    "https://github.com/opendatahub-io/agent-ops/blob/main/guides/user-auth-workspaces.md",
  ]);
  assert.match(section.textContent, /Agent Ops guides/);
  assert.match(section.textContent, /NVIDIA OpenShell documentation/);
  assert.match(section.textContent, /match your deployment/);
});

test("NVIDIA documentation selector changes links and handles missing pages", async () => {
  const { context } = await boot();
  const architecture = "https://docs.nvidia.com/openshell/latest/about/architecture";
  context.product = catalog.products[0];
  context.live = { docsVersions: {
    versions: [{ id: "latest", label: "Latest (v0.1.10)" }, { id: "v0.0.116", label: "v0.0.116" }],
    pages: { [architecture]: { latest: architecture },
      "https://docs.nvidia.com/openshell/latest/security/best-practices": {
        latest: "https://docs.nvidia.com/openshell/latest/security/best-practices",
        "v0.0.116": "https://docs.nvidia.com/openshell/v0.0.116/security/best-practices",
      } },
  } };
  const section = vm.runInContext("renderDocs(product, live)", context);
  const cardFor = title => section.querySelectorAll(".doc-card").find(card => card.textContent.includes(title));
  const picker = section.querySelectorAll(".docs-version-picker")[0].children.find(n => n.tagName === "select");
  assert.equal(picker.value, "latest");
  assert.match(picker.textContent, /Latest/);
  assert.doesNotMatch(picker.textContent, /Latest \(v/);
  assert.equal(cardFor("Architecture").href, architecture);
  assert.equal(cardFor("Security best practices").href, "https://docs.nvidia.com/openshell/latest/security/best-practices");
  picker.value = "v0.0.116";
  picker.listeners.change();
  const cards = section.querySelectorAll(".doc-card");
  assert.equal(cards.find(card => card.textContent.includes("Architecture")).tagName, "div");
  assert.match(cards.find(card => card.textContent.includes("Architecture")).textContent, /Not available/);
  assert.equal(cards.find(card => card.textContent.includes("Security best practices")).href,
    "https://docs.nvidia.com/openshell/v0.0.116/security/best-practices");
  assert.equal(cards.find(card => card.textContent.includes("Getting started")).href, guide);
  picker.value = "latest";
  picker.listeners.change();
  assert.equal(section.querySelectorAll(".doc-card").find(card => card.textContent.includes("Architecture")).href,
    architecture);
});

test("NVIDIA docs render when the collector only has the default version", async () => {
  const { context } = await boot();
  context.product = catalog.products[0];
  const urls = context.product.docs
    .filter(doc => doc.group === "NVIDIA OpenShell documentation")
    .map(doc => doc.url);
  assert.ok(urls.includes("https://docs.nvidia.com/openshell/latest/"));
  context.live = { docsVersions: {
    versions: [{ id: "latest", label: "Latest (v0.1.10)" }],
    pages: Object.fromEntries(urls.map(url => [url, { latest: url }])),
  } };
  const section = vm.runInContext("renderDocs(product, live)", context);
  const group = section.querySelectorAll(".docs-group")
    .find(node => node.textContent.includes("NVIDIA OpenShell documentation"));
  assert.deepEqual(group.querySelectorAll(".doc-card").map(card => card.href), urls);
});

test("documentation distinguishes failed page metadata from an unavailable version", async () => {
  const { context } = await boot();
  const good = "https://docs.nvidia.com/openshell/latest/good";
  const failed = "https://docs.nvidia.com/openshell/latest/failed";
  context.product = { docs: [good, failed].map((url, i) => ({ title: i ? "Failed" : "Good", url, group: "NVIDIA OpenShell documentation" })) };
  context.live = { docsVersions: { versions: [{ id: "latest", label: "Latest" }, { id: "dev", label: "Dev" }], pages: { [good]: { latest: good } } } };
  const section = vm.runInContext("renderDocs(product, live)", context);
  let cards = section.querySelectorAll(".doc-card");
  assert.equal(cards[0].href, good);
  assert.match(cards[1].textContent, /Version information unavailable/);
  const picker = section.querySelectorAll(".docs-version-picker")[0].children.find(node => node.tagName === "select");
  picker.value = "dev";
  picker.listeners.change();
  cards = section.querySelectorAll(".doc-card");
  assert.match(cards[0].textContent, /Not available in this version/);
  assert.match(cards[1].textContent, /Version information unavailable/);
});

test("status rejects malformed digests in builds and release components", async () => {
  const { context } = await boot();
  context.bad = { products: [{ key: "x", images: [{ name: "x", repository: "quay.io/x/y", builds: [{ name: "x", digest: "sha256:bad\ncommand" }] }] }] };
  assert.throws(() => vm.runInContext('validateData(bad, "status")', context), /digest/);
  context.bad = { products: [{ key: "x", releases: [{ tag: "v1", upstreamVersion: "1", allBuilt: true, components: [{ repository: "quay.io/x/y", tag: "v1", found: true, registryUrl: "https://quay.io/", digest: "sha256:bad" }] }] }] };
  assert.throws(() => vm.runInContext('validateData(bad, "status")', context), /digest/);
});

test("release components reject unsafe image references", async () => {
  const { context } = await boot();
  const component = { repository: "quay.io/ns/nested/image-name", tag: "v1.2.3-rhaiv.4", found: false };
  context.status = { products: [{ key: "x", releases: [{ tag: "v1", upstreamVersion: "1", allBuilt: false, components: [component] }] }] };
  vm.runInContext('validateData(status, "status")', context);
  for (const [field, invalid] of [["tag", "latest;touch-pwned"], ["tag", "v1\ncommand"],
                                  ["repository", "quay.io/ns/image;command"], ["repository", "quay.io/ns/$(command)"]]) {
    const original = component[field];
    component[field] = invalid;
    assert.throws(() => vm.runInContext('validateData(status, "status")', context), new RegExp(field));
    component[field] = original;
  }
});

test("status rejects unsafe tag names before they reach pull commands", async () => {
  const { context } = await boot();
  for (const name of ["next; printf injected", "next\ncommand", "-bad"]) {
    context.bad = { products: [{ key: "x", images: [{ name: "x", repository: "quay.io/x/y", channels: [{ name }] }] }] };
    assert.throws(() => vm.runInContext('validateData(bad, "status")', context), /channels\[0\]\.name/);
  }
  context.good = { products: [{ key: "x", images: [{ name: "x", repository: "quay.io/x/y", channels: ["next", "odh-stable", "v1.2.3"].map(name => ({ name })) }] }] };
  assert.doesNotThrow(() => vm.runInContext('validateData(good, "status")', context));
});

test("image copy feedback follows the current pull command", async () => {
  const { context } = await boot();
  context.image = { name: "Gateway", repository: "quay.io/example/gateway" };
  context.liveImage = { channels: [{ name: "next" }] };
  const { card } = vm.runInContext("renderImageCard(image, liveImage)", context);
  const [button] = card.querySelectorAll(".image-copy");
  const picker = descendants(card).find(node => node.tagName === "select");
  let finishCopy;
  context.navigator = { clipboard: { writeText: () => new Promise(resolve => { finishCopy = resolve; }) } };
  context.setTimeout = () => {};

  button.listeners.click();
  picker.value = "next";
  picker.listeners.change();
  finishCopy();
  await new Promise(setImmediate);
  assert.equal(button.textContent, "");

  button.listeners.click();
  finishCopy();
  await new Promise(setImmediate);
  assert.equal(button.textContent, "Copied!");
  picker.listeners.change();
  assert.equal(button.textContent, "Copied!");
  picker.value = "odh-stable";
  picker.listeners.change();
  assert.equal(button.textContent, "");
});

test("status rejects arrays as Konflux revisions", async () => {
  const { errors } = await boot({ status: { products: [{
    key: "openshell",
    images: [{
      name: "E2E Tests",
      repository: "quay.io/opendatahub/odh-openshell-e2e",
      konfluxBuild: {
        digest: "sha256:" + "a".repeat(64),
        url: "https://github.com/opendatahub-io/openshell/runs/123",
        revision: ["b".repeat(40)],
      },
    }],
  }] } });
  assert.equal(errors[0][1].code, "STATUS_LOAD_FAILED");
  assert.match(errors[0][1].cause.message, /Invalid .*\.konfluxBuild\.revision/);
});

test("Status shows runner identity and copies the tagged pull command", async () => {
  const repository = "quay.io/opendatahub/odh-openshell-e2e";
  const digest = "sha256:" + "a".repeat(64);
  const revision = "fd7a8b4ce4616b13190cb45f2e0894c43c26260c";
  const githubRepo = "https://github.com/opendatahub-io/openshell";
  const status = {
    products: [{
      key: "openshell",
      images: [{
        name: "E2E Tests",
        repository,
        pull: { name: "odh-stable", digest, lastModified: "2026-11-28T05:07:00Z" },
        builds: [{ name: "build-tag", digest }],
        konfluxBuild: {
          digest, revision, commitsBehind: 0,
          url: `${githubRepo}/runs/123`, commitUrl: `${githubRepo}/commit/${revision}`,
        },
      }],
    }],
  };
  const { context, document } = await boot({ status });
  let copied;
  context.navigator = { clipboard: { async writeText(text) { copied = text; } } };
  context.setTimeout = () => {};
  document.getElementById("tab-status").listeners.click();
  const pane = document.getElementById("tab-pane");
  const card = pane.querySelectorAll(".e2e-image")[0];
  assert.equal(card.firstElementChild.firstElementChild.textContent, "E2E test runner image");
  assert.match(card.textContent, /odh-stable \(rolling tag\)/);
  assert.match(card.textContent, /Published .* UTC/);
  assert.equal(card.querySelectorAll(".e2e-build-details")[0].firstElementChild.textContent,
    "Built from fd7a8b4 ↗ (current with main)");
  const [upToDate] = card.querySelectorAll(".e2e-build-badge");
  assert.equal(upToDate.textContent, "Up-to-date");
  assert.match(upToDate.className, /pill-ok/);
  assert.equal(descendants(card).find(n => n.textContent === "fd7a8b4 ↗").href, `${githubRepo}/commit/${revision}`);
  const [konfluxLink] = card.querySelectorAll(".e2e-konflux-link");
  assert.equal(konfluxLink.textContent, "View published image build ↗");
  assert.equal(konfluxLink.href, `${githubRepo}/runs/123`);
  assert.match(konfluxLink.parent.textContent, /built by Konflux\. View published image build ↗$/);
  const [toggle] = card.querySelectorAll(".image-digest-toggle");
  const [imageDigest] = card.querySelectorAll(".image-selected-digest");
  assert.equal(toggle.parent, card.querySelectorAll(".image-quay-link")[0].parent);
  assert.equal(imageDigest.hidden, true);
  toggle.listeners.click();
  assert.equal(imageDigest.hidden, false);
  assert.equal(imageDigest.textContent, digest);
  assert.doesNotMatch(card.textContent, /build-tag|Image available|Passed|Finished/);
  assert.equal(card.querySelectorAll(".image-command")[0].textContent, `podman pull ${repository}:odh-stable`);
  card.querySelectorAll(".image-copy")[0].listeners.click();
  await new Promise(setImmediate);
  assert.equal(copied, `podman pull ${repository}:odh-stable`);

  descendants(card).find(n => n.tagName === "a" && n.textContent === "View build history")
    .listeners.click({ preventDefault() {} });
  const history = document.getElementById(`image-builds-${encodeURIComponent(JSON.stringify([repository, "odh-stable"]))}`);
  assert.ok(history.open);
  assert.ok(history.firstElementChild.focused);
  assert.ok(history.firstElementChild.scrolled);
  assert.match(history.textContent, /build-tag/);

  const build = status.products[0].images[0].konfluxBuild;
  build.commitsBehind = 2;
  for (const [state, label, color] of [
    [null, "Stale", "pill-bad"],
    ["queued", "Main build queued", "pill-warn"],
    ["in_progress", "Main build in progress", "pill-warn"],
    ["failed", "Main build failed", "pill-bad"],
  ]) {
    const url = `${githubRepo}/runs/456`;
    build.mainBuild = state ? { state, url } : null;
    const { document: staleDocument } = await boot({ status });
    staleDocument.getElementById("tab-status").listeners.click();
    const staleCard = staleDocument.getElementById("tab-pane").querySelectorAll(".e2e-image")[0];
    assert.equal(staleCard.querySelectorAll(".e2e-build-details")[0].firstElementChild.textContent,
      "Built from fd7a8b4 ↗ (2 commits behind main)");
    const [badge] = staleCard.querySelectorAll(".e2e-build-badge");
    assert.equal(badge.textContent, label);
    assert.ok(badge.className.split(" ").includes(color));
    assert.equal(badge.href, state ? url : undefined);
    assert.equal(descendants(staleCard).find(n => n.textContent === "View published image build ↗").href,
      `${githubRepo}/runs/123`);
  }

  build.digest = "sha256:" + "b".repeat(64);
  const { document: unmatchedDocument } = await boot({ status });
  unmatchedDocument.getElementById("tab-status").listeners.click();
  const unmatchedCard = unmatchedDocument.getElementById("tab-pane").querySelectorAll(".e2e-image")[0];
  assert.match(unmatchedCard.textContent, /Freshness unknown/);
  const [unknown] = unmatchedCard.querySelectorAll(".e2e-build-badge");
  assert.equal(unknown.textContent, "Unknown");
  assert.match(unknown.className, /pill-neutral/);
  assert.doesNotMatch(unmatchedCard.textContent, /behind main|Built from|View published image build|Main build failed/);
});

test("Status switches between CI repositories and identifies the exact run commit", async () => {
  const sha = "0123456789".repeat(4);
  const repo = "red-hat-data-services/openshell";
  const runUrl = `https://github.com/${repo}/actions/runs/42`;
  const status = {
    generatedAt: "2026-11-30T09:25:50Z",
    products: [{ key: "openshell", workflows: [
      { name: "Required CI Gates", repo: "opendatahub-io/openshell", status: "completed", conclusion: "success" },
      { name: "Build CI Image", repo, branch: "main", status: "completed", conclusion: "failure", sha, url: runUrl, updatedAt: "2026-11-30T09:20:00Z" },
    ] }],
  };
  const { document } = await boot({ status });
  document.getElementById("tab-status").listeners.click();
  const section = document.getElementById("tab-pane");
  const [heading, intro, card, ci] = section.firstElementChild.firstElementChild.children;
  assert.equal(heading.firstElementChild.textContent, "Status");
  assert.match(intro.textContent, /Latest E2E image and GitHub Actions status/);
  assert.equal(card, section.querySelectorAll(".e2e-image")[0]);
  assert.equal(ci.querySelectorAll(".docs-group-title")[0].textContent, "CI status");
  assert.equal(ci.querySelectorAll(".docs-group-note")[0].textContent,
    "Public GitHub Actions workflows from ODH midstream and RHDS downstream. Workflow results are independent of the displayed E2E image digests.");
  assert.match(section.textContent, /Snapshot synced .* UTC/);
  const tabs = ci.querySelectorAll(".sub-tab-btn");
  assert.deepEqual(tabs.map(tab => tab.textContent), [
    "Midstream · opendatahub-io/openshell",
    "Downstream · red-hat-data-services/openshell",
  ]);
  assert.deepEqual(tabs.map(tab => tab.attributes["aria-pressed"]), ["true", "false"]);
  assert.equal(ci.querySelectorAll(".check-row").length, 1);
  const [passed] = ci.querySelectorAll(".pill-ok");
  assert.equal(passed.textContent, "✓ Passed");
  assert.equal(passed.firstElementChild.attributes["aria-hidden"], "true");
  assert.equal(ci.querySelectorAll(".image-meta-separator").length, 0);

  tabs[1].listeners.click();
  assert.deepEqual(tabs.map(tab => tab.attributes["aria-pressed"]), ["false", "true"]);
  assert.equal(ci.querySelectorAll(".check-row").length, 1);
  const [row] = ci.querySelectorAll(".check-row");
  assert.match(row.textContent, /Build CI Image.*main/);
  assert.ok(!row.textContent.includes(repo));
  const [failed] = row.querySelectorAll(".pill-bad");
  assert.equal(failed.textContent, "✕ Failed");
  assert.equal(failed.firstElementChild.attributes["aria-hidden"], "true");
  const [commit] = row.querySelectorAll(".commit-link");
  assert.equal(commit.textContent, "0123456 ↗");
  assert.equal(commit.attributes["aria-label"], `Commit ${sha}`);
  assert.equal(commit.href, `https://github.com/${repo}/commit/${sha}`);
  const [workflowHeading] = row.querySelectorAll(".check-heading");
  assert.deepEqual(workflowHeading.children.map(child => child.textContent), ["Build CI Image", "↗"]);
  assert.equal(workflowHeading.children[1].href, runUrl);
  assert.equal(workflowHeading.children[1].attributes["aria-label"], `View run for Build CI Image in ${repo}`);
  const timestamp = row.querySelectorAll(".image-timestamp")[0].textContent;
  assert.match(timestamp, /^Nov 30, 2026.* UTC$/);
  assert.equal(row.querySelectorAll(".check-meta")[0].textContent, `main·0123456 ↗·${timestamp}`);
  assert.doesNotMatch(section.querySelectorAll(".e2e-image")[0].textContent, /Failed|Build CI Image/);
  assert.match(section.querySelectorAll(".e2e-image")[0].textContent, /Registry snapshot unavailable/);
  tabs[0].listeners.click();
  assert.match(ci.querySelectorAll(".check-row")[0].textContent, /^Required CI Gates/);
});

test("Releases links directly to Core images even without a release snapshot", async () => {
  const { document } = await boot({ statusFailure: "http" });
  document.getElementById("tab-releases").listeners.click();
  const pane = document.getElementById("tab-pane");
  const [releaseLinks] = pane.querySelectorAll(".release-links");
  const [repositories] = releaseLinks.querySelectorAll(".release-repos");
  const [tagsButton] = releaseLinks.querySelectorAll(".btn-primary");
  assert.equal(tagsButton.textContent, "ODH midstream release tags →");
  assert.equal(repositories.textContent, "View on Quay: Gateway ↗ · Supervisor ↗ · Sandbox ↗ · CLI ↗");
  const links = repositories.children.filter(child => child.tagName === "a");
  assert.deepEqual(links.map(link => [link.textContent, link.href]),
    ["Gateway", "Supervisor", "Sandbox", "CLI"].map(name => [
      `${name} ↗`, `https://quay.io/repository/opendatahub/odh-openshell-${name.toLowerCase()}`,
    ]));
  const [link] = pane.querySelectorAll(".section-lead-link");
  assert.equal(link.textContent, "Core images in Container Images");
  assert.equal(link.href, "#core-images");
  let prevented = false;
  link.listeners.click({ preventDefault() { prevented = true; } });

  const heading = document.getElementById("core-images");
  assert.ok(prevented);
  assert.match(document.getElementById("tab-images").className, /\bactive\b/);
  assert.equal(heading.textContent, "Core images");
  assert.ok(heading.focused);
  assert.ok(heading.scrolled);
});

test("Releases filters by OpenShell version and shared RHAIV revision and sorts numerically", async () => {
  const makeRelease = (upstreamVersion, revision) => ({
    upstreamVersion,
    tag: `v${upstreamVersion}-rhaiv.${revision}`,
    allBuilt: true,
    components: [],
  });
  const releases = [2, 4, 10, 1, 0, 5, 3].map(revision => makeRelease("0.1.10", revision));
  releases.push(makeRelease("0.1.9", 3));
  const { context, document } = await boot({ status: { products: [{ key: "openshell", releases }] } });

  document.getElementById("tab-releases").listeners.click();
  const pane = document.getElementById("tab-pane");
  const [controls] = pane.querySelectorAll(".release-controls");
  const [label, actions] = controls.children;
  assert.equal(label.firstElementChild.tagName, "h3");
  assert.equal(label.firstElementChild.textContent, "Release availability");
  assert.match(label.children[1].textContent, /All four component image tags/);
  const [filter] = controls.querySelectorAll(".release-filter");
  assert.equal(filter.tagName, "details");
  assert.equal(filter.firstElementChild.tagName, "summary");
  assert.equal(filter.firstElementChild.textContent, "Filter");
  assert.equal(filter.firstElementChild.firstElementChild.tagName, "svg");
  const [version, revision] = descendants(filter).filter(node => node.tagName === "select");
  const [clear] = filter.querySelectorAll(".release-clear-filters");
  const [sort] = controls.querySelectorAll(".release-sort");
  assert.deepEqual(actions.children, [filter, sort]);
  const [count] = pane.querySelectorAll(".release-count");
  const listedTags = () => pane.querySelectorAll(".release-tag").map(row => row.textContent);
  function change(picker, value) {
    picker.value = value;
    picker.listeners.change();
  }

  assert.equal(pane.querySelectorAll(".pager").length, 0);
  assert.deepEqual(listedTags(), [10, 5, 4, 3, 2, 1, 0].map(n => `v0.1.10-rhaiv.${n}`).concat("v0.1.9-rhaiv.3"));
  assert.equal(count.textContent, "Showing 1–8 of 8 releases");
  assert.deepEqual(revision.children.map(option => option.value), ["", ...[10, 5, 4, 3, 2, 1, 0].map(n => `rhaiv.${n}`)]);
  filter.open = true;
  context.window.listeners.click({ composedPath: () => [revision, filter, controls, pane] });
  assert.equal(filter.open, true);
  context.window.listeners.click({ composedPath: () => [pane] });
  assert.equal(filter.open, false);

  filter.open = true;
  change(revision, "rhaiv.3");
  assert.equal(filter.open, false);
  assert.ok(filter.firstElementChild.focused);
  assert.deepEqual(listedTags(), ["v0.1.10-rhaiv.3", "v0.1.9-rhaiv.3"]);
  filter.open = true;
  change(version, "0.1.10");
  assert.equal(filter.open, false);
  assert.deepEqual(listedTags(), ["v0.1.10-rhaiv.3"]);
  assert.equal(sort.textContent, "Newest ↓");
  sort.listeners.click();
  assert.equal(sort.textContent, "Oldest ↑");
  filter.open = true;
  assert.equal(clear.textContent, "Clear filters");
  assert.equal(clear.firstElementChild.tagName, "svg");
  clear.listeners.click();
  assert.equal(version.value, "");
  assert.equal(revision.value, "");
  assert.equal(count.textContent, "Showing 1–8 of 8 releases");
  assert.equal(filter.open, false);
  assert.ok(filter.firstElementChild.focused);
  assert.equal(listedTags()[0], "v0.1.9-rhaiv.3");
  assert.equal(listedTags().at(-1), "v0.1.10-rhaiv.10");
  sort.listeners.click();
  assert.equal(sort.textContent, "Newest ↓");
  assert.equal(listedTags()[0], "v0.1.10-rhaiv.10");
  change(version, "0.1.10");
  assert.equal(listedTags().length, 7);
  change(revision, "rhaiv.2");
  assert.deepEqual(listedTags(), ["v0.1.10-rhaiv.2"]);
  assert.equal(count.textContent, "Showing 1 of 1 release");
  change(version, "0.1.9");
  assert.deepEqual(revision.children.map(option => option.value), ["", "rhaiv.3"]);
  assert.equal(revision.value, "");
  assert.deepEqual(listedTags(), ["v0.1.9-rhaiv.3"]);
  filter.open = true;
  filter.listeners.keydown({ key: "Escape" });
  assert.equal(filter.open, false);
  assert.ok(filter.firstElementChild.focused);
});

test("Release availability copies all pull commands for the latest complete release", async () => {
  const repositories = ["gateway", "supervisor", "sandbox", "cli"].map(name =>
    `quay.io/opendatahub/odh-openshell-${name}`);
  function release(revision, allBuilt = true) {
    const tag = `v0.1.10-rhaiv.${revision}`;
    return { tag, upstreamVersion: "0.1.10", allBuilt, components: repositories.map(repository => ({
      repository, tag, found: allBuilt, registryUrl: `https://quay.io/repository/${repository.slice("quay.io/".length)}`,
    })) };
  }
  const releases = [release(2), release(11), release(10, false)];
  const { context, document } = await boot({ status: { products: [{ key: "openshell", releases }] } });
  let copied;
  context.navigator = { clipboard: { async writeText(text) { copied = text; } } };
  context.setTimeout = () => {};

  document.getElementById("tab-releases").listeners.click();
  const [controls] = document.getElementById("tab-pane").querySelectorAll(".release-controls");
  const [copy] = controls.querySelectorAll(".release-quick-copy");
  assert.equal(copy.parent.tagName, "p");
  assert.equal(copy.textContent, "Quick copy latest release pull");
  assert.equal(copy.querySelectorAll(".image-copy-icon").length, 1);
  controls.querySelectorAll(".release-sort")[0].listeners.click();
  await copy.listeners.click();
  assert.equal(copied, repositories.map(repository => `podman pull ${repository}:v0.1.10-rhaiv.11`).join("\n"));
  assert.equal(copy.textContent, "Copied!");
});

test("Releases paginates after 12 matching cards and shows the range below the list", async () => {
  const releases = Array.from({ length: 13 }, (_, revision) => {
    const upstreamVersion = revision === 0 ? "0.1.9" : "0.1.10";
    return { upstreamVersion, tag: `v${upstreamVersion}-rhaiv.${revision}`, allBuilt: true, components: [] };
  });
  const { context, document } = await boot({ status: { products: [{ key: "openshell", releases }] } });
  document.getElementById("tab-releases").listeners.click();
  const pane = document.getElementById("tab-pane");
  const heading = descendants(pane).find(node => node.tagName === "h2");
  const scrollPositions = [];
  context.window.scrollTo = (x, y) => scrollPositions.push([x, y]);
  const list = document.getElementById("release-list");
  const [count] = pane.querySelectorAll(".release-count");
  const pagerButtons = () => pane.querySelectorAll(".pager-btn");
  assert.equal(count.parent.children.at(-1), count);
  assert.equal(count.textContent, "Showing 1–12 of 13 releases");
  assert.equal(list.querySelectorAll(".release-row").length, 12);
  assert.deepEqual(pagerButtons().map(button => button.textContent), ["←", "→"]);
  assert.deepEqual(pagerButtons().map(button => button.attributes["aria-label"]), ["Previous page", "Next page"]);
  assert.ok(pagerButtons()[0].disabled);

  pagerButtons()[1].listeners.click();
  assert.equal(count.textContent, "Showing 13 of 13 releases");
  assert.deepEqual(list.querySelectorAll(".release-tag").map(row => row.textContent), ["v0.1.9-rhaiv.0"]);
  assert.ok(pagerButtons()[1].disabled);
  assert.ok(heading.focused);
  assert.deepEqual(scrollPositions, [[0, 0]]);
  pagerButtons()[0].listeners.click();
  assert.equal(count.textContent, "Showing 1–12 of 13 releases");
  assert.deepEqual(scrollPositions, [[0, 0], [0, 0]]);

  pagerButtons()[1].listeners.click();
  const [version] = descendants(pane.querySelectorAll(".release-filter")[0]).filter(node => node.tagName === "select");
  version.value = "0.1.10";
  version.listeners.change();
  assert.equal(count.textContent, "Showing 1–12 of 12 releases");
  assert.equal(list.querySelectorAll(".release-row").length, 12);
  assert.equal(pagerButtons().length, 0);
});

test("release rows show component availability without repeating image actions", async () => {
  const tag = "v0.1.10-rhaiv.3";
  const registry = "https://quay.io/repository/opendatahub";
  const component = name => ({
    repository: `quay.io/opendatahub/odh-openshell-${name}`,
    registryUrl: `${registry}/odh-openshell-${name}`,
    tag,
    found: true,
  });
  const { document } = await boot({ status: { products: [{
    key: "openshell",
    releases: [{ tag, upstreamVersion: "0.1.10", allBuilt: false, components: [
      component("gateway"),
      component("supervisor"),
      { ...component("sandbox"), found: false },
      { ...component("cli"), found: null },
    ] }],
  }] } });

  document.getElementById("tab-releases").listeners.click();
  const pane = document.getElementById("tab-pane");
  const rows = pane.querySelectorAll(".release-comp");
  assert.match(pane.textContent, /Image checks incomplete/);
  assert.deepEqual(rows.map(row => row.firstElementChild.attributes["aria-label"]),
    ["Image tag found", "Image tag found", "Image tag missing", "Image tag lookup failed"]);
  assert.ok(rows.every(row => descendants(row).every(node => !["a", "button"].includes(node.tagName))));
});

for (const failure of ["http", "json", "network"]) {
  test(`a ${failure} status-load failure stays visible while guides work`, async () => {
    const { roots, errors, document } = await boot({ statusFailure: failure });
    assert.equal(roots["sync-time"].textContent, "Status unavailable");
    assert.match(roots["content-inner"].textContent, /Live image, CI, and release status is unavailable/);
    assert.equal(descendants(roots["content-inner"]).find(n => n.textContent === "Get started →").href, guide);
    assert.equal(errors[0][1].code, "STATUS_LOAD_FAILED");
    assert.equal(errors[0][1].stage, "load_status");
    assert.ok(errors[0][1].cause);
    const releases = descendants(roots["content-inner"]).find(n => n.dataset.tab === "releases");
    releases.listeners.click();
    const pane = document.getElementById("tab-pane");
    assert.match(pane.textContent, /ODH midstream/);
    assert.match(pane.textContent, /Release data unavailable/);
    assert.match(roots["content-inner"].textContent, /status is unavailable/);
  });
}

test("a catalog-load failure reports a diagnostic and visible error", async () => {
  const { roots, errors } = await boot({ catalogFailure: "http" });
  assert.match(roots["content-inner"].textContent, /The page could not be loaded/);
  assert.equal(errors[0][1].code, "PAGE_INIT_FAILED");
});

for (const [label, status] of [
  ["non-array products", { products: {} }],
  ["null product", { products: [null] }],
  ["non-array images", { products: [{ key: "openshell", images: {} }] }],
  ["invalid image availability flag", { products: [{ key: "openshell", images: [{ name: "Gateway", repository: "quay.io/example/gateway", unavailable: "false" }] }] }],
  ["invalid build tag", { products: [{ key: "openshell", images: [{ name: "Gateway", repository: "quay.io/example/gateway", builds: [{ name: 42 }] }] }] }],
  ["invalid workflow name", { products: [{ key: "openshell", workflows: [{ name: {}, repo: "example/repo" }] }] }],
  ["invalid release component", { products: [{ key: "openshell", releases: [{ tag: "v1.0.0", upstreamVersion: "1.0.0", allBuilt: false, components: [null] }] }] }],
  ["unsafe workflow URL", { products: [{ key: "openshell", workflows: [{ name: "CI", repo: "example/repo", url: "javascript:alert(1)" }] }] }],
]) {
  test(`${label} degrades to status unavailable and keeps the guide usable`, async () => {
    const { roots, errors } = await boot({ status });
    assert.equal(roots["sync-time"].textContent, "Status unavailable");
    assert.equal(descendants(roots["content-inner"]).find(n => n.textContent === "Get started →").href, guide);
    assert.equal(errors[0][1].code, "STATUS_LOAD_FAILED");
    assert.ok(errors[0][1].cause);
  });
}

test("malformed catalog inputs use the initialization failure path", async () => {
  const catalogData = { products: [{ key: "broken", name: "Broken", docs: [{ title: "Guide", url: "javascript:alert(1)" }] }] };
  const { roots, errors } = await boot({ catalogData });
  assert.match(roots["content-inner"].textContent, /The page could not be loaded/);
  assert.equal(errors[0][1].code, "PAGE_INIT_FAILED");
});

test("product links provide native keyboard activation and select the linked product", async () => {
  const catalogData = { products: [...catalog.products, { key: "gateway", name: "Gateway" }] };
  const { roots } = await boot({ catalogData });
  const link = descendants(roots["product-nav"]).find(n => n.dataset.key === "gateway");
  assert.equal(link.tagName, "a");
  assert.equal(link.href, "#gateway");
  let prevented = false;
  link.listeners.click({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.ok(descendants(roots["content-inner"]).some(n => n.tagName === "h1" && n.textContent === "Gateway"));
});
