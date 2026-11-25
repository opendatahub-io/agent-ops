import base64
import json
import sys
import http.client
import io
import gzip
import tempfile
import urllib.error
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import sync

from sync import (  # noqa: E402
    build_status,
    collect,
    correlate_releases,
    fetch_releases,
    fetch_version_tag,
    is_detail_tag,
    is_noise_tag,
    select_build_tags,
    select_channels,
    load_catalog,
    CATALOG_PATH,
)


class ReviewRobustnessTest(unittest.TestCase):
    def test_token_lookup_timeout_is_bounded_and_reports_anonymous_fallback(self):
        with (
            patch.dict("os.environ", {}, clear=True),
            patch("sync.subprocess.run", side_effect=sync.subprocess.TimeoutExpired("gh", 5)) as run,
            patch("sys.stderr", new_callable=io.StringIO) as stderr,
        ):
            self.assertIsNone(sync.github_token())
        self.assertEqual(run.call_args.kwargs["timeout"], 5)
        self.assertIn("GITHUB_TOKEN_LOOKUP_TIMEOUT", stderr.getvalue())
        self.assertIn("anonymous_public_reads", stderr.getvalue())

    def test_quay_repository_validation_preserves_nested_names(self):
        self.assertEqual(sync.registry_url("quay.io/aipcc/base-images/agentic/oce-runtime"),
                         "https://quay.io/repository/aipcc/base-images/agentic/oce-runtime")
        for value in [None, "broken", "quay.io/namespace/", "quay.io//image", "https://quay.io/ns/image", "quay.io/ns/image?tag=latest"]:
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "Invalid Quay repository"):
                sync.registry_url(value)

    def test_invalid_catalog_fails_before_network_reads_or_snapshot_replacement(self):
        with tempfile.TemporaryDirectory() as directory:
            catalog = Path(directory) / "products.json"
            output = Path(directory) / "status.json"
            catalog.write_text('{"products":[{"key":"bad","images":[{"repository":"broken"}]}]}')
            output.write_text("previous snapshot")
            with patch("sync.CATALOG_PATH", catalog), patch("sync.OUTPUT_PATH", output), patch("sync.fetch_json") as fetch:
                with self.assertRaisesRegex(ValueError, "Invalid Quay repository"):
                    sync.main()
                fetch.assert_not_called()
            self.assertEqual(output.read_text(), "previous snapshot")

    def test_parallel_release_checks_preserve_order_and_isolate_failures(self):
        release = {"tag": "v0.1.8-rhaiv.2", "upstreamVersion": "0.1.8", "rhaivNumber": 2}
        images = [{"name": name, "repository": f"quay.io/ns/{name}", "release": True} for name in ["gateway", "cli"]]
        with patch("sync.fetch_version_tag", side_effect=lambda repo, tag: {"manifest_digest": repo}):
            result = correlate_releases([release], images, {})[0]
        self.assertEqual([image["name"] for image in result["components"]], ["gateway", "cli"])
        images.append({"name": "sandbox", "repository": "quay.io/ns/sandbox", "release": True})

        def lookup(repository, tag):
            if repository.endswith("/gateway"):
                raise RuntimeError("registry unavailable")
            return {"manifest_digest": "sha256:" + "c" * 64} if repository.endswith("/cli") else None

        with patch("sync.fetch_version_tag", side_effect=lookup):
            result = correlate_releases([release], images, {})[0]
        self.assertEqual([component["found"] for component in result["components"]], [None, True, False])
        self.assertEqual(result["components"][1]["digest"], "sha256:" + "c" * 64)
        self.assertFalse(result["allBuilt"])


