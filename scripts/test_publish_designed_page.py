#!/usr/bin/env python3
"""Focused safety and output checks for publish_designed_page.py."""
import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import publish_designed_page as designed  # noqa: E402

with open(
    os.path.join(designed.pp.ROOT, "content", "mastermind-page.json"),
    encoding="utf-8",
) as handle:
    VERIFIED_VIDEOS = json.load(handle)["videos"]


PAYLOAD = {
    "title": "The Develop Mastermind: Coaching for Builders Doing £750k to £5m",
    "slug": "courses/mastermind-course",
    "meta_description": "A coaching programme for established construction business owners.",
    "content_file": "content/mastermind.html",
    "shell": "about-greg-wilkes",
    "date": "2026-08-26",
    "date_published": "2026-08-11",
    "image_url": "/wp-content/uploads/2026/08/mastermind-poster.jpg",
    "image_width": 1280,
    "image_height": 720,
    "image_alt": "The Develop Mastermind coaching programme for UK construction business owners",
    "ga4_event_transport": True,
    "videos": VERIFIED_VIDEOS,
}

failures = []


def check(name: str, ok: bool) -> None:
    print(f"{'PASS' if ok else 'FAIL'}  {name}")
    if not ok:
        failures.append(name)


def refused(fn) -> bool:
    try:
        fn()
    except SystemExit:
        return True
    return False


