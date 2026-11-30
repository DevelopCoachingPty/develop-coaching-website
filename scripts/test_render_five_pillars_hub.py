import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from scripts.modernise_footer import modernise_footer  # noqa: E402


PHONE_MEDIA_RE = re.compile(r'@media\s*\(\s*max-width:\s*767px\s*\)\s*\{')
FOOTER_RULE_RE = re.compile(
    r'(?:^|[{};])\s*\.fp-footer\s*\{[^{}]*?\bpadding-bottom\s*:\s*80px\s*(?:!important\s*)?(?:;|\})'
)


def phone_blocks(css):
    """Bodies of every @media (max-width: 767px) block, comments removed."""
    css = re.sub(r'/\*.*?\*/', '', css, flags=re.S)
    for match in PHONE_MEDIA_RE.finditer(css):
        depth, start = 1, match.end()
        for i in range(start, len(css)):
            if css[i] == '{':
                depth += 1
            elif css[i] == '}':
                depth -= 1
                if depth == 0:
                    yield css[start:i]
                    break


def has_phone_footer_clearance(css):
    """True only when .fp-footer gets 80px bottom padding inside the phone block."""
    return any(FOOTER_RULE_RE.search(body) for body in phone_blocks(css))


class RenderFivePillarsHubTests(unittest.TestCase):
    def test_phone_footer_has_clearance_for_chat(self):
        for path in ('content/_five-pillars-hub.css', 'www/5-pillars-free-trainings/index.html'):
            with self.subTest(path=path):
                css = (ROOT / path).read_text()
                self.assertTrue(has_phone_footer_clearance(css))

    def test_phone_footer_check_stays_inside_the_media_block(self):
        inside = (
            '@media (max-width: 767px) {\n  .fp-wrap { width: 100%; }\n'
            '  /* chat bubble clearance */\n'
            '  .fp-footer { color: #fff; /* bubble */ padding-bottom: 80px; margin: 0 }\n}\n'
        )
        last_declaration = '@media (max-width: 767px) {\n  .fp-footer { padding-bottom: 80px }\n}\n'
        after = '@media (max-width: 767px) {\n  .fp-wrap { width: 100%; }\n}\n.fp-footer { padding-bottom: 80px; }\n'
        before = '.fp-footer { padding-bottom: 80px; }\n@media (max-width: 767px) {\n  .fp-wrap { width: 100%; }\n}\n'
        other_media = (
            '@media (max-width: 767px) {\n  .fp-wrap { width: 100%; }\n}\n'
            '@media (max-width: 1024px) {\n  .fp-footer { padding-bottom: 80px; }\n}\n'
        )
        commented_out = '@media (max-width: 767px) {\n  /* .fp-footer { padding-bottom: 80px; } */\n}\n'
        other_selector = '@media (max-width: 767px) {\n  .fp-footer__top { padding-bottom: 80px; }\n}\n'
        self.assertTrue(has_phone_footer_clearance(inside))
        self.assertTrue(has_phone_footer_clearance(last_declaration))
        for css in (after, before, other_media, commented_out, other_selector):
            with self.subTest(css=css):
                self.assertFalse(has_phone_footer_clearance(css))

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