class DocsVersionTest(unittest.TestCase):
    def test_versions_from_all_successful_pages_are_offered_once(self):
        root = "https://docs.nvidia.com/openshell/latest/"
        first, second = root + "first", root + "second"
        def fetch(request, timeout):
            versions = [{"title": "Latest (v1.0.0)", "default": True}]
            if request.full_url == second:
                versions += [{"title": "v0.9.0", "slug": "openshell/v0.9.0/second"}]
            payload = json.dumps({"versionSwitcher": {"versions": versions}})
            return io.BytesIO(f'<script id="fern-shared-island-data">{payload}</script>'.encode())
        with patch("sync.urllib.request.urlopen", side_effect=fetch):
            result = sync.fetch_docs_versions([{"url": first}, {"url": second}, {"url": root}])
        self.assertEqual(result["versions"], [{"id": "latest", "label": "Latest"}, {"id": "v0.9.0", "label": "v0.9.0"}])
        self.assertEqual(result["pages"][second]["v0.9.0"], "https://docs.nvidia.com/openshell/v0.9.0/second")
        self.assertEqual(result["pages"][root]["v0.9.0"], "https://docs.nvidia.com/openshell/v0.9.0/")

    def test_failed_page_does_not_discard_successful_version_metadata(self):
        root = "https://docs.nvidia.com/openshell/latest/"
        good, missing = root + "about/architecture", root + "missing"
        html = b'<script id="fern-shared-island-data">{"versionSwitcher":{"versions":[{"title":"Latest (v0.1.10)","default":true}]}}</script>'

        def fetch(request, timeout):
            if request.full_url == missing:
                error = urllib.error.HTTPError(missing, 404, "Not found", {}, io.BytesIO())
                error.close()
                raise error
            return io.BytesIO(html)

        with patch("sync.urllib.request.urlopen", side_effect=fetch):
            result = sync.fetch_docs_versions([{"url": missing}, {"url": good}, {"url": root}])
        self.assertEqual(result["versions"], [{"id": "latest", "label": "Latest"}])
        self.assertEqual(result["pages"][good]["latest"], good)
        self.assertEqual(result["pages"][root]["latest"], root)
        self.assertNotIn(missing, result["pages"])

    def test_root_only_fetches_version_metadata(self):
        root = "https://docs.nvidia.com/openshell/latest/"
        html = b'<script id="fern-shared-island-data">{"versionSwitcher":{"versions":[{"title":"Latest (v0.1.10)","default":true}]}}</script>'
        with patch("sync.urllib.request.urlopen", return_value=io.BytesIO(html)) as request:
            result = sync.fetch_docs_versions([{"url": root}])
        self.assertEqual(request.call_args.args[0].full_url, root)
        self.assertEqual(result["versions"][0]["label"], "Latest")

    def test_root_fallback_keeps_failed_articles_unverified(self):
        root = "https://docs.nvidia.com/openshell/latest/"
        article = root + "missing"
        html = b'<script id="fern-shared-island-data">{"versionSwitcher":{"versions":[{"title":"Latest (v1.0.0)","default":true},{"title":"v0.9.0","slug":"openshell/v0.9.0/"}]}}</script>'

        def fetch(request, timeout):
            if request.full_url == article:
                raise OSError("unavailable")
            return io.BytesIO(html)

        with patch("sync.urllib.request.urlopen", side_effect=fetch):
            result = sync.fetch_docs_versions([{"url": article}, {"url": root}])
        self.assertEqual([v["id"] for v in result["versions"]], ["latest", "v0.9.0"])
        self.assertNotIn(article, result["pages"])
        self.assertIn(root, result["pages"])

    def test_interrupted_docs_fetch_is_optional(self):
        url = "https://docs.nvidia.com/openshell/latest/about/architecture"
        with patch("sync.urllib.request.urlopen", side_effect=http.client.IncompleteRead(b"partial", 10)):
            self.assertIsNone(sync.fetch_docs_versions([{"url": url}]))

    def test_malformed_docs_and_http_errors_are_optional(self):
        url = "https://docs.nvidia.com/openshell/latest/"
        html = b'<script id="fern-shared-island-data">{"versionSwitcher":{"versions":[null]}}</script>'
        with patch("sync.urllib.request.urlopen", return_value=io.BytesIO(html)):
            self.assertIsNone(sync.fetch_docs_versions([{"url": url}]))
        with patch("sync.urllib.request.urlopen", side_effect=http.client.BadStatusLine("bad")):
            self.assertIsNone(sync.fetch_docs_versions([{"url": url}]))

    def test_switcher_uses_published_versions_and_rejects_fallback_pages(self):
        html = """<script id="fern-shared-island-data" type="application/json">
        {"versionSwitcher":{"versions":[
          {"title":"Latest (v0.1.10)","default":true},
          {"title":"Dev","slug":"openshell/dev/about/architecture"},
          {"title":"v0.0.116","slug":"openshell/v0.0.116/about/overview"}
        ]}}</script>"""
        url = "https://docs.nvidia.com/openshell/latest/about/architecture"
        versions, pages = sync.parse_docs_switcher(html, url)
        self.assertEqual(versions[0], {"id": "latest", "label": "Latest"})
        self.assertEqual(pages["dev"], "https://docs.nvidia.com/openshell/dev/about/architecture")
        self.assertNotIn("v0.0.116", pages)


