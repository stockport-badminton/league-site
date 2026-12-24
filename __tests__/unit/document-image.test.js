// Pulling the photo out of a document scorecard.
//
// THE FIXTURES ARE GENERATED — `__tests__/fixtures/make-document-fixtures.js` builds them,
// and that file explains why at length. Briefly: the first version of this test used real
// scorecards from the bucket, until one was rendered and turned out to be a filled card
// carrying twelve players' names and both captains' signatures.
//
// Generated does not mean naive. An earlier extractor passed against hand-made files and
// managed 48% against the real corpus, because PDF dictionary keys are unordered and
// Acrobat writes `/Filter[/FlateDecode/DCTDecode]`. Both of those shapes now have a
// fixture built deliberately to carry them, named after the shape — which is stronger than
// a real card that happens to have one, since you cannot tell which by looking at it.
//
// `scorecard-pdf-flate.pdf` is the exception: a real file, kept because it is a BLANK
// league form with nothing personal on it.

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const zlib = require('zlib');
const { flatePattern } = require('../fixtures/flate-pattern');
const { extractEmbeddedImage, isRefusedArchive, sniff } = require('../../utils/documentImage');

const fixture = n => fs.readFileSync(path.join(__dirname, '..', 'fixtures', n));

describe('extractEmbeddedImage', () => {
  // A .docx scorecard is word/media/image1.* and an empty document. Bytes come out
  // untouched, so there is no re-encode and no quality loss.
  it.each([
    ['scorecard-docx-jpeg.docx', 'image/jpeg'],
    ['scorecard-docx-png.docx', 'image/png'],
  ])('extracts the pasted photo from %s', async (name, type) => {
    const got = await extractEmbeddedImage(fixture(name), name);
    expect(got).not.toBeNull();
    expect(got.contentType).toBe(type);
    expect(got.source).toBe('docx');
    // It must be a real image, not just bytes that survived.
    const meta = await sharp(got.buffer).metadata();
    expect(meta.width).toBe(600);
    expect(meta.height).toBe(400);
  });

  it('extracts a jpeg straight out of a /DCTDecode pdf', async () => {
    const got = await extractEmbeddedImage(fixture('scorecard-pdf-dct.pdf'), 'card.pdf');
    expect(got).not.toBeNull();
    expect(got.contentType).toBe('image/jpeg');
    expect(got.source).toBe('pdf');
    const meta = await sharp(got.buffer).metadata();
    expect(meta.width).toBe(600);
  });

  // Bug 1, and the bigger half of 48% -> 65%. A PDF dictionary is unordered, so `/Filter`
  // is allowed to come before `/Subtype /Image`. Scanning forwards from the /Subtype match
  // finds no filter and skips a perfectly good jpeg.
  it('finds the image when /Filter is written before /Subtype', async () => {
    const got = await extractEmbeddedImage(fixture('scorecard-pdf-dct-keys-reordered.pdf'), 'card.pdf');
    expect(got).not.toBeNull();
    expect(got.contentType).toBe('image/jpeg');
    const meta = await sharp(got.buffer).metadata();
    expect(meta.width).toBe(600);
  });

  // Bug 3, and the last of the codec failures: `stream` followed by a BARE CR, plus the
  // filter as a one-element array. 21 real files, all of them one page, one image and
  // /DCTDecode — the precise case Phase 1 claims — extracting nothing because the regex
  // that finds a stream insisted on a \n.
  it('handles a bare CR after the stream keyword', async () => {
    const got = await extractEmbeddedImage(fixture('scorecard-pdf-dct-bare-cr.pdf'), 'card.pdf');
    expect(got).not.toBeNull();
    expect(got.contentType).toBe('image/jpeg');
    const meta = await sharp(got.buffer).metadata();
    expect(meta.width).toBe(600);
  });

  // Bug 2. Acrobat zlibs the jpeg, so the stream bytes are not a jpeg and bailing on any
  // filter array was half right — one inflate and they are.
  it('inflates a /Filter[/FlateDecode /DCTDecode] chain', async () => {
    const got = await extractEmbeddedImage(fixture('scorecard-pdf-flate-over-dct.pdf'), 'card.pdf');
    expect(got).not.toBeNull();
    expect(got.contentType).toBe('image/jpeg');
    const meta = await sharp(got.buffer).metadata();
    expect(meta.width).toBe(600);
  });

  // ── /FlateDecode: raw pixels (HARD-29) ──
  //
  // A predictor or channel mistake makes a valid jpeg full of static, so "an image came
  // out" proves nothing. The generated shapes carry `flatePattern`, recomputed here and
  // compared pixel by pixel (jpeg is lossy, so on average, with a bound a misread could
  // never meet). The real blank form was also checked by eye.
  async function meanError(got, channels) {
    const { data, info } = await sharp(got.buffer).raw().toBuffer({ resolveWithObject: true });
    const want = flatePattern(info.width, info.height, channels);
    let sum = 0;
    for (let i = 0, j = 0; j < want.length; i += info.channels, j += channels) {
      for (let c = 0; c < channels; c++) sum += Math.abs(data[i + c] - want[j + c]);
    }
    return sum / want.length;
  }

  it('reads the real /FlateDecode form: RGB, no predictor', async () => {
    const got = await extractEmbeddedImage(fixture('scorecard-pdf-flate.pdf'), 'card.pdf');
    expect(got).toMatchObject({ contentType: 'image/jpeg', extension: 'jpg' });
    const img = sharp(got.buffer);
    expect(await img.metadata()).toMatchObject({ width: 652, height: 934 });
    // The top-left margin is white paper. Misread rows would make it noise.
    // Cropped to a buffer first: `.extract().stats()` measures the whole image.
    const crop = await sharp(got.buffer).extract({ left: 0, top: 0, width: 140, height: 40 }).toBuffer();
    const margin = await sharp(crop).stats();
    for (const ch of margin.channels) {
      expect(ch.mean).toBeGreaterThan(245);
      expect(ch.stdev).toBeLessThan(8);
    }
  });

  it.each([
    ['scorecard-pdf-flate-png-predictor.pdf', 3],
    ['scorecard-pdf-flate-tiff-predictor.pdf', 3],
    ['scorecard-pdf-flate-gray-icc.pdf', 1],
  ])('reads %s pixel for pixel', async (name, channels) => {
    const got = await extractEmbeddedImage(fixture(name), 'card.pdf');
    expect(got).toMatchObject({ contentType: 'image/jpeg' });
    expect(await sharp(got.buffer).metadata()).toMatchObject({ width: 600, height: 400 });
    expect(await meanError(got, channels)).toBeLessThan(4);
  });

  // The same file with its dictionary edited. Byte offsets in the xref go stale, which
  // the extractor never reads.
  const edited = (name, from, to) => {
    const s = fixture(name).toString('latin1');
    if (!s.includes(from)) throw new Error(`${from} not in ${name}`);
    return Buffer.from(s.replace(from, to), 'latin1');
  };

  // `/ColorSpace 9 0 R`, object 9 being `[/ICCBased 10 0 R]`: how macOS writes an iPhone
  // photo saved as a PDF, and the one filled /FlateDecode card in the corpus (Dec 2026).
  // The real file carries names, so the shape is rebuilt from the greyscale fixture.
  it('follows a colour space given by reference to an ICC array', async () => {
    const pdf = edited('scorecard-pdf-flate-gray-icc.pdf', '/ColorSpace [/ICCBased 6 0 R]', '/ColorSpace 7 0 R');
    const s = pdf.toString('latin1');
    const at = s.lastIndexOf('xref');
    const withRef = Buffer.from(s.slice(0, at) + '7 0 obj\n[ /ICCBased 6 0 R ]\nendobj\n' + s.slice(at), 'latin1');
    const got = await extractEmbeddedImage(withRef, 'card.pdf');
    expect(got).toMatchObject({ contentType: 'image/jpeg' });
    expect(await meanError(got, 1)).toBeLessThan(4);
  });

  it('refuses dimensions over the cap before inflating anything', async () => {
    const inflate = jest.spyOn(zlib, 'inflateSync');
    try {
      const pdf = edited('scorecard-pdf-flate-gray-icc.pdf', '/Width 600 /Height 400', '/Width 9000 /Height 9000');
      expect(await extractEmbeddedImage(pdf, 'card.pdf')).toBeNull();
      expect(inflate).not.toHaveBeenCalled();
    } finally {
      inflate.mockRestore();
    }
  });

  // The bomb: a small stream that inflates far past the image it declares. The inflate
  // stops at the declared size, so nothing near 70MB is ever held.
  it('refuses a stream that inflates past its declared image, without holding it', async () => {
    const bomb = zlib.deflateSync(Buffer.alloc(70 * 1024 * 1024));
    const s = fixture('scorecard-pdf-flate-gray-icc.pdf').toString('latin1');
    const start = s.indexOf('stream\n', s.indexOf('/ICCBased')) + 'stream\n'.length;
    const end = s.indexOf('\nendstream', start);
    const pdf = Buffer.concat([
      Buffer.from(s.slice(0, start), 'latin1'), bomb, Buffer.from(s.slice(end), 'latin1'),
    ]);
    expect(bomb.length).toBeLessThan(200 * 1024);
    const inflate = jest.spyOn(zlib, 'inflateSync');
    try {
      expect(await extractEmbeddedImage(pdf, 'card.pdf')).toBeNull();
      expect(inflate.mock.calls[0][1].maxOutputLength).toBe(600 * 400 + 1);
    } finally {
      inflate.mockRestore();
    }
  });

  it.each([
    ['a stream shorter than its image', 'scorecard-pdf-flate-gray-icc.pdf', '/Height 400', '/Height 401'],
    ['predictor columns that disagree with /Width', 'scorecard-pdf-flate-png-predictor.pdf', '/Columns 600', '/Columns 601'],
    ['a CMYK image', 'scorecard-pdf-flate-tiff-predictor.pdf', '/DeviceRGB', '/DeviceCMYK'],
    ['an unknown predictor', 'scorecard-pdf-flate-tiff-predictor.pdf', '/Predictor 2', '/Predictor 7'],
    ['a /Decode array', 'scorecard-pdf-flate.pdf', '/Interpolate false', '/Decode [1 0 1 0 1 0]'],
  ])('declines %s rather than guessing', async (_, name, from, to) => {
    expect(await extractEmbeddedImage(edited(name, from, to), 'card.pdf')).toBeNull();
  });

  // CamScanner adds a "Scanned with CamScanner" badge as a second image. Refusing every
  // two-image PDF cost a Messer card its photo on 21 Oct 2026.
  it('takes the photo and ignores a small badge beside it', async () => {
    const got = await extractEmbeddedImage(fixture('scorecard-pdf-dct-with-badge.pdf'), 'card.pdf');
    expect(got).not.toBeNull();
    const meta = await sharp(got.buffer).metadata();
    expect([meta.width, meta.height]).toEqual([600, 400]);
  });

  // ...but a page sliced into similar-sized pieces is still a guess, so still declined.
  it('declines two images of similar size rather than picking one', async () => {
    await expect(extractEmbeddedImage(fixture('scorecard-pdf-dct-sliced.pdf'), 'card.pdf'))
      .resolves.toBeNull();
  });

  it('trusts the bytes over the extension', async () => {
    // The image inside is a png regardless of what anything is called.
    const got = await extractEmbeddedImage(fixture('scorecard-docx-png.docx'), 'card.docx');
    expect(got.contentType).toBe('image/png');
  });

  it('never throws on rubbish', async () => {
    for (const [buf, name] of [
      [Buffer.from('not a document'), 'card.pdf'],
      [Buffer.from('PK truncated'), 'card.docx'],
      [Buffer.alloc(0), 'card.pdf'],
      [Buffer.from('%PDF-1.4 no images here'), 'card.pdf'],
    ]) {
      // "Never throws" became "never rejects" when this went async for the CCITT case:
      // a synchronous toThrow() against a promise passes for the wrong reason, because the
      // call returns a promise rather than throwing however badly it fails.
      await expect(extractEmbeddedImage(buf, name)).resolves.toBeNull();
    }
  });

  it('does not treat an old binary .doc as a zip', async () => {
    // The OLE2 magic that starts a legacy .doc — not PK, and not handled.
    const ole2 = Buffer.from('d0cf11e0a1b11ae1', 'hex');
    expect(await extractEmbeddedImage(ole2, 'card.doc')).toBeNull();
  });
});

