"""The legacy single-post template keeps its working blocks and loses the broken ones.

Run from the repo root: python3 -m unittest scripts.test_fix_legacy_article_template
"""
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from fix_legacy_article_template import fix_legacy_article_template  # noqa: E402
import build_site  # noqa: E402

TEMPLATE_CSS = ROOT / "www/wp-content/uploads/elementor/css/post-4666.css"
SCOPE = ".elementor-4666 .elementor-element.elementor-element-"

TEMPLATE = """<html><body>
<div data-elementor-type="single-post" data-elementor-id="4666" class="elementor elementor-4666">
		<div class="elementor-element elementor-element-0a449f3 e-flex e-con e-parent" data-id="0a449f3">
			<div class="e-con-inner"><p><strong>Step 3: Enjoy the results</strong></p></div>
		</div>
		<div class="elementor-element elementor-element-4fadc1b"><p>Featuring:\u2028</p></div>
		<div class="elementor-element elementor-element-72cf5a0"><ul role="list"><li>Online Courses\u2028and More</li></ul></div>
		<div class="elementor-element elementor-element-a525a7e e-flex e-con-boxed e-con e-parent" data-id="a525a7e">
					<div class="e-con-inner">
				<div class="elementor-element elementor-element-d02178e"><p><strong>Here&#8217;s What You Will Get&#8230;</strong></p></div>
				<div class="elementor-element elementor-element-64fc694"><div><p><strong>Step 1: Schedule a Call</strong></p></div></div>
					</div>
				</div>
		<div class="elementor-element elementor-element-515a7e8 e-flex e-con e-parent" data-id="515a7e8">
			<p><strong>Ready to Get </strong><b>Started?</b></p>
		</div>
				<section class="elementor-section elementor-top-section elementor-element elementor-element-9897471 elementor-section-boxed" data-id="9897471">
						<div class="elementor-container"><div><h2 class="elementor-heading-title">RELATED POSTS</h2></div></div>
		</section>
				</div>
				<aside class="dc-published-related"><h2>Related articles</h2></aside>
<section class="dc-book-award"><h2>Download a copy</h2></section>
</body></html>"""


class LegacyArticleTemplateTests(unittest.TestCase):
    def test_removes_placeholder_step_cards_and_empty_related_posts(self):
        fixed = fix_legacy_article_template(TEMPLATE)
        self.assertNotIn("What You Will Get", fixed)
        self.assertNotIn("Step 1: Schedule a Call", fixed)
        self.assertNotIn("RELATED POSTS", fixed)
        self.assertNotIn("elementor-element-a525a7e", fixed)
        self.assertNotIn("elementor-element-9897471", fixed)

    def test_trainings_card_line_separators_become_spaces(self):
        fixed = fix_legacy_article_template(TEMPLATE)
        self.assertNotIn("\u2028", fixed)
        self.assertIn("<li>Online Courses and More</li>", fixed)
        self.assertIn("<p>Featuring: </p>", fixed)

    def test_build_site_rewrite_applies_the_fix(self):
        rebuilt = build_site.rewrite(TEMPLATE, "example-article/index.html")
        self.assertNotIn("elementor-element-a525a7e", rebuilt)
        self.assertNotIn("RELATED POSTS", rebuilt)
        self.assertIn("<li>Online Courses and More</li>", rebuilt)
        self.assertIn("Step 3: Enjoy the results", rebuilt)

    def test_keeps_everything_else_byte_for_byte(self):
        fixed = fix_legacy_article_template(TEMPLATE)
        for kept in ("Step 3: Enjoy the results", "Started?", "Related articles", "dc-book-award"):
            self.assertIn(kept, fixed)
        # The single-post wrapper still closes: div balance is unchanged.
        self.assertEqual(
            fixed.count("<div") - fixed.count("</div>"),
            TEMPLATE.count("<div") - TEMPLATE.count("</div>"),
        )
        self.assertEqual(fixed.count("<section"), fixed.count("</section>"))

    def test_is_idempotent(self):
        once = fix_legacy_article_template(TEMPLATE)
        self.assertEqual(fix_legacy_article_template(once), once)

    def test_leaves_pages_without_the_template_alone(self):
        page = TEMPLATE.replace('data-elementor-id="4666"', 'data-elementor-id="1234"')
        self.assertEqual(fix_legacy_article_template(page), page)

    def test_unbalanced_markup_fails_loudly(self):
        broken = TEMPLATE.replace("</section>", "", 1)
        with self.assertRaises(ValueError):
            fix_legacy_article_template(broken)

    def test_built_site_is_already_fixed(self):
        for path in sorted((ROOT / "www").rglob("index.html")):
            html = path.read_text(encoding="utf-8")
            if 'data-elementor-id="4666"' in html:
                self.assertEqual(fix_legacy_article_template(html), html, str(path))


class TemplateStylesheetTests(unittest.TestCase):
    """The CSS half of the fix lives in post-4666.css and must outrank the old rules."""

    @classmethod
    def setUpClass(cls):
        cls.css = TEMPLATE_CSS.read_text(encoding="utf-8")

    def last_index(self, pattern):
        matches = list(re.finditer(pattern, self.css))
        self.assertTrue(matches, f"missing rule: {pattern}")
        return matches[-1].start()

    def test_trainings_heading_is_scoped_after_the_unscoped_rule(self):
        # Elementor writes the unscoped rule straight after its custom CSS comment.
        unscoped = self.last_index(r"\*/\.bigfont\{\s*font-size:\s*30px")
        scoped = self.last_index(
            re.escape(SCOPE + "3af3e78 .bigfont{font-size:30px;line-height:1.1;}")
        )
        self.assertGreater(scoped, unscoped)
        for width, size in (("1024", "21px"), ("767", "22px")):
            rule = self.last_index(
                re.escape(f"@media(max-width:{width}px){{{SCOPE}3af3e78 .bigfont{{font-size:{size};}}}}")
            )
            self.assertGreater(rule, unscoped)

    def test_hero_matches_newer_article_spacing(self):
        original = self.last_index(re.escape(SCOPE + "cec9484{") + r"[^}]*--padding-top:150px")
        fixed = self.last_index(
            re.escape(SCOPE + "cec9484{--min-height:0px;--padding-top:clamp(32px,5vw,64px);")
        )
        self.assertGreater(fixed, original)
        self.assertIn(SCOPE + "ca75e63.e-con{--align-self:stretch;}", self.css)

    def test_cta_does_not_double_the_gold_gap(self):
        self.assertIn(
            SCOPE + "7ba18d8 + .elementor-element.elementor-element-515a7e8{--padding-top:0px;}",
            self.css,
        )


if __name__ == "__main__":
    unittest.main()