class KonfluxBuildTest(unittest.TestCase):
    def test_invalid_digests_are_not_published_or_enriched(self):
        image = {"name": "E2E", "repository": "quay.io/example/image", "konfluxCheckRepo": "example/repo"}
        for invalid in [123, ["bad"], "sha256:bad\ncommand"]:
            with self.subTest(invalid=invalid), patch("sync.fetch_json") as fetch:
                summary = sync.summarize_image(image, [{"name": "odh-stable", "manifest_digest": invalid},
                                                        {"name": "build", "manifest_digest": invalid}])
                self.assertIsNone(summary["pull"]["digest"])
                self.assertIsNone(summary["builds"][0]["digest"])
                self.assertIsNone(sync.fetch_konflux_build(image["repository"], invalid, "example/repo", {}))
                fetch.assert_not_called()
        valid = "sha256:" + "a" * 64
        self.assertEqual(sync.public_tag({"manifest_digest": valid})["digest"], valid)

    def test_invalid_e2e_digest_does_not_block_snapshot(self):
        repository = "quay.io/example/image"
        image = {"name": "E2E", "repository": repository, "konfluxCheckRepo": "example/repo", "release": True}
        catalog = {"products": [{"key": "test", "name": "Test", "images": [image], "releaseRepo": "example/repo"}]}
        release = {"tag": "v1.0.0-rhaiv.1", "upstreamVersion": "1.0.0", "rhaivNumber": 1}
        with (patch("sync.github_headers", return_value={}),
              patch("sync.fetch_image_tags", return_value=sync.ImageTagListing([{"name": "odh-stable", "manifest_digest": 123}], set())),
              patch("sync.fetch_releases", return_value=[release]),
              patch("sync.fetch_version_tag", return_value={"manifest_digest": 123}),
              patch("sync.fetch_konflux_build") as build):
            product = sync.collect(catalog)["products"][0]
        self.assertIsNone(product["images"][0]["pull"]["digest"])
        self.assertIsNone(product["releases"][0]["components"][0]["digest"])
        build.assert_not_called()

    def test_malformed_check_response_does_not_stop_later_candidates(self):
        digest, revision = "sha256:" + "a" * 64, "b" * 40
        layers = {"layers": [{"mediaType": "application/vnd.dsse.envelope.v1+json", "digest": "sha256:" + c * 64} for c in "cd"]}
        envelope = {"payload": base64.b64encode(b"{}").decode()}
        check = {"app": {"slug": "red-hat-konflux"}, "head_sha": revision, "details_url": "https://example.org/run"}
        for invalid in [["bad"], {"app": ["bad"]}]:
            with (
                self.subTest(invalid=invalid),
                patch("sync.fetch_json", side_effect=[{"token": "public"}, layers, envelope, invalid, envelope, check]),
                patch("sync.konflux_check_reference", return_value=("123", revision, "https://example.org/run")),
            ):
                result = sync.fetch_konflux_build("quay.io/example/image", digest, "example/repo", {})
            self.assertEqual(result["revision"], revision)

    def test_failed_check_lookup_continues_to_next_layer(self):
        digest = "sha256:" + "a" * 64
        revision = "b" * 40
        layers = {"layers": [{"mediaType": "application/vnd.dsse.envelope.v1+json", "digest": "sha256:" + c * 64} for c in "cd"]}
        envelope = {"payload": base64.b64encode(b"{}").decode()}
        check = {"app": {"slug": "red-hat-konflux"}, "head_sha": revision, "details_url": "https://example.org/run"}
        for failure in [RuntimeError("503"), ValueError("invalid JSON")]:
            with (self.subTest(failure=failure),
                  patch("sync.fetch_json", side_effect=[{"token": "public"}, layers, envelope, failure, envelope, check]),
                  patch("sync.konflux_check_reference", return_value=("123", revision, "https://example.org/run"))):
                result = sync.fetch_konflux_build("quay.io/example/image", digest, "example/repo", {})
            self.assertEqual(result["revision"], revision)

    def test_check_requires_an_exact_attested_digest_and_konflux_check(self):
        repository = "quay.io/opendatahub/odh-openshell-e2e"
        repo = "opendatahub-io/openshell"
        digest = "sha256:" + "a" * 64
        revision = "b" * 40
        run_url = "https://konflux.example/pipelinerun/build"
        manifest = {"layers": [{"mediaType": "application/vnd.dsse.envelope.v1+json", "digest": "sha256:" + "d" * 64}]}

        for subject_digest, app, expected in [
            ("a" * 64, "red-hat-konflux", True),
            ("b" * 64, "red-hat-konflux", False),
            ("a" * 64, "github-actions", False),
        ]:
            with self.subTest(subject_digest=subject_digest, app=app):
                statement = {
                    "predicateType": "https://slsa.dev/provenance/v0.2",
                    "subject": [{"name": repository, "digest": {"sha256": subject_digest}}],
                    "predicate": {
                        "buildType": "tekton.dev/v1/PipelineRun",
                        "invocation": {
                            "parameters": {"git-url": f"https://github.com/{repo}", "revision": revision},
                            "environment": {"annotations": {
                                "pipelinesascode.tekton.dev/check-run-id": "123",
                                "pipelinesascode.tekton.dev/log-url": run_url,
                            }},
                        },
                    },
                }
                envelope = {"payload": base64.b64encode(json.dumps(statement).encode()).decode()}
                check = {
                    "app": {"slug": app}, "head_sha": revision, "details_url": run_url,
                    "status": "completed", "conclusion": "success",
                }
                invalid_envelopes = [
                    RuntimeError("registry unavailable"),
                    {"payload": "%%%"},
                    {"payload": base64.b64encode(b"{").decode()},
                    {"payload": base64.b64encode(b"[]").decode()},
                    {"payload": base64.b64encode(b'{"predicateType":"https://slsa.dev/provenance/v0.2","subject":[null]}').decode()},
                ]
                invalid_layers = [
                    {**manifest["layers"][0], "digest": "sha256:" + digit * 64}
                    for digit in "01234"
                ]
                layers = {"layers": invalid_layers + manifest["layers"]}
                responses = [{"token": "public"}, layers, *invalid_envelopes, envelope, check]
                with patch("sync.fetch_json", side_effect=responses) as fetch:
                    result = sync.fetch_konflux_build(repository, digest, repo, {})
                if expected:
                    self.assertEqual(result, {
                        "digest": digest, "url": f"https://github.com/{repo}/runs/123",
                        "revision": revision, "commitUrl": f"https://github.com/{repo}/commit/{revision}",
                    })
                else:
                    self.assertIsNone(result)
                checked = subject_digest == digest.removeprefix("sha256:")
                self.assertEqual(fetch.call_count, len(responses) if checked else len(responses) - 1)

    def test_freshness_is_current_only_when_main_matches(self):
        repo, revision, name = "example/openshell", "b" * 40, "E2E push"
        for comparison, expected in [
            ({"status": "identical", "behind_by": 0}, {"commitsBehind": 0}),
            ({"status": "diverged", "behind_by": 2}, {}),
            (None, {}),
            (RuntimeError("GitHub unavailable"), {}),
            (http.client.BadStatusLine("bad status"), {}),
        ]:
            with self.subTest(comparison=comparison), patch("sync.fetch_json", side_effect=[comparison]) as fetch:
                self.assertEqual(sync.fetch_main_freshness(repo, revision, name, {}), expected)
                fetch.assert_called_once_with(
                    f"https://api.github.com/repos/{repo}/compare/main...{revision}?per_page=1", {},
                )

    def test_lag_uses_main_head_and_exact_konflux_check(self):
        repo, revision, name = "example/openshell", "b" * 40, "E2E push"
        head = "c" * 40
        comparison = {"status": "behind", "behind_by": 2, "base_commit": {"sha": head}}
        check = {
            "id": 123, "name": name, "app": {"slug": "red-hat-konflux"}, "head_sha": head,
        }
        for status, conclusion, state in [
            ("queued", None, "queued"),
            ("in_progress", None, "in_progress"),
            ("completed", "failure", "failed"),
            ("completed", "success", None),
        ]:
            with self.subTest(status=status, conclusion=conclusion):
                unrelated = dict(check, id=456, name="Another image", status="completed", conclusion="failure")
                checks = {"check_runs": [unrelated, dict(check, status=status, conclusion=conclusion)]}
                with patch("sync.fetch_json", side_effect=[comparison, checks]) as fetch:
                    result = sync.fetch_main_freshness(repo, revision, name, {})
                expected = {"commitsBehind": 2}
                if state:
                    expected["mainBuild"] = {"state": state, "url": f"https://github.com/{repo}/runs/123"}
                self.assertEqual(result, expected)
                self.assertIn(f"/commits/{head}/check-runs?", fetch.call_args.args[0])
        with patch("sync.fetch_json", side_effect=[comparison, RuntimeError("GitHub unavailable")]):
            self.assertEqual(sync.fetch_main_freshness(repo, revision, name, {}), {"commitsBehind": 2})
        with patch("sync.fetch_json", side_effect=[comparison, http.client.BadStatusLine("bad status")]):
            self.assertEqual(sync.fetch_main_freshness(repo, revision, name, {}), {"commitsBehind": 2})
        checks = {"check_runs": [None, {"name": name, "app": "bad"}, dict(check, status="queued")]}
        with patch("sync.fetch_json", side_effect=[comparison, checks]):
            self.assertEqual(sync.fetch_main_freshness(repo, revision, name, {}), {
                "commitsBehind": 2, "mainBuild": {"state": "queued", "url": f"https://github.com/{repo}/runs/123"},
            })

    def test_konflux_protocol_failure_is_optional(self):
        with patch("sync.fetch_json", side_effect=http.client.BadStatusLine("bad status")):
            self.assertIsNone(sync.fetch_konflux_build("quay.io/example/image", "sha256:" + "a" * 64, "example/repo", {}))


