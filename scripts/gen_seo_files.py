#!/usr/bin/env python3
"""Generate robots.txt and XML sitemaps for the static build.

WordPress served these dynamically via Rank Math, so a static build has to
produce its own. The sub-sitemap filenames deliberately mirror the live ones
(page-sitemap.xml, post-sitemap.xml and so on) because Google already has
those URLs registered; changing them would surface avoidable errors in
Search Console.

Only URLs that actually exist in the build are included, and only content
that was published (no drafts, no noindex pages).
"""
import json
import os
import xml.sax.saxutils as sx

OUT = "www"
DOMAIN = "https://develop-coaching.com"

# live sitemap name  ->  exported post type
GROUPS = {
    "page-sitemap.xml": "pages",
    "post-sitemap.xml": "posts",
    "courses-sitemap.xml": "courses",
    "podcast-sitemap.xml": "podcast",
    "podcast-transcript-sitemap.xml": "podcast-transcript",
}

# ---- which paths genuinely exist in the build? ----
built = set()
for root, dirs, files in os.walk(OUT):
    rel = os.path.relpath(root, OUT)
    if rel.split(os.sep)[0] in ("wp-content", "wp-includes"):
        dirs[:] = []
        continue
    if "index.html" in files:
        p = "/" + os.path.relpath(root, OUT).replace(os.sep, "/")
        built.add("/" if p == "/." else p.rstrip("/") + "/")

# Pages that are deliberately kept noindex or served only as redirects.
# Match full paths so a valid page such as /testimonial/ is never mistaken for
# a test page by a broad prefix check.
EXCLUDED_PATHS = {
    "/trades-pipeline-diagnostic/",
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


def entries_for(post_type):
    path = f"export/content/{post_type}.json"
    if not os.path.exists(path):
        return []
    out = []
    for item in json.load(open(path)):
        if not isinstance(item, dict):
            continue
        if item.get("status") != "publish":
            continue
        link = item.get("link") or ""
        if not link.startswith(DOMAIN):
            continue
        rel = link[len(DOMAIN):] or "/"
        if not rel.endswith("/"):
            rel += "/"
        if rel not in built:
            continue
        if rel in EXCLUDED_PATHS:
            continue
        lastmod = (item.get("modified_gmt") or item.get("modified") or "")[:10]
        out.append((DOMAIN + rel, lastmod))
    return sorted(set(out))


def write_urlset(filename, entries):
    lines = ['<?xml version="1.0" encoding="UTF-8"?>',
             '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for loc, lastmod in entries:
        lines.append("  <url>")
        lines.append(f"    <loc>{sx.escape(loc)}</loc>")
        if lastmod:
            lines.append(f"    <lastmod>{lastmod}</lastmod>")
        lines.append("  </url>")
    lines.append("</urlset>")
    open(os.path.join(OUT, filename), "w", encoding="utf-8").write("\n".join(lines) + "\n")
    return len(entries)


total = 0
written = []
for filename, post_type in GROUPS.items():
    entries = entries_for(post_type)
    if not entries:
        continue
    n = write_urlset(filename, entries)
    written.append(filename)
    total += n
    print(f"{filename:34} {n:4} urls")

# ---- sitemap index ----
idx = ['<?xml version="1.0" encoding="UTF-8"?>',
       '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
for filename in written:
    idx.append("  <sitemap>")
    idx.append(f"    <loc>{DOMAIN}/{filename}</loc>")
    idx.append("  </sitemap>")
idx.append("</sitemapindex>")
open(os.path.join(OUT, "sitemap.xml"), "w", encoding="utf-8").write("\n".join(idx) + "\n")
print(f"{'sitemap.xml':34} index of {len(written)} sitemaps, {total} urls total")

# ---- robots.txt ----
# Mirrors the live file (which only carries a SearchAtlas allowance and no
# Disallow rules), plus the Sitemap directive the live file was missing.
robots = f"""# Allow access to SearchAtlas Bot
User-agent: SearchAtlas Bot
Allow: /

User-agent: *
Allow: /
Disallow: /wp-admin/
Disallow: /wp-includes/

Sitemap: {DOMAIN}/sitemap.xml
"""
open(os.path.join(OUT, "robots.txt"), "w", encoding="utf-8").write(robots)
print("robots.txt                         written")
