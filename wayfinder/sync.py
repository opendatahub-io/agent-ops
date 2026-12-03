#!/usr/bin/env python3
"""Pull public image tags and GitHub Actions runs into data/status.json."""

from __future__ import annotations

import base64
import json
import gzip
import http.client
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from html.parser import HTMLParser
from urllib.parse import urlencode, urlparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

ROOT = Path(__file__).resolve().parent
CATALOG_PATH = ROOT / "products.json"
OUTPUT_PATH = ROOT / "data" / "status.json"
USER_AGENT = "ai-platform-wayfinder"
CHANNEL_NAMES = ("latest", "main", "nightly", "stable", "odh-stable", "odh-pr")
NOISE_SUFFIXES = (".sig", ".att", ".sbom")


@dataclass
class ImageTagListing:
    tags: list[dict] | None
    failed_lookups: set[str]


def is_noise_tag(name: str) -> bool:
    if name.startswith("sha256-"):
        return True
    return name.endswith(NOISE_SUFFIXES)


def is_detail_tag(name: str) -> bool:
    """Arch slices and per-task Konflux tags. The commit and PR tags cover the same push."""
    lowered = name.lower()
    if "build-image" in lowered:
        return True
    if lowered.endswith((".prefetch", ".git", "-source", "-linux-amd64", "-linux-arm64")):
        return True
    return "-linux-" in lowered


def tag_time(tag: dict) -> datetime:
    raw = tag.get("last_modified") or tag.get("lastModified") or ""
    try:
        parsed = parsedate_to_datetime(raw)
    except (TypeError, ValueError, IndexError):
        return datetime.min.replace(tzinfo=timezone.utc)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed


def select_channels(tags: list[dict]) -> list[dict]:
    newest: dict[str, dict] = {}
    for tag in tags:
        name = tag.get("name") or ""
        if name not in CHANNEL_NAMES or is_noise_tag(name):
            continue
        current = newest.get(name)
        if current is None or tag_time(tag) > tag_time(current):
            newest[name] = tag
    return [newest[name] for name in CHANNEL_NAMES if name in newest]


def select_build_tags(tags: list[dict], limit: int = 6) -> list[dict]:
    clean = [
        tag
        for tag in tags
        if tag.get("name")
        and not is_noise_tag(tag["name"])
        and not is_detail_tag(tag["name"])
        and tag["name"] not in CHANNEL_NAMES
    ]
    clean.sort(key=tag_time, reverse=True)
    chosen = []
    seen_digests = set()
    for tag in clean:
        digest = tag.get("manifest_digest") or tag.get("digest")
        if not isinstance(digest, str):
            digest = None
        if digest and digest in seen_digests:
            continue
        if digest:
            seen_digests.add(digest)
        chosen.append(tag)
        if len(chosen) >= limit:
            break
    return chosen


