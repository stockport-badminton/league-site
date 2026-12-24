// The navbar is fixed-top and the page leaves room for one line of it (body padding-top).
// When its items wrap onto a second line the bar grows to 80px and covers the top 24px of
// every page. Until 24 Dec 2026 that happened from 768px to 1279px wide, and to 1365px with
// the Admin menu showing — which takes in the 1272–1280px Windows laptops (a 1920px screen
// at 150%) that captains and secretaries file results from. So: the short "SDBL" name until
// 1400px, and the phone menu below 992px.
//
// The dev server's mock user is a superadmin, so the Admin menu is there: the widest bar
// there is. A new top-level menu item that pushes it onto two lines fails here.
const { test, expect } = require('@playwright/test');
const { readOnly } = require('./helpers/read-only');

const WIDTHS = [375, 768, 900, 991, 992, 1100, 1199, 1200, 1272, 1280, 1366, 1399, 1400, 1440, 1920];

for (const width of WIDTHS) {
  test(`the navbar fits the room the page leaves for it at ${width}px`, async ({ page, baseURL }) => {
    const guard = await readOnly(page, baseURL);
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/rules');

    const { bar, room, spare } = await page.evaluate(() => {
      const box = document.querySelector('.navbar > .container-fluid');
      const cs = getComputedStyle(box);
      const brand = document.querySelector('.navbar-brand');
      const items = [...document.querySelectorAll('.navbar-collapse > ul > li')]
        .reduce((sum, li) => sum + li.getBoundingClientRect().width, 0);
      return {
        bar: document.querySelector('.navbar').getBoundingClientRect().height,
        room: parseFloat(getComputedStyle(document.body).paddingTop),
        spare: box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
          - brand.getBoundingClientRect().width - parseFloat(getComputedStyle(brand).marginRight) - items,
      };
    });
    expect(bar, `navbar ${bar}px tall, page leaves ${room}px`).toBeLessThanOrEqual(room + 1);
    // Fitting by a pixel here is not fitting: Bootstrap 5 uses the system's own font, and
    // Segoe UI on a Windows laptop is not the width of what this browser draws.
    if (width >= 992) expect(spare, 'spare width on the bar').toBeGreaterThanOrEqual(40);

    // Below 992px the items are behind the toggler; from 992px they are all on the bar.
    await expect(page.locator('.navbar-toggler')).toBeVisible({ visible: width < 992 });
    guard.assertNoWrites();
  });
}