class TransportFailureTest(unittest.TestCase):
    def test_wrapped_connection_timeout_retries_then_recovers(self):
        timeout = urllib.error.URLError(TimeoutError("connection timed out"))
        response = io.BytesIO(b'{"tags": []}')
        response.headers = {}
        with (
            patch("sync.urllib.request.urlopen", side_effect=[timeout, response]) as request,
            patch("sync.time.sleep"),
            patch("sys.stderr", new_callable=io.StringIO) as diagnostic,
        ):
            self.assertEqual(sync.fetch_json("https://example.org/tags"), {"tags": []})
        self.assertEqual(request.call_count, 2)
        self.assertIn("SOURCE_TRANSPORT_INTERRUPTED", diagnostic.getvalue())

    def test_non_timeout_url_errors_do_not_retry(self):
        failure = urllib.error.URLError("DNS lookup failed")
        with patch("sync.urllib.request.urlopen", side_effect=failure) as request:
            with self.assertRaisesRegex(RuntimeError, "DNS lookup failed") as caught:
                sync.fetch_json("https://example.org/tags")
        self.assertIs(caught.exception.__cause__, failure)
        self.assertEqual(request.call_count, 1)

    def test_gzip_response_is_requested_and_decoded(self):
        response = io.BytesIO(gzip.compress(b'{"tags": [{"name": "odh-stable"}]}'))
        response.headers = {"Content-Encoding": "gzip"}
        with patch("sync.urllib.request.urlopen", return_value=response) as request:
            self.assertEqual(sync.fetch_json("https://example.org/tags"), {"tags": [{"name": "odh-stable"}]})
        self.assertEqual(request.call_args.args[0].get_header("Accept-encoding"), "gzip")

    def test_truncated_gzip_response_recovers_with_a_fresh_request(self):
        payload = gzip.compress(b'{"tags": []}')
        partial = io.BytesIO(payload[:-5])
        partial.headers = {"Content-Encoding": "gzip"}
        complete = io.BytesIO(payload)
        complete.headers = {"Content-Encoding": "gzip"}
        with (
            patch("sync.urllib.request.urlopen", side_effect=[partial, complete]) as request,
            patch("sync.time.sleep"),
            patch("sys.stderr", new_callable=io.StringIO) as diagnostic,
        ):
            self.assertEqual(sync.fetch_json("https://example.org/tags"), {"tags": []})
        self.assertEqual(request.call_count, 2)
        self.assertIn('"cause": "EOFError"', diagnostic.getvalue())

    def test_persistent_truncated_gzip_preserves_previous_snapshot(self):
        responses = []
        for _ in range(3):
            response = io.BytesIO(gzip.compress(b'{"tags": []}')[:-5])
            response.headers = {"Content-Encoding": "gzip"}
            responses.append(response)
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "status.json"
            output.write_text('{"previous": true}')
            with (
                patch.object(sync, "OUTPUT_PATH", output),
                patch("sync.load_catalog", return_value={"products": [{"key": "test", "images": [{"repository": "quay.io/example/image"}]}]}),
                patch("sync.urllib.request.urlopen", side_effect=responses) as request,
                patch("sync.time.sleep"),
                patch("sys.stderr", new_callable=io.StringIO) as diagnostic,
            ):
                with self.assertRaisesRegex(RuntimeError, "after 3 attempts") as caught:
                    sync.main()
            self.assertIsInstance(caught.exception.__cause__, EOFError)
            self.assertEqual(request.call_count, 3)
            self.assertEqual(output.read_text(), '{"previous": true}')
            self.assertEqual(diagnostic.getvalue().count("SOURCE_TRANSPORT_INTERRUPTED"), 3)

    def test_truncated_response_recovers_with_a_fresh_request(self):
        partial = http.client.IncompleteRead(b'{"tags":', 30)
        response = io.BytesIO(b'{"tags": []}')
        response.headers = {}
        with (
            patch("sync.urllib.request.urlopen", side_effect=[partial, response]) as request,
            patch("sync.time.sleep"),
            patch("sys.stderr", new_callable=io.StringIO) as diagnostic,
        ):
            self.assertEqual(sync.fetch_json("https://example.org/tags"), {"tags": []})
        self.assertEqual(request.call_count, 2)
        self.assertIn("SOURCE_TRANSPORT_INTERRUPTED", diagnostic.getvalue())

    def test_persistent_truncation_preserves_previous_snapshot(self):
        partial = http.client.IncompleteRead(b"partial", 30)
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "status.json"
            output.write_text('{"previous": true}')
            with (
                patch.object(sync, "OUTPUT_PATH", output),
                patch("sync.load_catalog", return_value={"products": [{"key": "test", "images": [{"repository": "quay.io/example/image"}]}]}),
                patch("sync.urllib.request.urlopen", side_effect=partial) as request,
                patch("sync.time.sleep"),
                patch("sys.stderr", new_callable=io.StringIO) as diagnostic,
            ):
                with self.assertRaisesRegex(RuntimeError, "after 3 attempts") as caught:
                    sync.main()
            self.assertIs(caught.exception.__cause__, partial)
            self.assertEqual(request.call_count, 3)
            self.assertEqual(output.read_text(), '{"previous": true}')
            self.assertEqual(diagnostic.getvalue().count("SOURCE_TRANSPORT_INTERRUPTED"), 3)

    def test_image_pages_are_combined_and_channel_queries_are_active_only(self):
        def fetch(url):
            if "specificTag=" in url:
                self.assertIn("limit=1&onlyActiveTags=true", url)
                return {"tags": []}
            if "page=1&" in url:
                return {"tags": [{"name": "build-a"}], "has_additional": True}
            self.assertIn("page=2&", url)
            return {"tags": [{"name": "build-b"}], "has_additional": False}
        with patch("sync.fetch_json", side_effect=fetch):
            tags = sync.fetch_image_tags("quay.io/opendatahub/example").tags
        self.assertEqual([tag["name"] for tag in tags], ["build-a", "build-b"])

    def test_pinned_tag_is_fetched_even_when_not_in_listing(self):
        def fetch(url):
            if "specificTag=1.2.3" in url:
                return {"tags": [{"name": "1.2.3", "manifest_digest": "sha256:" + "a" * 64}]}
            return {"tags": [], "has_additional": False}
        with patch("sync.fetch_json", side_effect=fetch):
            tags = sync.fetch_image_tags("quay.io/example/image", ("1.2.3",)).tags
        self.assertEqual(sync.summarize_image({"name": "Example", "repository": "quay.io/example/image", "pullTag": "1.2.3"}, tags)["pull"]["digest"], "sha256:" + "a" * 64)

    def test_exact_tag_replaces_listing_only_when_as_new_or_newer(self):
        image = {"name": "Example", "repository": "quay.io/example/image", "pullTag": "1.2.3"}
        exact_digest, listed_digest = "sha256:" + "a" * 64, "sha256:" + "b" * 64
        exact = {"name": "1.2.3", "manifest_digest": exact_digest,
                 "last_modified": "Wed, 02 Dec 2026 09:45:01 GMT"}
        for second, digest in [(0, exact_digest), (1, exact_digest), (2, listed_digest)]:
            with self.subTest(listing_second=second):
                listed = {**exact, "manifest_digest": listed_digest,
                          "last_modified": f"Wed, 02 Dec 2026 09:45:0{second} GMT"}

                def fetch(url):
                    if "specificTag=1.2.3" in url:
                        return {"tags": [exact]}
                    return {"tags": [] if "specificTag=" in url else [listed]}

                with patch("sync.fetch_json", side_effect=fetch):
                    tags = sync.fetch_image_tags(image["repository"], ("1.2.3",)).tags
                summary = sync.summarize_image(image, tags)
                self.assertEqual(summary["pull"]["digest"], digest)
                self.assertEqual([tag["digest"] for tag in summary["builds"]], [digest])

    def test_exact_empty_lookup_removes_prior_listing(self):
        def fetch(url):
            return {"tags": []} if "specificTag=" in url else {"tags": [{"name": "odh-stable"}]}
        with patch("sync.fetch_json", side_effect=fetch):
            listing = sync.fetch_image_tags("quay.io/example/image")
        self.assertFalse(any(tag["name"] == "odh-stable" for tag in listing.tags))

    def test_malformed_exact_lookup_preserves_listing_and_records_failure(self):
        for response in ({"tags": {}}, {}, None):
            def fetch(url):
                if "specificTag=odh-stable" in url:
                    return response
                return {"tags": []} if "specificTag=" in url else {"tags": [{"name": "odh-stable"}]}
            with self.subTest(response=response), patch("sync.fetch_json", side_effect=fetch):
                listing = sync.fetch_image_tags("quay.io/example/image")
            self.assertIn("odh-stable", listing.failed_lookups)
            self.assertTrue(any(tag["name"] == "odh-stable" for tag in listing.tags))

    def test_paging_resumes_when_reconciliation_removes_a_build(self):
        def fetch(url):
            if "specificTag=" in url:
                return {"tags": []}
            if "page=1&" in url:
                return {"tags": [{"name": "1.2.3", "manifest_digest": "sha256:" + "a" * 64}, *[
                    {"name": f"build-{i}", "manifest_digest": "sha256:" + str(i) * 64} for i in range(5)
                ]], "has_additional": True}
            return {"tags": [{"name": "1.2.3"}, {"name": "build-5", "manifest_digest": "sha256:" + "5" * 64}], "has_additional": False}
        with patch("sync.fetch_json", side_effect=fetch) as request:
            listing = sync.fetch_image_tags("quay.io/example/image", ("1.2.3",))
        self.assertEqual(len(select_build_tags(listing.tags)), 6)
        self.assertFalse(any(tag["name"] == "1.2.3" for tag in listing.tags))
        self.assertTrue(any("page=2&" in call.args[0] for call in request.call_args_list))

    def test_failed_exact_lookup_keeps_the_listing_and_other_status(self):
        repository = "quay.io/example/image"
        catalog = {"products": [{"key": "test", "name": "Test", "images": [
            {"name": "Unobserved", "repository": repository, "pullTag": "1.2.3"},
            {"name": "Listed", "repository": repository, "pullTag": "2.0.0"},
            {"name": "Absent", "repository": repository, "pullTag": "3.0.0"},
        ], "workflows": [{"repo": "example/source", "name": "CI"}]}]}

        def fetch(url):
            if "specificTag=1.2.3" in url or "specificTag=2.0.0" in url:
                raise RuntimeError("HTTP 503")
            if "specificTag=" in url:
                return {"tags": []}
            return {"tags": [{"name": "2.0.0", "manifest_digest": "sha256:" + "b" * 64}]}

        with (
            patch("sync.github_headers", return_value={}),
            patch("sync.fetch_workflow_index", return_value={"CI": {"id": 1}}),
            patch("sync.fetch_latest_run", return_value={"status": "completed"}),
            patch("sync.fetch_json", side_effect=fetch),
            patch("sys.stderr", new_callable=io.StringIO) as stderr,
        ):
            product = sync.collect(catalog)["products"][0]
        missing, listed, absent = product["images"]
        self.assertTrue(missing["pullLookupFailed"])
        self.assertFalse(missing["unavailable"])
        self.assertIsNone(missing["pull"])
        self.assertEqual(missing["builds"][0]["name"], "2.0.0")
        self.assertFalse(listed["pullLookupFailed"])
        self.assertEqual(listed["pull"]["digest"], "sha256:" + "b" * 64)
        self.assertFalse(absent["pullLookupFailed"])
        self.assertIsNone(absent["pull"])
        self.assertEqual(product["workflows"][0]["status"], "completed")
        self.assertIn(f"{repository}:1.2.3", stderr.getvalue())

    def test_unavailable_repository_does_not_stop_other_images(self):
        catalog = {"products": [{"key": "test", "name": "Test", "images": [
            {"name": "Missing", "repository": "quay.io/example/missing"},
            {"name": "Good", "repository": "quay.io/example/good"},
        ]}]}
        with patch("sync.github_headers", return_value={}), patch("sync.fetch_json", side_effect=lambda url: None if "/missing/" in url else {"tags": [], "has_additional": False}):
            images = sync.collect(catalog)["products"][0]["images"]
        self.assertTrue(images[0]["unavailable"])
        self.assertFalse(images[1]["unavailable"])

    def test_build_discovery_continues_beyond_a_hundred_noise_tags(self):
        pages = 0
        def fetch(url):
            nonlocal pages
            if "specificTag=" in url:
                return {"tags": []}
            pages += 1
            if pages <= 21:
                return {"tags": [{"name": f"sha256-noise-{pages}-{i}.sig"} for i in range(5)], "has_additional": True}
            return {"tags": [{"name": "commit-abc", "manifest_digest": "sha256:abc"}], "has_additional": False}
        with patch("sync.fetch_json", side_effect=fetch):
            tags = sync.fetch_image_tags("quay.io/example/image").tags
        self.assertEqual([tag["name"] for tag in select_build_tags(tags)], ["commit-abc"])
        self.assertEqual(pages, 22)


