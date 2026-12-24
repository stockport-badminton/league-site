// The Direct Badminton half of the shuttle-price scraper, against saved pages.
//
// The scraper moved from cheerio to htmlparser2 + domutils on 24 Dec 2026 (cheerio 1.2 pins
// parse5 7 and domutils 3, which carry advisories with no fix on that line). expected.json
// is what the cheerio version produced from these pages. The htmlparser2 version gave the
// same on all 27 pages saved that day (9 brand pages, 18 products); these are three of them,
// with script and style bodies removed and whitespace between tags collapsed.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { productLinks, parseDBProduct } = require('../../utils/shuttle-scraper');

const dir = path.join(__dirname, '..', 'fixtures', 'directbadminton');
const page = name => zlib.gunzipSync(fs.readFileSync(path.join(dir, `${name}.html.gz`))).toString('utf8');
const expected = require(path.join(dir, 'expected.json'));

describe('shuttle scraper: Direct Badminton pages', () => {
  it('finds the product links on a brand page, in page order', () => {
    const links = productLinks(page('brand-yonex'));
    expect(links).toEqual(expected['brand-yonex.html']);
    expect(links).toContain('/yonex-as-40-feather-badminton-shuttlecocks-speed-78-3B5D9');
    expect(links.every(l => !l.includes('string') && !l.includes('reel'))).toBe(true);
  });

  it('reads a product page: name, brand, image and the volume price table', () => {
    const urlPath = '/yonex-as-40-feather-badminton-shuttlecocks-speed-78-3B5D9';
    const product = parseDBProduct(page('product-yonex-as-40'), urlPath);
    expect(product).toEqual(expected['product-yonex-as-40.html']);
    expect(product).toMatchObject({
      name: 'Yonex AS 40 Feather Badminton Shuttlecocks (Speed 78)',
      brand: 'Yonex',
      url: 'https://www.directbadminton.co.uk' + urlPath,
      has_volume_pricing: true,
    });
    expect(product.price_tiers).toHaveLength(8);
    expect(product.single_tube_price).toBe(product.price_tiers[0].price_per_tube);
    expect(product.image_url).toMatch(/^https:\/\//);
  });

  it('returns null for a product page with no quantity price table', () => {
    expect(expected['product-yehlex-championship.html']).toBeNull();
    expect(parseDBProduct(page('product-yehlex-championship'), '/yehlex-championship-badminton-shuttlecocks-speed-78-1D46')).toBeNull();
  });

  it('returns null for a page with no heading, and skips nylon shuttles by name', () => {
    expect(parseDBProduct('<html><body><p>Not found</p></body></html>', '/x-AA')).toBeNull();
    const nylon = '<h1>Yonex Mavis 350 Nylon</h1><table><tr><td>Quantity</td><td></td><td>Price</td></tr>' +
      '<tr><td>1 - 4</td><td></td><td>£10.00</td></tr></table>';
    expect(parseDBProduct(nylon, '/yonex-mavis-350-AB')).toBeNull();
  });
});