def valid_digest(value) -> str | None:
    return value if isinstance(value, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", value) else None


def public_tag(tag: dict) -> dict:
    return {
        "name": tag.get("name"),
        "digest": valid_digest(tag.get("manifest_digest") or tag.get("digest")),
        "lastModified": tag.get("last_modified") or tag.get("lastModified"),
    }


def registry_url(repository: str) -> str:
    namespace, name = quay_namespace(repository)
    return f"https://quay.io/repository/{namespace}/{name}"


def summarize_image(image: dict, tags: list[dict] | None, failed_lookups: set[str] | None = None) -> dict:
    unavailable = tags is None
    tags = tags or []
    builds = [public_tag(tag) for tag in select_build_tags(tags)]
    channels = [public_tag(tag) for tag in select_channels(tags)]
    pull_tag = image.get("pullTag") or "odh-stable"
    matching = max(
        (tag for tag in tags if tag.get("name") == pull_tag),
        key=tag_time,
        default=None,
    )
    pull = public_tag(matching) if matching else None
    last_modified = (pull or (builds[0] if builds else None) or {}).get("lastModified")
    return {
        "name": image["name"],
        "role": image.get("role", ""),
        "repository": image["repository"],
        "registryUrl": registry_url(image["repository"]),
        "pullTag": pull_tag,
        "unavailable": unavailable,
        "pull": pull,
        "pullLookupFailed": pull is None and pull_tag in (failed_lookups or ()),
        "lastModified": last_modified,
        "channels": channels,
        "builds": builds,
    }


def summarize_workflow(workflow: dict, run: dict | None) -> dict:
    summary = {
        "name": workflow["name"],
        "repo": workflow["repo"],
        "conclusion": None,
        "status": "missing",
        "branch": None,
        "sha": None,
        "updatedAt": None,
        "url": f"https://github.com/{workflow['repo']}/actions",
    }
    if not run:
        return summary
    summary.update(
        {
            "conclusion": run.get("conclusion"),
            "status": run.get("status") or "completed",
            "branch": run.get("head_branch"),
            "sha": run.get("head_sha"),
            "updatedAt": run.get("updated_at"),
            "url": run.get("html_url") or summary["url"],
        }
    )
    return summary


def fetch_version_tag(repository: str, version: str) -> dict | None:
    """Look up a specific version tag on a Quay repository."""
    namespace, name = quay_namespace(repository)
    base = f"https://quay.io/api/v1/repository/{namespace}/{name}/tag/"
    data = fetch_json(f"{base}?specificTag={version}&limit=1&onlyActiveTags=true")
    tags = (data or {}).get("tags") or []
    return next((tag for tag in tags if tag.get("name") == version), None)


def fetch_releases(repo: str, headers: dict[str, str]) -> list[dict]:
    """Fetch rhaiv release tags, sorted by numeric version across all pages."""
    releases = []
    page = 1
    while True:
        payload = fetch_json(
            f"https://api.github.com/repos/{repo}/tags?per_page=20&page={page}",
            headers,
        )
        if payload is None:
            raise RuntimeError(f"GitHub release repository not found: {repo}")
        for tag_obj in payload:
            name = tag_obj.get("name") or ""
            match = re.fullmatch(r"v(\d+\.\d+\.\d+)-rhaiv\.(\d+)", name)
            if not match:
                continue
            releases.append(
                {
                    "tag": name,
                    "upstreamVersion": match.group(1),
                    "rhaivNumber": int(match.group(2)),
                    "commitSha": tag_obj.get("commit", {}).get("sha"),
                }
            )
        if len(payload) < 20:
            break
        page += 1
    releases.sort(
        key=lambda r: (tuple(map(int, r["upstreamVersion"].split("."))), r["rhaivNumber"]),
        reverse=True,
    )
    return releases


def correlate_releases(
    releases: list[dict],
    images: list[dict],
    tags_by_repo: dict[str, list[dict] | None],
    limit: int = 24,
) -> list[dict]:
    """For each release tag, check which images have a matching Quay tag."""
    release_images = [img for img in images if img.get("release")]
    lookups = list(dict.fromkeys(
        (img["repository"], rel["tag"])
        for rel in releases[:limit]
        for img in release_images
    ))
    def check_release_tag(key: tuple[str, str]) -> tuple[dict | None, bool | None]:
        repository, tag = key
        try:
            record = fetch_version_tag(repository, tag)
        except (OSError, http.client.HTTPException, RuntimeError, ValueError, TypeError, AttributeError) as exc:
            print(f"Quay release lookup failed for {repository}:{tag}: {type(exc).__name__}", file=sys.stderr)
            return None, None
        return record, record is not None

    with ThreadPoolExecutor(max_workers=4) as executor:
        checks = dict(zip(lookups, executor.map(check_release_tag, lookups)))
    result = []
    for rel in releases[:limit]:
        tag_name = rel["tag"]
        components = []
        all_found = bool(release_images)
        for img in release_images:
            repo = img["repository"]
            quay_tag, found = checks[(repo, tag_name)]
            if not found:
                all_found = False
            components.append(
                {
                    "name": img["name"],
                    "repository": repo,
                    "registryUrl": registry_url(repo),
                    "tag": tag_name,
                    "found": found,
                    "digest": valid_digest(quay_tag.get("manifest_digest") if quay_tag else None),
                    "lastModified": (
                        quay_tag.get("last_modified") if quay_tag else None
                    ),
                }
            )
        result.append(
            {
                "tag": tag_name,
                "upstreamVersion": rel["upstreamVersion"],
                "rhaivNumber": rel["rhaivNumber"],
                "commitSha": rel.get("commitSha"),
                "allBuilt": all_found,
                "components": components,
            }
        )
    return result


def build_status(
    catalog: dict,
    tags_by_repo: dict[str, list[dict] | None],
    runs_by_key: dict[tuple[str, str], dict | None],
    releases_by_repo: dict[str, list[dict]],
    generated_at: str,
    failed_lookups_by_repo: dict[str, set[str]] | None = None,
) -> dict:
    failed_lookups_by_repo = failed_lookups_by_repo or {}
    products = []
    for product in catalog["products"]:
        release_repo = product.get("releaseRepo")
        releases = []
        if release_repo and release_repo in releases_by_repo:
            releases = correlate_releases(
                releases_by_repo[release_repo],
                product.get("images") or [],
                tags_by_repo,
            )
        products.append(
            {
                "key": product["key"],
                "name": product["name"],
                "tagline": product.get("tagline", ""),
                "summary": product.get("summary", ""),
                "requirements": product.get("requirements", ""),
                "source": product.get("source"),
                "docs": product.get("docs") or [],
                "downloads": product.get("downloads") or [],
                "images": [
                    summarize_image(
                        image,
                        tags_by_repo.get(image["repository"], []),
                        failed_lookups_by_repo.get(image["repository"]),
                    )
                    for image in product.get("images") or []
                ],
                "workflows": [
                    summarize_workflow(
                        workflow, runs_by_key.get((workflow["repo"], workflow["name"]))
                    )
                    for workflow in product.get("workflows") or []
                ],
                "releases": releases,
            }
        )
    return {"generatedAt": generated_at, "products": products}


def load_catalog(path: Path) -> dict:
    with path.open(encoding="utf-8") as handle:
        catalog = json.load(handle)
    if not isinstance(catalog.get("products"), list) or not catalog["products"]:
        raise ValueError(f"{path} must contain a non-empty products list")
    for product in catalog["products"]:
        for image in product.get("images") or []:
            quay_namespace(image.get("repository"))
    return catalog


def github_token() -> str | None:
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if token:
        return token
    try:
        completed = subprocess.run(
            ["gh", "auth", "token"],
            check=True,
            capture_output=True,
            text=True,
            timeout=5,
        )
    except subprocess.TimeoutExpired:
        print(json.dumps({
            "stage": "github_auth", "code": "GITHUB_TOKEN_LOOKUP_TIMEOUT",
            "fallback": "anonymous_public_reads",
        }), file=sys.stderr)
        return None
    except (OSError, subprocess.CalledProcessError):
        return None
    token = completed.stdout.strip()
    return token or None


def fetch_json(url: str, headers: dict[str, str] | None = None) -> dict | None:
    for attempt in range(3):
        try:
            return fetch_json_once(url, headers)
        except (EOFError, http.client.IncompleteRead, http.client.RemoteDisconnected, TimeoutError) as exc:
            print(json.dumps({
                "stage": "fetch_source", "code": "SOURCE_TRANSPORT_INTERRUPTED",
                "url": url, "attempt": attempt + 1, "cause": type(exc).__name__,
            }), file=sys.stderr)
            if attempt == 2:
                raise RuntimeError(f"Source fetch interrupted after 3 attempts: {url}") from exc
            time.sleep(attempt + 1)
    raise AssertionError("unreachable")


def fetch_json_once(url: str, headers: dict[str, str] | None = None) -> dict | None:
    request = urllib.request.Request(url, headers={
        "User-Agent": USER_AGENT, "Accept-Encoding": "gzip", **(headers or {}),
    })
    try:
        with urllib.request.urlopen(request, timeout=45) as response:
            payload = response.read()
            if response.headers.get("Content-Encoding") == "gzip":
                payload = gzip.decompress(payload)
            return json.loads(payload)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"GET {url} failed: HTTP {exc.code} {detail}") from exc
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, TimeoutError):
            raise exc.reason from exc
        raise RuntimeError(f"GET {url} failed: {exc.reason}") from exc