// The office-scanner case — HARD-30, 15 of the 127 PDFs on record.
//
// `/CCITTFaxDecode` is not decoded here. CCITT Group 3/4 IS a TIFF compression scheme, so
// the bytes are copied out of the PDF untouched, given a minimal TIFF header, and handed to
// sharp — which reaches libtiff, which decodes it. No new dependency, and no Ghostscript,
// which is the rule HARD-25 established and this had to keep.
//
// The fixture is generated, like the others. The specimen that prompted the work is a
// filled card carrying twelve players' names and both captains' signatures and this
// repository is public — the mistake `make-document-fixtures.js` records having already
// been made and reversed once.
describe('a /CCITTFaxDecode scan', () => {
  it('extracts it as a jpeg', async () => {
    const got = await extractEmbeddedImage(fixture('scorecard-pdf-ccitt-g4.pdf'), 'card.pdf');

    expect(got).not.toBeNull();
    expect(got.contentType).toBe('image/jpeg');
    // The bytes really are a jpeg, not just labelled one — FF D8 is the magic.
    expect(got.buffer[0]).toBe(0xFF);
    expect(got.buffer[1]).toBe(0xD8);
  });

  it('decodes to the dimensions the PDF declared', async () => {
    const got = await extractEmbeddedImage(fixture('scorecard-pdf-ccitt-g4.pdf'), 'card.pdf');
    const meta = await require('sharp')(got.buffer).metadata();
    expect([meta.width, meta.height]).toEqual([400, 560]);
  });

  // The fixture is TWO pages with one image, which is what a duplex scanner produces and
  // what the real specimen was. `fromPdf` used to refuse any multi-page PDF outright —
  // "picking one is a guess" — which is true of multiple IMAGES and not of multiple pages.
  // That rule alone cost a captain a week.
  it('handles two pages when only one of them carries an image', async () => {
    const pdf = fixture('scorecard-pdf-ccitt-g4.pdf').toString('latin1');
    const pages = (pdf.match(/\/Type\s*\/Page[^s]/g) || []).length;
    const images = (pdf.match(/\/Subtype\s*\/Image/g) || []).length;
    expect(pages).toBe(2);
    expect(images).toBe(1);

    await expect(extractEmbeddedImage(fixture('scorecard-pdf-ccitt-g4.pdf'), 'card.pdf'))
      .resolves.not.toBeNull();
  });

  // The guard that keeps multi-page honest: a TYPED document with a logo is one image and
  // several pages too, and its image is not the scorecard. Fonts are the signature —
  // every document scorecard on record has none, being a photograph with a wrapper.
  it('still declines a multi-page document that contains text', async () => {
    const withFont = Buffer.from(
      fixture('scorecard-pdf-ccitt-g4.pdf').toString('latin1')
        .replace('/Type /Catalog', '/Type /Font /Type /Catalog'), 'latin1');

    await expect(extractEmbeddedImage(withFont, 'card.pdf')).resolves.toBeNull();
  });
});

describe('isRefusedArchive', () => {
  // Never a supported scorecard: the one zip in the bucket has no row pointing at it, so
  // nothing ever displayed it, and unpacking archives from an unauthenticated endpoint is
  // a different risk class.
  it.each([['card.zip'], ['card.ZIP'], ['card.rar'], ['card.tar'], ['card.gz']])
    ('refuses %s', n => expect(isRefusedArchive(n)).toBe(true));

  it.each([['card.pdf'], ['card.docx'], ['card.jpg'], ['card.heic']])
    ('allows %s', n => expect(isRefusedArchive(n)).toBe(false));
});

describe('sniff', () => {
  it.each([
    [[0xff, 0xd8, 0xff], 'image/jpeg'],
    [[0x89, 0x50, 0x4e, 0x47], 'image/png'],
    [[0x47, 0x49, 0x46, 0x38], 'image/gif'],
  ])('recognises %s', async (bytes, type) => {
    expect(sniff(Buffer.from(bytes)).type).toBe(type);
  });

  it('returns null for something that is not an image', async () => {
    expect(sniff(Buffer.from('%PDF-1.4'))).toBeNull();
  });
});
