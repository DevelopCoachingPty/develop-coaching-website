#!/usr/bin/env python3
"""Which site pages must never be indexed, searched or linked to.

One list and a few checks shared by the sitemap generator, the search index
builder and the article linker, so retiring a page in one place keeps it out
of all three.

    from site_indexability import EXCLUDED_PATHS, Indexability
"""
import json
import re
from pathlib import Path


# Pages that are deliberately kept noindex or served only as redirects.
# Match full paths so a valid page such as /testimonial/ is never mistaken for
# a test page by a broad prefix check.
EXCLUDED_PATHS = {
    "/trade-to-company/",
    "/trades-pipeline-diagnostic/",
    "/how-to-use-social-media-for-construction-business/",
    "/blog_2/",
    "/contact-2/",
    "/annual-growth-calculator/",
    "/how-we-work/",
    "/5-profit-leaks-bonus/",
    "/the-build-and-scale-summit-2025/",
    "/build-your-future-event-page/",
    "/5-steps-to-5-million-2/",
    "/5-steps-to-5-million-in-2024-vip/",
    "/upgradelondonvip/",
    "/the-perfect-project/",
    "/the-5m-builder-game-plan-workshop/",
    "/valy-testimonial/",
    "/mike-and-nick-testimonial/",
    "/dan-testimonial/",
    "/dale-testimonial/",
    "/james-wilcock-testimonial/",
    "/bradley-testimonial/",
    "/dave-testimonial/",
    "/stephen-and-salina-testimonial/",
    "/richard-abrahams-testimonial/",
    "/geoff-testimonial/",
    "/lukas-testimonial/",
    "/sam-and-nathan-testimonial/",
    "/james-overton-testimonial/",
    "/george-testimonial/",
    "/sophie-and-neil-testimonial/",
    "/dominic-testimonial/",
    "/richard-jenkinson-testimonial/",
    "/schedule-a-call-book/",
    "/schedule-a-call-subscribe/",
    "/before-your-scale-session-2/",
    "/thank-you-built-to-cash-out/",
    "/thankyou/",
    "/thank-you-build-scale-summit/",
    "/thank-you/",
    "/thank-you-subscribe-2/",
    "/10795-2/",
    "/thank-you-5m-builder-gameplan/",
    "/5-steps-to-5-million-events/",
    "/5-steps-to-5-million-edinburgh/",
    "/5-steps-to-5-million-edinburgh-registration-2/",
    "/5-steps-to-5-million-in-2024-manchester-registration/",
    "/5-steps-to-5-million-london-uk-registration/",
    "/5-steps-to-5-million-manchester/",
    "/5-steps-to-5-million-navigation/",
    "/5-steps-to-5-million-london-uk/",
    "/build-your-future/",
    "/courses/test/",
    "/podcast-transcript/podcast-2-test-trans/",
    "/podcast-transcript/test-podcast-v1-transcript/",
    "/scale/",
    "/scale-hub-page/",
    "/sample-page/",
    "/stephen-and-salina-testimonial-2/",
    "/systems-and-processes-subcategory-page/",
    "/test-page/",
    "/test-landing-page/",
    "/test/",
    "/testimonial/",
    "/testing-sop/",
}


SITE_HOSTS = ("https://develop-coaching.com", "https://www.develop-coaching.com")
META_RE = re.compile(r"<meta\b[^>]*>", re.I)
ATTR_RE = re.compile(r"""([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>`]+)""")
VERCEL_PATTERN_RE = re.compile(r"[:(*+\[]")


def site_path(value: str) -> str:
    """Normalise a slug, URL or path to the site's "/path/" form."""
    text = (value or "").strip()
    for host in SITE_HOSTS:
        if text.startswith(host):
            text = text[len(host):]
            break
    text = text.replace("{/}?", "").split("?", 1)[0].split("#", 1)[0]
    text = "/" + text.strip("/")
    return text if text == "/" else text + "/"


def meta_attrs(tag: str) -> dict:
    attrs = {}
    for name, value in ATTR_RE.findall(tag):
        if value[:1] in "\"'":
            value = value[1:-1]
        attrs[name.lower()] = value
    return attrs


def has_noindex(html: str) -> bool:
    """True when a robots meta tag says noindex, in any attribute order or quoting."""
    for tag in META_RE.findall(html or ""):
        attrs = meta_attrs(tag)
        if attrs.get("name", "").strip().lower() in ("robots", "googlebot"):
            if "noindex" in attrs.get("content", "").lower():
                return True
    return False


def _rules(path: Path, key=None):
    if not path.is_file():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    rules = data.get(key, []) if key else data
    return [rule for rule in rules if isinstance(rule, dict)]


class Indexability:
    """Answers "may a link point here?" for pages under www/.

    A page is out when it is in EXCLUDED_PATHS, is redirected by an unscoped
    literal rule in www/vercel.json or www/priority-redirects.json, carries an
    unscoped X-Robots-Tag noindex header, has a robots noindex meta tag, or has
    no index.html. Host-scoped rules (for example the old domain or preview
    hosts) do not apply to the live site and are ignored.
    """

    def __init__(self, www):
        self.www = Path(www)
        self.redirected = set()
        self.noindex_headers = set()
        vercel = self.www / "vercel.json"
        for rule in _rules(vercel, "redirects") + _rules(self.www / "priority-redirects.json"):
            if self._applies(rule):
                self.redirected.add(site_path(rule["source"]))
        for rule in _rules(vercel, "headers"):
            if not self._applies(rule):
                continue
            for header in rule.get("headers", []):
                if (str(header.get("key", "")).lower() == "x-robots-tag"
                        and "noindex" in str(header.get("value", "")).lower()):
                    self.noindex_headers.add(site_path(rule["source"]))
        self._html = {}

    @staticmethod
    def _applies(rule) -> bool:
        source = str(rule.get("source", ""))
        if rule.get("has") or rule.get("missing"):
            return False
        if source.startswith("http") and not source.startswith(SITE_HOSTS):
            return False
        core = site_path(source)
        return not VERCEL_PATTERN_RE.search(core)

    def html(self, path: str) -> str:
        path = site_path(path)
        if path not in self._html:
            file = self.www / path.strip("/") / "index.html"
            self._html[path] = file.read_text(encoding="utf-8") if file.is_file() else None
        return self._html[path]

    def reason(self, path: str, html=None):
        """Why links must not point at this page, or None when they may."""
        path = site_path(path)
        if path in EXCLUDED_PATHS:
            return "listed in EXCLUDED_PATHS"
        if path in self.redirected:
            return "redirected"
        if path in self.noindex_headers:
            return "noindex header"
        html = self.html(path) if html is None else html
        if html is None:
            return "page not found"
        if has_noindex(html):
            return "noindex"
        return None

    def allowed(self, path: str, html=None) -> bool:
        return self.reason(path, html) is None
