import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PODCASTS = (
    'growing-a-140m-plumbing-company-with-charlie-mullins',
    'top-mistakes-construction-business-owners-make-and-how-to-avoid-them-with-jason-graystone',
    'building-a-strong-construction-team-tips-for-successful-recruiting-with-gaelle-blake',
)

class SeoFollowupTests(unittest.TestCase):
    def test_slashless_redirects_precede_platform_normalisation(self):
        config = json.loads((ROOT / 'www/vercel.json').read_text())
        self.assertTrue(config['trailingSlash'])
        self.assertEqual(config.get('bulkRedirectsPath'), 'priority-redirects.json')
        rules = json.loads((ROOT / 'www' / config['bulkRedirectsPath']).read_text())
        # Bulk redirects cannot take a host condition and run before every
        # deployment route, so they are pinned to the .com hosts with fully
        # qualified sources (never fire on developcoaching.com.au).
        hosts = ('https://develop-coaching.com', 'https://www.develop-coaching.com')
        paths = {'/my-story', '/case-study', '/contact-2', '/contact-2/'}
        trades = {'/trades', '/trades-pipeline-diagnostic'}
        social = '/how-to-use-social-media-for-construction-business'
        legacy = '/how-to-use-social-media-for-your-construction-business-in-2023'
        social_paths = {social, legacy, '/blog/2023/06/27' + legacy}
        paths.update(trades | social_paths)
        self.assertEqual(len(rules), len(hosts) * len(paths))
        self.assertEqual({r['source'] for r in rules}, {h + p for h in hosts for p in paths})
        manual = json.loads((ROOT / 'export/manual-redirects.json').read_text())
        for rule in rules:
            path = rule['source'].split('.com', 1)[1]
            expected = '/contact/' if path.startswith('/contact-2') else '/about-greg-wilkes/'
            if path in social_paths:
                expected = '/best-social-media-platforms-for-construction-companies/'
                self.assertEqual(rule['statusCode'], 301)
            elif path in trades:
                expected = '/schedule-a-call/'
                self.assertEqual(rule['statusCode'], 301)
            else:
                self.assertIs(rule['permanent'], True)
            self.assertEqual(rule['destination'], expected)
            self.assertIs(rule['caseSensitive'], True)
            self.assertIs(rule['preserveQueryParams'], True)
            if path.startswith('/contact-2'):
                continue  # priority-only rule (c0f072f); no fallback copy kept
            for existing in (config['redirects'], manual):
                self.assertTrue(any(r['source'] == path and
                                    r['destination'] == rule['destination']
                                    for r in existing))

    def test_redirects_skip_trailing_slash_hop(self):
        for filename in ('export/manual-redirects.json', 'www/vercel.json'):
            data = json.loads((ROOT / filename).read_text())
            rules = data['redirects'] if isinstance(data, dict) else data
            for slug, destination in (('my-story', '/about-greg-wilkes/'),
                                      ('case-study', '/about-greg-wilkes/'),
                                      ('trades', '/schedule-a-call/'),
                                      ('trades-pipeline-diagnostic', '/schedule-a-call/'),
                                      ('how-to-use-social-media-for-construction-business',
                                       '/best-social-media-platforms-for-construction-companies/')):
                for suffix in ('', '/'):
                    matching = [r for r in rules if r['source'] == '/' + slug + suffix]
                    self.assertEqual(len(matching), 1, (filename, slug, suffix))
                    self.assertEqual(matching[0]['destination'], destination)
                    if slug == 'how-to-use-social-media-for-construction-business':
                        self.assertEqual(matching[0]['statusCode'], 301)

    def test_priority_podcast_links(self):
        page = (ROOT / 'www/podcast/index.html').read_text()
        for slug in PODCASTS:
            self.assertIn('href="/podcast/' + slug + '/"', page)
            self.assertTrue((ROOT / 'www/podcast' / slug / 'index.html').is_file())

    def test_testimonial_links_match_existing_videos(self):
        page = (ROOT / 'www/client-wins/index.html').read_text()
        for slug, video in [('brad-testimonial', 'AePCs4liO0Q'),
                            ('stephen-and-ashley-testimonial-2', 'MGAD2pxmNrc')]:
            self.assertIn('href="/' + slug + '/"', page)
            self.assertIn(video, (ROOT / 'www' / slug / 'index.html').read_text())

if __name__ == '__main__':
    unittest.main()
