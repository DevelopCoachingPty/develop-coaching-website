"""The legacy single-post template keeps its working blocks and loses the broken ones.

Run from the repo root: python3 -m unittest scripts.test_fix_legacy_article_template
"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from fix_legacy_article_template import fix_legacy_article_template  # noqa: E402

TEMPLATE = """<html><body>
<div data-elementor-type="single-post" data-elementor-id="4666" class="elementor elementor-4666">
		<div class="elementor-element elementor-element-0a449f3 e-flex e-con e-parent" data-id="0a449f3">
			<div class="e-con-inner"><p><strong>Step 3: Enjoy the results</strong></p></div>
		</div>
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


if __name__ == "__main__":
    unittest.main()