class TagSelectionTest(unittest.TestCase):
    def test_noise_tags_are_signatures_and_attestations(self):
        self.assertTrue(is_noise_tag("sha256-abc.att"))
        self.assertTrue(is_noise_tag("odh-pr-108.sig"))
        self.assertTrue(is_noise_tag("image.sbom"))
        self.assertFalse(is_noise_tag("odh-pr-108"))
        self.assertFalse(is_noise_tag("odh-pr"))

    def test_build_tags_keep_newest_unique_digests(self):
        tags = [
            {
                "name": "odh-pr-108",
                "manifest_digest": "sha256:aaa",
                "last_modified": "Wed, 28 Oct 2026 18:57:08 -0000",
            },
            {
                "name": "odh-pr",
                "manifest_digest": "sha256:aaa",
                "last_modified": "Wed, 28 Oct 2026 18:57:07 -0000",
            },
            {
                "name": "sha256-fff.sig",
                "manifest_digest": "sha256:bbb",
                "last_modified": "Wed, 28 Oct 2026 18:57:09 -0000",
            },
            {
                "name": "odh-pr-107",
                "manifest_digest": "sha256:ccc",
                "last_modified": "Wed, 28 Oct 2026 18:40:00 -0000",
            },
        ]
        chosen = select_build_tags(tags, limit=6)
        self.assertEqual([tag["name"] for tag in chosen], ["odh-pr-108", "odh-pr-107"])

    def test_detail_tags_are_hidden_behind_the_commit_tag(self):
        self.assertTrue(is_detail_tag("odh-pr-linux-m2xlarge-arm64"))
        self.assertTrue(is_detail_tag("odh-openshell-gateway-on-pull-request-mgv5t-build-images-1"))
        self.assertTrue(is_detail_tag("odh-pr.prefetch"))
        self.assertTrue(is_detail_tag("odh-pr.git"))
        tags = [
            {
                "name": "odh-pr",
                "manifest_digest": "sha256:aaa",
                "last_modified": "Wed, 28 Oct 2026 18:57:09 -0000",
            },
            {
                "name": "odh-pr-d943e91fd3996cf999da0ba8e5d2e2d64c213dfc",
                "manifest_digest": "sha256:aaa",
                "last_modified": "Wed, 28 Oct 2026 18:57:08 -0000",
            },
            {
                "name": "odh-pr-linux-m2xlarge-amd64",
                "manifest_digest": "sha256:bbb",
                "last_modified": "Wed, 28 Oct 2026 18:52:56 -0000",
            },
        ]
        chosen = select_build_tags(tags, limit=6)
        self.assertEqual(
            [tag["name"] for tag in chosen],
            ["odh-pr-d943e91fd3996cf999da0ba8e5d2e2d64c213dfc"],
        )

    def test_channels_keep_the_newest_pointer_for_each_name(self):
        tags = [
            {
                "name": "odh-pr",
                "manifest_digest": "sha256:old",
                "last_modified": "Wed, 28 Oct 2026 18:41:21 -0000",
            },
            {
                "name": "odh-pr",
                "manifest_digest": "sha256:new",
                "last_modified": "Wed, 28 Oct 2026 18:56:53 -0000",
            },
            {
                "name": "odh-pr-108",
                "manifest_digest": "sha256:new",
                "last_modified": "Wed, 28 Oct 2026 18:57:08 -0000",
            },
        ]
        channels = select_channels(tags)
        self.assertEqual(len(channels), 1)
        self.assertEqual(channels[0]["manifest_digest"], "sha256:new")