def quay_namespace(repository: str) -> tuple[str, str]:
    if not isinstance(repository, str) or not re.fullmatch(r"quay\.io/[a-z0-9]+(?:[._-][a-z0-9]+)*/[a-z0-9]+(?:[._/-][a-z0-9]+)*", repository):
        raise ValueError(f"Invalid Quay repository: {repository!r}; expected quay.io/namespace/name")
    namespace, name = repository.removeprefix("quay.io/").split("/", 1)
    return namespace, name


def fetch_image_tags(repository: str, pull_tags: tuple[str, ...] = ()) -> ImageTagListing:
    namespace, name = quay_namespace(repository)
    base = f"https://quay.io/api/v1/repository/{namespace}/{name}/tag/"
    tags = []
    page = 1
    while True:
        listing = fetch_json(f"{base}?limit=5&page={page}&onlyActiveTags=true")
        if listing is None:
            print(f"Quay repository unavailable: {repository}", file=sys.stderr)
            return ImageTagListing(None, set())
        tags.extend(listing.get("tags") or [])
        if not listing.get("has_additional") or len(select_build_tags(tags)) >= 6:
            break
        page += 1
    failed_lookups = set()
    exact_lookups = {}
    for name in dict.fromkeys((*CHANNEL_NAMES, *pull_tags)):
        query = urlencode({"specificTag": name, "limit": 1, "onlyActiveTags": "true"})
        try:
            extra = fetch_json(f"{base}?{query}")
            if not isinstance(extra, dict) or not isinstance(extra.get("tags"), list):
                raise ValueError("Invalid Quay tag response")
            exact = next((tag for tag in extra["tags"] if tag.get("name") == name), None)
        except (OSError, http.client.HTTPException, RuntimeError, ValueError, TypeError, AttributeError) as exc:
            print(f"Quay tag lookup failed for {repository}:{name}: {type(exc).__name__}", file=sys.stderr)
            failed_lookups.add(name)
            continue
        exact_lookups[name] = exact

    def reconcile(tags):
        for name, exact in exact_lookups.items():
            candidates = [tag for tag in tags if tag.get("name") == name]
            tags = [tag for tag in tags if tag.get("name") != name]
            if exact is not None:
                # Prefer the exact response when Quay timestamps tie.
                tags.append(max([exact, *candidates], key=tag_time))
        return tags

    tags = reconcile(tags)
    while listing.get("has_additional") and len(select_build_tags(tags)) < 6:
        page += 1
        listing = fetch_json(f"{base}?limit=5&page={page}&onlyActiveTags=true")
        if listing is None:
            print(f"Quay repository unavailable: {repository}", file=sys.stderr)
            return ImageTagListing(None, set())
        tags = reconcile([*tags, *(listing.get("tags") or [])])
    return ImageTagListing(tags, failed_lookups)


