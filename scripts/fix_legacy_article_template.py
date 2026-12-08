#!/usr/bin/env python3
"""Remove the two broken blocks from the legacy single-post template.

Every legacy article carries a frozen copy of the WordPress single-post
template (Elementor library item 4666). Two of its blocks never worked once
the site became static:

  * "Here's What You Will Get..." (container a525a7e). The WordPress template
    itself shipped placeholder copy: three cards titled "Step 1: Schedule a
    Call" and one description repeated on all six cards. No correct copy
    exists anywhere on the site or in the July 2026 reference export, so the
    block is removed rather than rewritten. The real three-step block above it
    (Schedule a Call, 12-month plan, Enjoy the results) is kept.
  * "RELATED POSTS" (section 9897471). It held a dynamic WordPress posts
    widget that the static export captured as a heading over an empty grey
    band. Articles that have related links get them from the "Related
    articles" aside written by link_published_article.py, which anchors on the
    book and award section, not on this block.
  * The Free Trainings Hub card. Two list items were exported with a Unicode
    line separator (U+2028) where a space belongs, which browsers render as
    "Online Coursesand More". Each is replaced with a normal space.

The CSS half of the template fix (phone heading overlap and hero spacing)
lives in www/wp-content/uploads/elementor/css/post-4666.css, which every page
using the template loads.

build_site.py calls fix_legacy_article_template() on every page it writes,
and publish_page.py clones an existing article, so new pages inherit the fix.

    python3 scripts/fix_legacy_article_template.py          # report, writes nothing
    python3 scripts/fix_legacy_article_template.py --apply  # rewrite www/
"""
import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WWW = ROOT / "www"

TEMPLATE_MARKER = 'data-elementor-id="4666"'
STEP_CARDS_OPEN = re.compile(
    r'[ \t]*<div class="elementor-element elementor-element-a525a7e\b[^"]*"[^>]*>'
)
RELATED_POSTS_OPEN = re.compile(
    r'[ \t]*<section class="[^"]*\belementor-element-9897471\b[^"]*"[^>]*>'
)
DIV_TAG = re.compile(r"<div\b[^>]*>|</div>", re.I)
SECTION_TAG = re.compile(r"<section\b[^>]*>|</section>", re.I)
TRAILING_NEWLINE = re.compile(r"[ \t]*\r?\n")
# Exact exported strings in the Free Trainings Hub card, mapped to clean text.
LINE_SEPARATOR = "\u2028"
CARD_TEXT_FIXES = (
    (f"<p>Featuring:{LINE_SEPARATOR}</p>", "<p>Featuring: </p>"),
    (f"<li>Online Courses{LINE_SEPARATOR}and More</li>", "<li>Online Courses and More</li>"),
)


def _matching_close(html: str, start: int, tags: re.Pattern, what: str) -> int:
    """Index just past the tag that closes the element opened at start."""
    depth = 0
    for tag in tags.finditer(html, start):
        depth += -1 if tag.group(0).startswith("</") else 1
        if depth == 0:
            return tag.end()
    raise ValueError(f"unbalanced markup: {what} never closes")


def _remove_block(html: str, opener: re.Pattern, tags: re.Pattern, what: str) -> tuple:
    match = opener.search(html)
    if not match:
        return html, False
    tag_start = html.index("<", match.start())
    end = _matching_close(html, tag_start, tags, what)
    newline = TRAILING_NEWLINE.match(html, end)
    if newline:
        end = newline.end()
    return html[: match.start()] + html[end:], True


def fix_legacy_article_template(html: str) -> str:
    """Return html with the broken template blocks and card text fixed. Idempotent."""
    if TEMPLATE_MARKER not in html:
        return html
    html, _ = _remove_block(html, STEP_CARDS_OPEN, DIV_TAG, "step cards container")
    html, _ = _remove_block(html, RELATED_POSTS_OPEN, SECTION_TAG, "related posts section")
    for broken, clean in CARD_TEXT_FIXES:
        html = html.replace(broken, clean)
    return html


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apply", action="store_true", help="write changes to www/")
    args = parser.parse_args(argv)
    changed = []
    for path in sorted(WWW.rglob("index.html")):
        html = path.read_text(encoding="utf-8")
        fixed = fix_legacy_article_template(html)
        if fixed != html:
            changed.append(path.relative_to(WWW).parent.as_posix() or "/")
            if args.apply:
                path.write_text(fixed, encoding="utf-8")
    verb = "fixed" if args.apply else "would fix"
    print(f"{verb} {len(changed)} page(s)")
    for slug in changed:
        print(f"  /{slug}/")
    return 0


if __name__ == "__main__":
    sys.exit(main())