class StatusAssemblyTest(unittest.TestCase):
    def test_build_status_shapes_images_and_missing_workflows(self):
        catalog = {
            "products": [
                {
                    "key": "openshell",
                    "name": "OpenShell",
                    "summary": "Public images and tests.",
                    "source": "https://github.com/opendatahub-io/openshell",
                    "images": [
                        {
                            "name": "Gateway",
                            "repository": "quay.io/opendatahub/odh-openshell-gateway",
                        }
                    ],
                    "workflows": [
                        {"repo": "opendatahub-io/openshell", "name": "Kubernetes E2E Test"},
                        {"repo": "opendatahub-io/openshell", "name": "Missing Workflow"},
                    ],
                }
            ]
        }
        tags = [
            {
                "name": "odh-pr-108",
                "manifest_digest": "sha256:aaa",
                "last_modified": "Wed, 28 Oct 2026 18:57:08 -0000",
            }
        ]
        runs = {
            ("opendatahub-io/openshell", "Kubernetes E2E Test"): {
                "conclusion": "success",
                "status": "completed",
                "head_branch": "main",
                "head_sha": "abc123",
                "updated_at": "2026-10-28T18:26:23Z",
                "html_url": "https://github.com/opendatahub-io/openshell/actions/runs/1",
            },
            ("opendatahub-io/openshell", "Missing Workflow"): None,
        }
        status = build_status(
            catalog,
            {"quay.io/opendatahub/odh-openshell-gateway": tags},
            runs,
            {},
            "2026-10-28T19:00:00+00:00",
        )
        image = status["products"][0]["images"][0]
        self.assertEqual(image["builds"][0]["name"], "odh-pr-108")
        self.assertEqual(
            image["registryUrl"],
            "https://quay.io/repository/opendatahub/odh-openshell-gateway",
        )
        workflows = status["products"][0]["workflows"]
        self.assertEqual(workflows[0]["conclusion"], "success")
        self.assertEqual(workflows[0]["branch"], "main")
        self.assertEqual(workflows[1]["status"], "missing")
        self.assertEqual(image["pullTag"], "odh-stable")
        self.assertEqual(status["products"][0]["docs"], [])