def konflux_check_reference(statement: dict, repository: str, digest: str, repo: str) -> tuple[str, str, str] | None:
    if statement.get("predicateType") != "https://slsa.dev/provenance/v0.2":
        return None
    if not any(
        subject.get("name") == repository and subject.get("digest", {}).get("sha256") == digest.removeprefix("sha256:")
        for subject in statement.get("subject", [])
    ):
        return None
    predicate = statement["predicate"]
    if predicate.get("buildType") != "tekton.dev/v1/PipelineRun":
        return None
    invocation = predicate["invocation"]
    parameters = invocation["parameters"]
    if parameters.get("git-url") != f"https://github.com/{repo}":
        return None
    annotations = invocation["environment"]["annotations"]
    check_id = annotations.get("pipelinesascode.tekton.dev/check-run-id", "")
    run_url = annotations.get("pipelinesascode.tekton.dev/log-url", "")
    revision = parameters.get("revision", "")
    if re.fullmatch(r"[0-9]+", check_id) and re.fullmatch(r"[0-9a-f]{40}", revision) and run_url:
        return check_id, revision, run_url
    return None


def fetch_konflux_build(repository: str, digest: str, repo: str, github_request_headers: dict[str, str]) -> dict | None:
    if not valid_digest(digest):
        return None
    namespace, name = quay_namespace(repository)
    image_path = f"{namespace}/{name}"
    registry = f"https://quay.io/v2/{image_path}"
    try:
        auth = fetch_json(f"https://quay.io/v2/auth?service=quay.io&scope=repository:{image_path}:pull")
        registry_headers = {
            "Authorization": f"Bearer {auth['token']}",
            "Accept": "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
        }
        attestation = fetch_json(f"{registry}/manifests/{digest.replace(':', '-', 1)}.att", registry_headers)
        for layer in (attestation or {}).get("layers", []):
            try:
                if layer.get("mediaType") not in ("application/vnd.dsse.envelope.v1+json", "application/vnd.in-toto+json"):
                    continue
                blob = layer.get("digest", "")
                if not re.fullmatch(r"sha256:[0-9a-f]{64}", blob):
                    continue
                envelope = fetch_json(f"{registry}/blobs/{blob}", registry_headers)
                if not envelope or not envelope.get("payload"):
                    continue
                statement = json.loads(base64.b64decode(envelope["payload"], validate=True))
                reference = konflux_check_reference(statement, repository, digest, repo)
            except (OSError, http.client.HTTPException, RuntimeError) as exc:
                print(f"Konflux blob lookup failed for {repository}@{blob}: {type(exc).__name__}", file=sys.stderr)
                continue
            except (ValueError, KeyError, TypeError, AttributeError):
                continue
            if not reference:
                continue
            check_id, revision, run_url = reference
            try:
                check = fetch_json(f"https://api.github.com/repos/{repo}/check-runs/{check_id}", github_request_headers)
            except (OSError, http.client.HTTPException, RuntimeError, ValueError) as exc:
                print(f"Konflux check lookup failed for {repo}:{check_id}: {type(exc).__name__}", file=sys.stderr)
                continue
            if (
                isinstance(check, dict)
                and isinstance(check.get("app"), dict)
                and check["app"].get("slug") == "red-hat-konflux"
                and check.get("head_sha") == revision
                and check.get("details_url") == run_url
            ):
                return {
                    "digest": digest,
                    "url": f"https://github.com/{repo}/runs/{check_id}",
                    "revision": revision,
                    "commitUrl": f"https://github.com/{repo}/commit/{revision}",
                }
    except (OSError, http.client.HTTPException, RuntimeError, ValueError, KeyError, TypeError, AttributeError) as exc:
        print(f"Konflux build metadata unavailable for {repository}@{digest}: {type(exc).__name__}", file=sys.stderr)
    return None


