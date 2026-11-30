import subprocess
import tempfile
import unittest
from pathlib import Path

from scripts.modernise_footer import modernise_footer


ROOT = Path(__file__).resolve().parents[1]


# Only whole "selector { ... }" rules may sit between the media query's opening
# brace and the footer rule, so the match cannot run past the block's closing
# brace into rules that apply at every width. A selector must start with a
# non-space character so each rule splits only one way (no runaway backtracking).
PHONE_FOOTER_CLEARANCE = (
    r'@media \(max-width: 767px\)\s*\{(?:\s*[^{}\s][^{}]*\{[^{}]*\})*?'
    r'\s*\.fp-footer\s*\{\s*padding-bottom: 80px;\s*\}'
)


class RenderFivePillarsHubTests(unittest.TestCase):
    def test_phone_footer_has_clearance_for_chat(self):
        for path in ('content/_five-pillars-hub.css', 'www/5-pillars-free-trainings/index.html'):
            with self.subTest(path=path):
                css = (ROOT / path).read_text()
                self.assertRegex(css, PHONE_FOOTER_CLEARANCE)

    def test_phone_footer_check_stays_inside_the_media_block(self):
        inside = '@media (max-width: 767px) {\n  .fp-wrap { width: 100%; }\n  .fp-footer { padding-bottom: 80px; }\n}\n'
        outside = '@media (max-width: 767px) {\n  .fp-wrap { width: 100%; }\n}\n.fp-footer { padding-bottom: 80px; }\n'
        self.assertRegex(inside, PHONE_FOOTER_CLEARANCE)
        self.assertNotRegex(outside, PHONE_FOOTER_CLEARANCE)

    def test_renderer_removes_shared_footer_added_earlier_in_build(self):
        legacy = """<html><head></head><body class="page">
<main><p>Legacy hub</p></main>
<footer data-elementor-id="9008" class="elementor-location-footer">Legacy footer</footer>
</body></html>"""
        modernised = modernise_footer(
            legacy, "5-pillars-free-trainings/index.html"
        )
        self.assertIn("data-dc-modern-footer", modernised)

        with tempfile.TemporaryDirectory() as directory:
            temp = Path(directory)
            hub = temp / "hub.html"
            markup = temp / "markup.html"
            css = temp / "hub.css"
            hub.write_text(modernised, encoding="utf-8")
            markup.write_text(
                '<main class="fp-hub"><section class="fp-book">Price $& $1</section>'
                '<footer class="fp-footer"></footer></main>',
                encoding="utf-8",
            )
            css.write_text('.fp-hub{display:block}.price:after{content:"$& $1"}', encoding="utf-8")
            script = (
                "const {renderHub}=require("
                + repr(str(ROOT / "scripts/render_five_pillars_hub.js"))
                + ");renderHub({hubPath:"
                + repr(str(hub))
                + ",markupPath:"
                + repr(str(markup))
                + ",cssPath:"
                + repr(str(css))
                + "});"
            )
            subprocess.run(["node", "-e", script], check=True)
            result = hub.read_text(encoding="utf-8")

        self.assertIn('class="fp-footer"', result)
        self.assertIn("Price $& $1", result)
        self.assertIn('content:"$& $1"', result)
        self.assertNotIn("data-dc-modern-footer", result)
        self.assertNotIn('class="dc-book-award"', result)
        self.assertNotIn('id="dc-modern-footer"', result)


if __name__ == "__main__":
    unittest.main()