def run_main(payload: dict, *flags: str) -> None:
    fd, payload_path = tempfile.mkstemp(prefix="designed-page-", suffix=".json")
    os.close(fd)
    real_argv = sys.argv
    try:
        with open(payload_path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        sys.argv = ["publish_designed_page.py", "--json", payload_path, *flags]
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            designed.main()
    finally:
        sys.argv = real_argv
        os.unlink(payload_path)


def check_overwrite_needs_json_true() -> None:
    """Only the CLI flag or a JSON true may replace an existing page.

    Runs against a temp copy of the shell page so the real www/ tree is never
    written to, even if the guard is broken.
    """
    real_www = designed.pp.WWW
    www = tempfile.mkdtemp(prefix="designed-page-test-")
    try:
        shell = PAYLOAD["shell"]
        os.makedirs(os.path.join(www, shell))
        shutil.copy(
            os.path.join(real_www, shell, "index.html"),
            os.path.join(www, shell, "index.html"),
        )
        out_file = os.path.join(www, PAYLOAD["slug"], "index.html")
        os.makedirs(os.path.dirname(out_file))
        sentinel = "<html>existing live page</html>"
        with open(out_file, "w", encoding="utf-8") as handle:
            handle.write(sentinel)
        designed.pp.WWW = www

        for value in (False, "false", "no", "0", "true", 1, 0, None):
            attempt = {**PAYLOAD, "overwrite": value}
            check(f"overwrite {value!r} refused", refused(lambda: run_main(attempt)))
            check(
                f"overwrite {value!r} left the page alone",
                open(out_file, encoding="utf-8").read() == sentinel,
            )

        run_main({**PAYLOAD, "overwrite": True})
        check(
            "overwrite true replaces the page",
            open(out_file, encoding="utf-8").read() != sentinel,
        )
    finally:
        designed.pp.WWW = real_www
        shutil.rmtree(www, ignore_errors=True)


def robots_tags(html: str) -> list:
    return re.findall(r'<meta name="robots" content="([^"]*)"\s*/>', html)


def check_robots_and_description(html: str) -> None:
    """The description swap must not eat the robots tag that follows it."""
    check("indexable page keeps exactly one robots tag", len(robots_tags(html)) == 1)
    check(
        "indexable page robots tag still says index",
        bool(robots_tags(html)) and "index" in robots_tags(html)[0].split(", "),
    )
    descriptions = re.findall(r'<meta name="description" content="([^"]*)"\s*/>', html)
    check(
        "description replaced once",
        descriptions == [PAYLOAD["meta_description"]],
    )


NOINDEX_PAGES = ("content/stay-subscribed.json", "content/workshop-emails-stopped.json")


def check_noindex_pages() -> None:
    """Email confirmation pages are noindex and never listed for discovery.

    Runs main() against a temp site so the real sitemaps and search index are
    untouched even if the guard is broken.
    """
    real_www = designed.pp.WWW
    www = tempfile.mkdtemp(prefix="designed-noindex-test-")
    try:
        for name in ("about-greg-wilkes",):
            os.makedirs(os.path.join(www, name))
            shutil.copy(
                os.path.join(real_www, name, "index.html"),
                os.path.join(www, name, "index.html"),
            )
        for name in ("post-sitemap.xml", "page-sitemap.xml", "search-index.json"):
            shutil.copy(os.path.join(real_www, name), os.path.join(www, name))
        before = {
            name: hashlib.sha256(open(os.path.join(www, name), "rb").read()).hexdigest()
            for name in ("post-sitemap.xml", "page-sitemap.xml", "search-index.json")
        }
        designed.pp.WWW = www

        for payload_file in NOINDEX_PAGES:
            payload = json.load(open(os.path.join(designed.pp.ROOT, payload_file), encoding="utf-8"))
            run_main(payload)
            page = open(os.path.join(www, payload["slug"], "index.html"), encoding="utf-8").read()
            tags = robots_tags(page)
            check(f"{payload['slug']}: one robots tag", len(tags) == 1)
            check(f"{payload['slug']}: robots says noindex", bool(tags) and "noindex" in tags[0].split(", "))
            check(
                f"{payload['slug']}: canonical is its own URL",
                f'<link rel="canonical" href="https://develop-coaching.com/{payload["slug"]}/" />' in page,
            )

        after = {
            name: hashlib.sha256(open(os.path.join(www, name), "rb").read()).hexdigest()
            for name in before
        }
        check("noindex pages left sitemaps and search index untouched", before == after)

        base = json.load(open(os.path.join(designed.pp.ROOT, NOINDEX_PAGES[0]), encoding="utf-8"))
        for value in ("true", 1, "yes", None):
            check(
                f"noindex {value!r} refused",
                refused(lambda: designed.build_page({**base, "noindex": value})),
            )
    finally:
        designed.pp.WWW = real_www
        shutil.rmtree(www, ignore_errors=True)


def main() -> None:
    html = designed.build_page(PAYLOAD)
    with open("content/_design-system.css", encoding="utf-8") as handle:
        css = handle.read()
    check(
        "designed body present",
        'class="dc2-page"' in html and "Five pillars. One plan." in html,
    )
    check(
        "main site navigation present",
        'class="elementor elementor-4222 elementor-location-header"' in html
        and 'class="dc2-nav__links"' not in html
        and "Five Pillars" in html
        and "Free Tools" in html
        and "Client Wins" in html
        and "About Greg" in html,
    )
    check(
        "main site header is visible and only the shell footer is hidden",
        ".elementor-location-header,\n.elementor-location-footer" not in html
        and ".elementor-location-footer {\n  display: none !important;" in html,
    )
    header_html = html[html.find("<header") : html.find("</header>") + len("</header>")]
    mastermind_anchors = re.findall(
        r'<a\b[^>]*href="/courses/mastermind-course/"[^>]*>', header_html
    )
    my_story_anchors = re.findall(
        r'<a\b[^>]*href="/about-greg-wilkes/"[^>]*>', header_html
    )
    check(
        "Mastermind is the current shared navigation item",
        len(mastermind_anchors) == 2
        and all('aria-current="page"' in anchor for anchor in mastermind_anchors)
        and all("elementor-item-active" in anchor for anchor in mastermind_anchors)
        and header_html.count("current-menu-item current_page_item") == 2,
    )
    check(
        "shell page is not marked current in shared navigation",
        len(my_story_anchors) == 2
        and all('aria-current="page"' not in anchor for anchor in my_story_anchors)
        and all("elementor-item-active" not in anchor for anchor in my_story_anchors),
    )
    check("five pillar icons present", html.count('class="dc2-pillar-icon"') == 5)
    check("four software cards present", html.count("<article><span>0") == 4)
    check("nine testimonial videos present", html.count('class="dc2-youtube"') == 9)
    check("nine poster-first testimonials present", html.count('class="dc2-youtube__poster"') == 9)
    check("testimonial player receives keyboard focus", "iframe.tabIndex = 0" in html and "iframe.focus()" in html)
    check("nine high-resolution testimonial images present", html.count("maxresdefault.jpg") >= 9)
    check("testimonial videos load on click", "link.replaceWith(iframe)" in html and "?autoplay=1" in html)
    check(
        "five Mastermind CTA positions are labelled for analytics",
        html.count("data-analytics-location=") == 5
        and all(
            f'data-analytics-location="{location}"' in html
            for location in ("hero", "programme", "investment", "final", "sticky")
        ),
    )
    check(
        "Mastermind CTA and testimonial start events are present",
        "mastermind_cta_click" in html
        and "mastermind_testimonial_video_start" in html
        and 'window.ga4Event("event", name, parameters)' in html
        and "const fallback = window.setTimeout(navigate, 900)" in html
        and "window.clearTimeout(fallback)" in html
        and "if (regularNavigation && !sent) navigate()" in html
        and "parameters.event_timeout = 800" in html
        and "cta_location" in html
        and "testimonial_name" in html,
    )
    check(
        "page-specific GA4 event transport suppresses duplicate page views",
        html.count("data-ga4-event-transport") == 1
        and "G-PXT2VCVFLW" in html
        and "ga4EventLayer" in html
        and "send_page_view:false" in html
        and "if(previewHost&&!tagAssistant) return" in html,
    )
    schedule_path = os.path.join(designed.pp.WWW, "schedule-a-call", "index.html")
    with open(schedule_path, encoding="utf-8") as handle:
        schedule_html = handle.read()
    check(
        "FlowBuild scheduler start uses iframe focus evidence",
        "scale_session_scheduler_start" in schedule_html
        and "d.activeElement" in schedule_html
        and "w.ga4Event('event','scale_session_scheduler_start'" in schedule_html
        and "if(typeof w.ga4Event!=='function') return" in schedule_html
        and "https://link.flow-build.com/widget/booking/" in schedule_html,
    )
    check(
        "schedule page GA4 event transport suppresses duplicate page views",
        schedule_html.count("data-ga4-event-transport") == 1
        and "ga4EventLayer" in schedule_html
        and "send_page_view:false" in schedule_html
        and "if(previewHost&&!tagAssistant) return" in schedule_html,
    )
    check(
        "nine visible transcript summaries present",
        html.count('class="dc2-transcript-summary"') == 9
        and html.count("<h4>Transcript summary</h4>") == 9,
    )
    answer_questions = (
        "What is the Develop Mastermind?",
        "Who is the Develop Mastermind for?",
        "What is included in the Develop Mastermind?",
        "How does the Develop Mastermind work?",
        "How much does the Develop Mastermind cost?",
        "What results have Develop Mastermind members reported?",
    )
    check(
        "six visible GEO answer blocks present",
        html.count('class="dc2-answer-grid"') == 1
        and html.count('class="dc2-answer-card"') == 6
        and all(f"<h3>{question}</h3>" in html for question in answer_questions),
    )
    check(
        "GEO answers publish the confirmed Mastermind investment",
        "The Develop Mastermind is £15,000 paid in full, or £18,000 annually by instalments." in html
        and "demonstrate the value first" in html
        and "£2,000 to £18,000 annually" not in html
        and "£1,500 a month" not in html
        and "a saving of £3,000" not in html
        and "Monthly or annual payment is available" not in html
        and "Individual results vary." in html,
    )
    live_mastermind = os.path.join(
        designed.pp.WWW, "courses", "mastermind-course", "index.html"
    )
    with open(live_mastermind, encoding="utf-8") as handle:
        live_mastermind_html = handle.read()
    live_schema_match = re.search(
        r'<script type="application/ld\+json"[^>]*>(.*?)</script>',
        live_mastermind_html,
        re.S,
    )
    live_schema = json.loads(live_schema_match.group(1)) if live_schema_match else {}
    live_services = [
        node for node in live_schema.get("@graph", []) if node.get("@type") == "Service"
    ]
    check(
        "worth-it answer links the existing public client accounts",
        'href="/client-wins/#marek"' in html
        and 'href="/client-wins/#richard"' in html
        and 'href="/client-wins/#mike-and-nick"' in html
        and "£1.4 million" not in html
        and "£870,000" not in html,
    )
    coaching_page = os.path.join(
        designed.pp.WWW, "business-coaching-for-construction", "index.html"
    )
    with open(coaching_page, encoding="utf-8") as handle:
        coaching_html = handle.read()
    coaching_schema_match = re.search(
        r'<script type="application/ld\+json"[^>]*>(.*?)</script>',
        coaching_html,
        re.S,
    )
    coaching_schema = json.loads(coaching_schema_match.group(1)) if coaching_schema_match else {}
    coaching_answers = []
    for node in coaching_schema.get("@graph", []):
        for faq in node.get("subjectOf") or []:
            if faq.get("@type") != "FAQPage":
                continue
            for question in faq.get("mainEntity") or []:
                if question.get("name", "").startswith("How much does construction"):
                    coaching_answers.append(question.get("acceptedAnswer", {}).get("text", ""))
    confirmed_coaching_price = (
        "£15,000 paid in full, or £18,000 annually by instalments"
    )
    check(
        "coaching guide states the confirmed prices and links existing proof",
        confirmed_coaching_price in coaching_html
        and len(coaching_answers) == 1
        and confirmed_coaching_price in coaching_answers[0]
        and "£1,800 paid in full, or £2,400 total by instalments" in coaching_answers[0]
        and 'href="/courses/mastermind-course/#investment"' in coaching_html
        and 'href="/courses/win-big-clients/"' in coaching_html
        and 'href="/client-wins/#james-overton"' in coaching_html
        and 'href="/client-wins/#marek"' in coaching_html
        and "£2,000 to £18,000" not in coaching_html
        and "£1.4 million" not in coaching_html,
    )
    check(
        "live Mastermind page publishes the same confirmed investment",
        "The Develop Mastermind is £15,000 paid in full, or £18,000 annually by instalments."
        in live_mastermind_html
        and "£2,000 to £18,000 annually" not in live_mastermind_html
        and "£1,500 a month" not in live_mastermind_html
        and len(live_services) == 1
        and live_services[0].get("offers") == [dict(offer) for offer in designed.MASTERMIND_OFFERS],
    )
    for relative_path in (
        os.path.join("courses", "win-big-clients", "index.html"),
        os.path.join("win-big-clients", "index.html"),
    ):
        with open(os.path.join(designed.pp.WWW, relative_path), encoding="utf-8") as handle:
            wbc_html = handle.read()
        wbc_schema_match = re.search(
            r'<script type="application/ld\+json"[^>]*>(.*?)</script>',
            wbc_html,
            re.S,
        )
        wbc_schema = json.loads(wbc_schema_match.group(1)) if wbc_schema_match else {}
        wbc_courses = [
            node for node in wbc_schema.get("@graph", []) if node.get("@type") == "Course"
        ]
        wbc_offer_blob = json.dumps(
            wbc_courses[0].get("offers") if wbc_courses else [],
            ensure_ascii=False,
        )
        check(
            f"{relative_path} publishes the confirmed Win Big Clients investment",
            "Win Big Clients is £1,800 paid in full, or £2,400 total by instalments." in wbc_html
            and "£2,000 to £18,000" not in wbc_html
            and "annually" not in wbc_html.lower()
            and "£1,970" not in wbc_html
            and len(wbc_courses) == 1
            and [offer.get("price") for offer in wbc_courses[0].get("offers", [])] == ["1800", "2400"]
            and "valueAddedTaxIncluded" not in wbc_offer_blob
            and "billingDuration" not in wbc_offer_blob
            and "unitCode" not in wbc_offer_blob,
        )
    plastering_path = os.path.join(
        designed.pp.WWW, "plastering-business-coach", "index.html"
    )
    with open(plastering_path, encoding="utf-8") as handle:
        plastering_html = handle.read()
    plastering_schema_match = re.search(
        r'<script type="application/ld\+json"[^>]*>(.*?)</script>',
        plastering_html,
        re.S,
    )
    plastering_schema = json.loads(plastering_schema_match.group(1)) if plastering_schema_match else {}
    plastering_answers = []
    for node in plastering_schema.get("@graph", []):
        for faq in node.get("subjectOf") or []:
            if faq.get("@type") != "FAQPage":
                continue
            for question in faq.get("mainEntity") or []:
                if "cost" in question.get("name", "").lower():
                    plastering_answers.append(question.get("acceptedAnswer", {}).get("text", ""))
    confirmed_plastering = (
        "The Develop Mastermind is £15,000 paid in full, or £18,000 annually by instalments. "
        "It is a minimum 12-month programme. "
        "Win Big Clients is £1,800 paid in full, or £2,400 total by instalments. "
        "Book a free Scale Session™ to see which programme fits your plastering business."
    )
    check(
        "plastering cost answer uses the confirmed programme prices",
        confirmed_plastering in plastering_html
        and plastering_answers == [confirmed_plastering]
        and "£5,000 range" not in plastering_html
        and "mid-£1,000s" not in plastering_html
        and "mid‑£1,000s" not in plastering_html
        and "doesn’t publish fixed pricing" not in plastering_html
        and "doesn’t list set prices" not in plastering_html,
    )
    check("pillar headings use aligned rows", "grid-template-rows: auto 64px 1fr" in html)
    check(
        "official Develop Coaching palette present",
        all(colour in html.lower() for colour in ("#fdce36", "#fbaa35", "#0069b1", "#414042", "#d2d2d2")),
    )
    approved_hex = {
        "#ffffff", "#fdce36", "#fbaa35", "#0069b1", "#414042", "#d2d2d2",
        "#3e745b", "#a64c3d",
    }
    found_hex = {value.lower() for value in re.findall(r"#[0-9a-fA-F]{6}", css)}
    rgba_bases = {
        tuple(map(int, match))
        for match in re.findall(r"rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)", css)
    }
    check(
        "custom CSS rejects off-brand colour literals",
        found_hex <= approved_hex and rgba_bases <= {(65, 64, 66), (255, 255, 255)},
    )
    check(
        "Source Sans Pro is the only custom page font",
        "family=Source+Sans+Pro" in html
        and "family=Archivo" not in html
        and "IBM+Plex+Mono" not in html
        and "Georgia" not in html,
    )
    check(
        "James result accurately qualified",
        "£1.9m <span>to over £8m</span>" in html
        and "From £1.9m at a loss in 2022 to over £8m in 2026" in html,
    )
    check("Bradley result verified", "From £5k jobs to a £730k project" in html)
    check("Dale result qualified", "Turnover roughly doubled" in html)
    check("testimonial footer removed", 'class="dc2-proof__cta"' not in html)
    check(
        "testimonial qualifiers removed",
        "projected" not in html.lower() and "forecast" not in html.lower(),
    )
    check("no custom dc2-footer in generated page", 'dc2-footer' not in html)
    check(
        "exactly one shared dc-site-footer",
        html.count('class="dc-site-footer"') == 1,
    )
    check("site chrome present", "<header" in html and "<footer" in html)
    check("title replaced", f"<title>{PAYLOAD['title']}</title>" in html)
    schema_match = re.search(
        r'<script type="application/ld\+json"[^>]*>(.*?)</script>', html, re.S
    )
    schema = json.loads(schema_match.group(1)) if schema_match else {}
    authors = [
        node for node in schema.get("@graph", [])
        if node.get("@id") == designed.pp.AUTHOR_ID
    ]
    check("JSON-LD has one canonical author", len(authors) == 1)
    schema_text = json.dumps(schema, separators=(",", ":"))
    check(
        "JSON-LD drops shell page identity",
        "/about-greg-wilkes/#webpage" not in schema_text
        and '"@type":"AboutPage"' not in schema_text
    )
    graph = schema.get("@graph", [])
    services = [node for node in graph if node.get("@type") == "Service"]
    videos = [node for node in graph if node.get("@type") == "VideoObject"]
    organizations = [
        node for node in graph if node.get("@id") == f"{designed.pp.DOMAIN}/#organization"
    ]
    webpages = [node for node in graph if node.get("@id") == f"{designed.pp.DOMAIN}/{PAYLOAD['slug']}/"]
    offers = services[0].get("offers") if services else None
    offer_blob = json.dumps(offers or [], ensure_ascii=False)
    check(
        "JSON-LD describes the coaching offer as a Service",
        len(services) == 1
        and services[0].get("serviceType") == "Construction business coaching programme"
        and services[0].get("provider", {}).get("@id") == f"{designed.pp.DOMAIN}/#organization"
        and services[0].get("areaServed", {}).get("name") == "United Kingdom",
    )
    check(
        "JSON-LD publishes the two confirmed Mastermind prices",
        offers == [dict(offer) for offer in designed.MASTERMIND_OFFERS]
        and "15000" in offer_blob
        and "18000" in offer_blob
        and "valueAddedTaxIncluded" not in offer_blob
        and "billingDuration" not in offer_blob
        and "unitCode" not in offer_blob,
    )
    check(
        "JSON-LD removes inaccurate local business details",
        len(organizations) == 1
        and organizations[0].get("@type") == "Organization"
        and not any(node.get("@type") == "Place" for node in graph)
        and all(key not in organizations[0] for key in ("address", "openingHours", "location")),
    )
    check(
        "WebPage dates and main entity are current",
        len(webpages) == 1
        and webpages[0].get("datePublished") == "2026-08-11"
        and webpages[0].get("dateModified") == "2026-08-26"
        and webpages[0].get("mainEntity", {}).get("@id") == f"{designed.pp.DOMAIN}/{PAYLOAD['slug']}/#service",
    )
    check("JSON-LD has no Article node", not any(node.get("@type") == "Article" for node in graph))
    check(
        "JSON-LD has nine complete testimonial videos",
        len(videos) == 9
        and len({node.get("@id") for node in videos}) == 9
        and len({node.get("name") for node in videos}) == 9
        and len({node.get("description") for node in videos}) == 9
        and all(
            node.get("name")
            and node.get("description")
            and node.get("thumbnailUrl", "").startswith("https://i.ytimg.com/vi/")
            and re.fullmatch(r"\d{4}-\d{2}-\d{2}", node.get("uploadDate", ""))
            and re.fullmatch(r"PT\d+M\d+S", node.get("duration", ""))
            and node.get("embedUrl", "").startswith("https://www.youtube.com/embed/")
            and node.get("publisher", {}).get("@id") == f"{designed.pp.DOMAIN}/#organization"
            and node.get("isPartOf", {}).get("@id") == f"{designed.pp.DOMAIN}/{PAYLOAD['slug']}/"
            and "contentUrl" not in node
            for node in videos
        ),
    )
    check(
        "schema descriptions match visible summaries",
        all(node["description"] in html for node in videos),
    )
    check(
        "social image metadata is consistent",
        html.count('content="https://develop-coaching.com/wp-content/uploads/2026/08/mastermind-poster.jpg"') >= 3
        and '<meta property="og:image:width" content="1280" />' in html
        and '<meta property="og:image:height" content="720" />' in html
        and '<meta property="og:type" content="website" />' in html,
    )
    check(
        "stale article and video social tags removed",
        "article:published_time" not in html
        and "article:modified_time" not in html
        and "article:publisher" not in html
        and "og:updated_time" not in html
        and "og:video" not in html
        and "ya:ovs:" not in html
        and "Time to read" not in html,
    )
    check(
        "traversal slug refused",
        refused(lambda: designed.build_page({**PAYLOAD, "slug": "../../tmp/escape"})),
    )
    check(
        "absolute shell refused",
        refused(lambda: designed.build_page({**PAYLOAD, "shell": "/tmp/escape"})),
    )
    check(
        "content escape refused",
        refused(lambda: designed.build_page({**PAYLOAD, "content_file": "/etc/passwd"})),
    )
    check(
        "incomplete testimonial metadata refused",
        refused(
            lambda: designed.build_page(
                {**PAYLOAD, "videos": [{"id": "missing-fields"}]}
            )
        ),
    )
    check(
        "non-object testimonial metadata refused",
        refused(lambda: designed.build_page({**PAYLOAD, "videos": ["invalid"]})),
    )
    for field, invalid_value in (
        ("thumbnail_url", "not-a-url"),
        ("upload_date", "2026-02-30"),
        ("duration", "PT2M5"),
        ("embed_url", "not-a-url"),
    ):
        check(
            f"invalid testimonial {field} refused",
            refused(
                lambda field=field, invalid_value=invalid_value: designed.build_page(
                    {
                        **PAYLOAD,
                        "videos": [{**VERIFIED_VIDEOS[0], field: invalid_value}],
                    }
                )
            ),
        )
    check(
        "duplicate testimonial name refused",
        refused(
            lambda: designed.build_page(
                {
                    **PAYLOAD,
                    "videos": [
                        VERIFIED_VIDEOS[0],
                        {**VERIFIED_VIDEOS[1], "name": VERIFIED_VIDEOS[0]["name"]},
                    ],
                }
            )
        ),
    )
    check(
        "duplicate testimonial description refused",
        refused(
            lambda: designed.build_page(
                {
                    **PAYLOAD,
                    "videos": [
                        VERIFIED_VIDEOS[0],
                        {
                            **VERIFIED_VIDEOS[1],
                            "description": VERIFIED_VIDEOS[0]["description"],
                        },
                    ],
                }
            )
        ),
    )
    check(
        "CSS escape refused",
        refused(lambda: designed.build_page({**PAYLOAD, "css_files": ["/etc/passwd"]})),
    )

    # --- GEO answer block checks ---
    check(
        "GEO answers section exists",
        'id="answers"' in html,
    )
    check(
        "GEO answers section is before investment section",
        html.find('id="answers"') < html.find('id="investment"')
        and html.find('id="answers"') != -1,
    )
    check(
        "GEO answers use internal anchors to existing sections",
        all(anchor in html for anchor in (
            'href="#fit"',
            'href="#programme"',
            'href="#how-it-works"',
            'href="#ninety-days"',
            'href="#investment"',
            'href="#results"',
        )),
    )
    check(
        "no new analytics CTA locations added",
        html.count("data-analytics-location=") == 5,
    )

    out_file = os.path.join(designed.pp.WWW, PAYLOAD["slug"], "index.html")
    before = hashlib.sha256(open(out_file, "rb").read()).hexdigest()
    check("existing page refused", refused(lambda: run_main(PAYLOAD)))
    run_main(PAYLOAD, "--dry-run")
    after = hashlib.sha256(open(out_file, "rb").read()).hexdigest()
    check("dry run leaves existing page unchanged", before == after)
    check_overwrite_needs_json_true()
    check_robots_and_description(html)
    check_noindex_pages()

    if failures:
        raise SystemExit(f"{len(failures)} check(s) failed: {', '.join(failures)}")
    print("all checks passed")


if __name__ == "__main__":
    main()