def fetch_main_freshness(repo: str, revision: str, push_check: str, headers: dict[str, str]) -> dict:
    api = f"https://api.github.com/repos/{repo}"
    try:
        comparison = fetch_json(f"{api}/compare/main...{revision}?per_page=1", headers) or {}
        behind = comparison.get("behind_by")
        if comparison.get("status") == "identical" and behind == 0:
            return {"commitsBehind": 0}
        if comparison.get("status") != "behind" or type(behind) is not int or behind < 1:
            return {}
    except (OSError, http.client.HTTPException, RuntimeError, ValueError, AttributeError) as exc:
        print(f"Main branch comparison unavailable for {repo}: {type(exc).__name__}", file=sys.stderr)
        return {}

    freshness = {"commitsBehind": behind}
    try:
        head = (comparison.get("base_commit") or {}).get("sha")
        if not isinstance(head, str) or not re.fullmatch(r"[0-9a-f]{40}", head):
            return freshness
        query = urlencode({"check_name": push_check, "filter": "latest", "per_page": 100})
        payload = fetch_json(f"{api}/commits/{head}/check-runs?{query}", headers) or {}
        for check in payload.get("check_runs") or []:
            if (
                not isinstance(check, dict)
                or not isinstance(check.get("app"), dict)
                or check.get("name") != push_check
                or check["app"].get("slug") != "red-hat-konflux"
                or check.get("head_sha") != head
                or type(check.get("id")) is not int
            ):
                continue
            status = check.get("status")
            conclusion = check.get("conclusion")
            if status in ("queued", "pending", "requested", "waiting"):
                state = "queued"
            elif status == "in_progress":
                state = "in_progress"
            elif status == "completed" and conclusion in ("failure", "timed_out"):
                state = "failed"
            else:
                break
            freshness["mainBuild"] = {"state": state, "url": f"https://github.com/{repo}/runs/{check['id']}"}
            break
    except (OSError, http.client.HTTPException, RuntimeError, ValueError, TypeError, AttributeError) as exc:
        print(f"Main branch build status unavailable for {repo}: {type(exc).__name__}", file=sys.stderr)
    return freshness


