import unittest

from scripts.simplify_navigation import simplify_main_navigation


class SimplifyNavigationTests(unittest.TestCase):
    def test_uppercase_head_close_receives_navigation_styles(self):
        html = "<html><head></HEAD><body></body></html>"
        result = simplify_main_navigation(html)
        self.assertIn('id="dc-simplified-navigation"', result)
        self.assertIn("</HEAD>", result)

    def test_simplifies_desktop_and_mobile_menus_without_moving_cta(self):
        menu = """
        <ul>
          <li class="menu-item menu-item-7952"><a href="#">Trades</a>
            <ul><li class="menu-item menu-item-8893"><a href="/">Builders</a></li></ul>
          </li>
          <li class="menu-item menu-item-16753"><a href="/5-pillars-free-trainings/">Free Trainings</a></li>
          <li class="menu-item menu-item-9177"><a href="/blog/">Blog</a></li>
          <li class="menu-item menu-item-14446"><a href="/construction-podcast/">Podcast</a></li>
          <li class="menu-item menu-item-9176"><a href="/about-greg-wilkes/">My Story</a></li>
          <li class="menu-item menu-item-9179"><a href="/contact/">Contact</a></li>
        </ul>
        """
        html = '<html><head></head><body>' + menu + menu.replace("<a ", '<a tabindex="-1" ') + '<a class="cta" href="/schedule-a-call/">SCHEDULE A CALL</a></body></html>'

        result = simplify_main_navigation(html)

        self.assertNotIn(">Trades<", result)
        self.assertNotIn(">Blog<", result)
        self.assertNotIn(">Podcast<", result)
        self.assertEqual(result.count(">Five Pillars<"), 2)
        self.assertEqual(result.count('href="/5-pillars-free-trainings/"'), 2)
        self.assertEqual(result.count('href="https://tools.develop-coaching.com"'), 2)
        self.assertEqual(result.count('tabindex="-1">Free Tools</a>'), 1)
        self.assertEqual(result.count(">About Greg<"), 2)
        self.assertEqual(result.count("/schedule-a-call/"), 1)
        self.assertIn(">Contact<", result)
        self.assertEqual(result.count('id="dc-simplified-navigation"'), 1)
        self.assertIn("grid-template-columns: minmax(0, 1fr) auto", result)
        self.assertEqual(simplify_main_navigation(result), result)

    def test_product_links_before_a_submenu_are_not_duplicated(self):
        menu = (
            '<ul class="elementor-nav-menu">'
            '<li class="menu-item-software"><a href="/software/">Software</a></li>'
            '<li class="menu-item-tools"><a href="https://tools.develop-coaching.com">'
            'Free Tools</a></li>'
            '<li>How We Help<ul class="sub-menu"><li>Coaching</li></ul></li>'
            '<li class="menu-item-16753"><a href="/5-pillars-free-trainings/">'
            'Five Pillars</a></li></ul>'
        )
        self.assertEqual(simplify_main_navigation(menu), menu)

    def test_replaces_home_only_when_the_logo_links_home(self):
        menu = (
            '<ul><li class="menu-item-9180"><a href="/">Home</a></li>'
            '<li class="menu-item-software"><a href="/software/">Software</a></li>'
            '<li class="menu-item-16753"><a href="/5-pillars-free-trainings/">'
            'Free Resources</a></li></ul>'
        )
        self.assertIn(">Home</a>", simplify_main_navigation(menu))
        logo = '<div class="elementor-element-f54cf12"><a href="/">Logo</a></div>'
        result = simplify_main_navigation(logo + menu)
        self.assertNotIn(">Home</a>", result)
        self.assertIn(logo, result)
        self.assertEqual(result.count(">Software</a>"), 1)
        self.assertEqual(result.count(">Free Tools</a>"), 1)
        self.assertIn('href="/5-pillars-free-trainings/">Five Pillars</a>', result)
        self.assertEqual(simplify_main_navigation(result), result)

    def test_leaves_podcast_and_blog_content_links_untouched(self):
        html = '<main><a href="/blog/">Blog</a><a href="/construction-podcast/">Podcast</a></main>'
        self.assertEqual(simplify_main_navigation(html), html)

    def test_desktop_flag_widgets_keep_their_intended_width(self):
        html = "<html><head></head><body></body></html>"
        result = simplify_main_navigation(html)
        desktop_style = result.split("@media (max-width: 767px)", 1)[0]
        mobile_style = result.split("@media (max-width: 767px)", 1)[1]

        self.assertIn(".elementor-element-760db8b", desktop_style)
        self.assertIn(".elementor-element-a45c51e", desktop_style)
        self.assertIn("flex: 0 0 60px !important", desktop_style)
        self.assertIn("width: 60px !important", desktop_style)
        self.assertIn("max-width: 60px !important", desktop_style)
        self.assertNotIn(".elementor-element-760db8b", mobile_style)
        self.assertNotIn(".elementor-element-a45c51e", mobile_style)


if __name__ == "__main__":
    unittest.main()