class ReleaseDiscoveryTest(unittest.TestCase):
    @patch("sync.fetch_json")
    def test_release_versions_sort_numerically_and_exclude_non_release_tags(self, fetch):
        fetch.return_value = [
            {"name": name, "commit": {"sha": name}}
            for name in [
                "v0.1.9-rhaiv.9", "v0.1.10-rhaiv.2", "v0.1.10-rhaiv.10",
                "v0.2.0-rhaiv.0", "v0.1.7", "v0.1.10-rhaiv.11.prefetch",
            ]
        ]
        releases = fetch_releases("opendatahub-io/openshell", {})
        self.assertEqual(
            [release["tag"] for release in releases],
            ["v0.2.0-rhaiv.0", "v0.1.10-rhaiv.10", "v0.1.10-rhaiv.2", "v0.1.9-rhaiv.9"],
        )

    @patch("sync.fetch_json")
    def test_release_discovery_continues_past_a_page_of_unrelated_tags(self, fetch):
        fetch.side_effect = [
            [{"name": f"unrelated-{i}"} for i in range(100)],
            [{"name": "v0.1.6-rhaiv.4", "commit": {"sha": "midstream"}}],
        ]
        releases = fetch_releases("opendatahub-io/openshell", {})
        self.assertEqual(releases[0]["tag"], "v0.1.6-rhaiv.4")
        self.assertIn("page=2", fetch.call_args.args[0])

    @patch("sync.fetch_json", return_value=None)
    def test_missing_release_repository_is_an_error(self, fetch):
        with self.assertRaisesRegex(RuntimeError, "release repository not found"):
            fetch_releases("opendatahub-io/missing", {})

    @patch("sync.fetch_json")
    def test_version_lookup_requires_an_exact_active_tag(self, fetch):
        fetch.return_value = {"tags": [{"name": "odh-stable"}]}
        self.assertIsNone(fetch_version_tag("quay.io/opendatahub/gateway", "v0.1.7-rhaiv.0"))
        self.assertIn("onlyActiveTags=true", fetch.call_args.args[0])

    @patch("sync.fetch_version_tag")
    def test_correlates_older_release_tags_for_the_core_image_picker(self, fetch):
        releases = [
            {"tag": f"v0.1.{version}-rhaiv.0", "upstreamVersion": f"0.1.{version}", "rhaivNumber": 0}
            for version in range(25, 0, -1)
        ]
        images = [{"name": "Gateway", "repository": "quay.io/opendatahub/gateway", "release": True}]
        fetch.return_value = {"manifest_digest": "sha256:gateway"}
        result = correlate_releases(releases, images, {})
        self.assertEqual([release["tag"] for release in result], [release["tag"] for release in releases[:24]])

    @patch("sync.fetch_version_tag")
    def test_partial_release_and_empty_component_list_are_not_all_built(self, fetch):
        release = {"tag": "v0.1.6-rhaiv.4", "upstreamVersion": "0.1.6", "rhaivNumber": 4}
        images = [
            {"name": "Gateway", "repository": "quay.io/opendatahub/gateway", "release": True},
            {"name": "CLI", "repository": "quay.io/opendatahub/cli", "release": True},
        ]
        fetch.side_effect = [{"manifest_digest": "sha256:gateway"}, None]
        result = correlate_releases([release], images, {})[0]
        self.assertFalse(result["allBuilt"])
        self.assertTrue(result["components"][0]["found"])
        self.assertFalse(result["components"][1]["found"])
        self.assertFalse(correlate_releases([release], [], {})[0]["allBuilt"])

    def test_openshell_catalog_discovers_public_images_from_midstream(self):
        catalog = load_catalog(CATALOG_PATH)
        release = {"tag": "v0.1.6-rhaiv.4", "upstreamVersion": "0.1.6", "rhaivNumber": 4}
        with (
            patch("sync.github_headers", return_value={}),
            patch("sync.fetch_docs_versions", return_value=None),
            patch("sync.fetch_image_tags", return_value=sync.ImageTagListing([], set())),
            patch("sync.fetch_workflow_index", return_value={}),
            patch("sync.fetch_releases", side_effect=lambda repo, headers: [release] if repo == "opendatahub-io/openshell" else []),
            patch("sync.fetch_version_tag", return_value={"manifest_digest": "sha256:built"}),
        ):
            product = collect(catalog)["products"][0]
        self.assertEqual(product["releases"][0]["tag"], "v0.1.6-rhaiv.4")
        self.assertTrue(product["releases"][0]["allBuilt"])


if __name__ == "__main__":
    unittest.main()