def github_headers() -> dict[str, str]:
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    token = github_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def fetch_workflow_index(repo: str, headers: dict[str, str]) -> dict[str, dict]:
    found: dict[str, dict] = {}
    for page in range(1, 26):
        payload = fetch_json(
            f"https://api.github.com/repos/{repo}/actions/workflows?per_page=20&page={page}",
            headers,
        )
        if payload is None:
            raise RuntimeError(f"GitHub repository not found: {repo}")
        workflows = payload.get("workflows") or []
        for workflow in workflows:
            found[workflow["name"]] = workflow
        if len(workflows) < 20:
            break
    return found


def fetch_latest_run(repo: str, workflow_id: int, headers: dict[str, str]) -> dict | None:
    payload = fetch_json(
        f"https://api.github.com/repos/{repo}/actions/workflows/{workflow_id}/runs?per_page=1",
        headers,
    )
    if payload is None:
        return None
    runs = payload.get("workflow_runs") or []
    return runs[0] if runs else None


class DocsSwitcherParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_switcher = False
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag == "script" and dict(attrs).get("id") == "fern-shared-island-data":
            self.in_switcher = True

    def handle_data(self, data):
        if self.in_switcher:
            self.parts.append(data)

    def handle_endtag(self, tag):
        if tag == "script":
            self.in_switcher = False


def parse_docs_switcher(html: str, url: str) -> tuple[list[dict], dict[str, str]]:
    parser = DocsSwitcherParser()
    parser.feed(html)
    versions = json.loads("".join(parser.parts))["versionSwitcher"]["versions"]
    expected = urlparse(url).path.removeprefix("/openshell/latest/").strip("/")
    options, pages = [], {"latest": url}
    for version in versions:
        title, slug = version.get("title", ""), version.get("slug", "")
        if version.get("hidden"):
            continue
        if version.get("default"):
            if not re.fullmatch(r"Latest \(v\d+\.\d+\.\d+\)", title):
                raise ValueError("Unrecognized NVIDIA latest version")
            options.append({"id": "latest", "label": "Latest"})
            continue
        version_id = "dev" if title == "Dev" else title
        if not re.fullmatch(r"dev|v\d+\.\d+\.\d+", version_id):
            continue
        options.append({"id": version_id, "label": title})
        # NVIDIA may fall back to a different page when this page is absent.
        if slug == f"openshell/{version_id}/{expected}":
            pages[version_id] = "https://docs.nvidia.com/" + slug
    if not any(option["id"] == "latest" for option in options):
        raise ValueError("NVIDIA latest version is missing")
    return options, pages


