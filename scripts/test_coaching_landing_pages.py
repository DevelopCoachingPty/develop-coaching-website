"""Keep the published landing pages and their FAQ answers in sync."""
import json
import re
import unittest
from pathlib import Path

from scripts.install_structured_data import extract_faqs, faq_questions, install


class CoachingLandingPages(unittest.TestCase):
    def test_visible_questions_match_published_schema(self):
        root = Path(__file__).resolve().parents[1]
        for slug, count in (("business-coaching-for-construction", 6), ("trade-business-coach", 5)):
            with self.subTest(slug=slug):
                path = root / "www" / slug / "index.html"
                page = path.read_text()
                self.assertEqual(len(re.findall(r"<h1\b", page)), 1)
                self.assertEqual(install(page, path=path), page)
                block = re.search(r'class="rank-math-schema-pro">(.*?)</script>', page, re.S)
                article = next(node for node in json.loads(block[1])["@graph"] if node["@type"] == "BlogPosting")
                visible = extract_faqs(page)
                self.assertEqual(len(visible), count)
                self.assertEqual(article["subjectOf"][0]["mainEntity"], faq_questions(visible))