def fetch_docs_versions(docs: list[dict]) -> dict | None:
    prefix = "https://docs.nvidia.com/openshell/latest/"
    urls = [doc["url"] for doc in docs if doc.get("url", "").startswith(prefix)]
    if not urls:
        return None
    page_urls = [url for url in urls if url != prefix] or [prefix]
    def fetch_page(url):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(request, timeout=20) as response:
                return parse_docs_switcher(response.read().decode("utf-8"), url)
        except (OSError, http.client.HTTPException, ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
            print(f"NVIDIA docs version metadata unavailable for {url}: {type(exc).__name__}", file=sys.stderr)
            return None

    with ThreadPoolExecutor(max_workers=4) as executor:
        fetched = list(executor.map(fetch_page, page_urls))
    successful = [(url, result) for url, result in zip(page_urls, fetched) if result is not None]
    if not successful and prefix not in page_urls:
        root = fetch_page(prefix)
        if root is not None:
            successful = [(prefix, root)]
    if not successful:
        return None
    versions = []
    seen_versions = set()
    for _, (options, _) in successful:
        for option in options:
            if option["id"] not in seen_versions:
                seen_versions.add(option["id"])
                versions.append(option)
    pages = {url: result[1] for url, result in successful}
    if prefix in urls:
        pages[prefix] = {v["id"]: f"https://docs.nvidia.com/openshell/{v['id']}/" for v in versions}
    return {"versions": versions, "pages": pages}


def collect(catalog: dict) -> dict:
    headers = github_headers()
    runs_by_key: dict[tuple[str, str], dict | None] = {}
    workflow_indexes: dict[str, dict[str, dict]] = {}
    releases_by_repo: dict[str, list[dict]] = {}

    pins_by_repo = {}
    for product in catalog["products"]:
        for image in product.get("images") or []:
            pins_by_repo.setdefault(image["repository"], set()).add(image.get("pullTag") or "odh-stable")
    repositories = sorted(pins_by_repo)
    with ThreadPoolExecutor(max_workers=4) as executor:
        pins = (tuple(sorted(pins_by_repo[repo])) for repo in repositories)
        listings = dict(zip(repositories, executor.map(fetch_image_tags, repositories, pins)))

    for product in catalog["products"]:
        for workflow in product.get("workflows") or []:
            repo = workflow["repo"]
            if repo not in workflow_indexes:
                workflow_indexes[repo] = fetch_workflow_index(repo, headers)
            match = workflow_indexes[repo].get(workflow["name"])
            if match is None:
                runs_by_key[(repo, workflow["name"])] = None
                continue
            runs_by_key[(repo, workflow["name"])] = fetch_latest_run(repo, match["id"], headers)
        release_repo = product.get("releaseRepo")
        if release_repo and release_repo not in releases_by_repo:
            releases_by_repo[release_repo] = fetch_releases(release_repo, headers)

    generated_at = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    status = build_status(
        catalog,
        {repo: listing.tags for repo, listing in listings.items()},
        runs_by_key,
        releases_by_repo,
        generated_at,
        failed_lookups_by_repo={repo: listing.failed_lookups for repo, listing in listings.items()},
    )
    for source, product in zip(catalog["products"], status["products"]):
        product["docsVersions"] = fetch_docs_versions(source.get("docs") or [])
        for image, observed in zip(source.get("images") or [], product["images"]):
            check_repo = image.get("konfluxCheckRepo")
            digest = (observed.get("pull") or {}).get("digest")
            if check_repo and digest:
                build = fetch_konflux_build(image["repository"], digest, check_repo, headers)
                if build and image.get("konfluxPushCheck"):
                    build.update(fetch_main_freshness(check_repo, build["revision"], image["konfluxPushCheck"], headers))
                observed["konfluxBuild"] = build
    return status


def main() -> int:
    catalog = load_catalog(CATALOG_PATH)
    status = collect(catalog)
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT_PATH.write_text(json.dumps(status, indent=2) + "\n", encoding="utf-8")
    image_count = sum(len(product["images"]) for product in status["products"])
    workflow_count = sum(len(product["workflows"]) for product in status["products"])
    print(
        f"Wrote {OUTPUT_PATH.relative_to(ROOT)} "
        f"({len(status['products'])} products, {image_count} images, {workflow_count} workflows)"
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (RuntimeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
