#!/usr/bin/env node
/**
 * Generate the document-scorecard fixtures.
 *
 *   node __tests__/fixtures/make-document-fixtures.js
 *
 * WHY THESE ARE GENERATED RATHER THAN REAL
 *
 * The obvious fixtures are real scorecards from the bucket, and the first version of this
 * used them — until one was rendered and turned out to be a filled card carrying twelve
 * players' names and both captains' signatures. A git repository is forever and possibly
 * public, so that is not a thing to commit.
 *
 * Generating them is not a compromise here, it is better: each file exists to carry ONE
 * structural shape, named after it, and the shapes are exactly the ones that broke the
 * extractor when it was written. A real scorecard carries a shape incidentally and you
 * cannot tell which by looking.
 *
 * `scorecard-pdf-flate.pdf` is NOT generated — it is a real file, kept because it is a
 * BLANK league form with nothing personal on it. It is raw pixel data (/FlateDecode, RGB,
 * no predictor), which Phase 1 declined and HARD-29 reads; the other raw-pixel shapes
 * are generated below.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const sharp = require('sharp');

const OUT = __dirname;

// Something clearly a fixture, so nobody mistakes one for league data.
async function testImage(format) {
  const svg = Buffer.from(
    '<svg width="600" height="400" xmlns="http://www.w3.org/2000/svg">' +
    '<rect width="600" height="400" fill="#ffffff"/>' +
    '<rect x="20" y="20" width="560" height="360" fill="none" stroke="#002060" stroke-width="3"/>' +
    '<text x="300" y="190" font-family="sans-serif" font-size="34" fill="#002060" ' +
    'text-anchor="middle">TEST FIXTURE</text>' +
    '<text x="300" y="235" font-family="sans-serif" font-size="20" fill="#626b7d" ' +
    'text-anchor="middle">not a real scorecard</text></svg>');
  const img = sharp(svg);
  return format === 'png' ? img.png().toBuffer() : img.jpeg({ quality: 85 }).toBuffer();
}

// --- docx -------------------------------------------------------------------
// Built with the `docx` package, which is already a dependency, so these are real Word
// files with the image at word/media/ exactly as Word itself writes it.
async function writeDocx(name, format) {
  const docx = require('docx');
  const image = await testImage(format);
  const doc = new docx.Document({
    sections: [{
      children: [new docx.Paragraph({
        children: [new docx.ImageRun({
          data: image,
          transformation: { width: 600, height: 400 },
          type: format === 'png' ? 'png' : 'jpg',
        })],
      })],
    }],
  });
  const buf = await docx.Packer.toBuffer(doc);
  fs.writeFileSync(path.join(OUT, name), buf);
  return buf.length;
}

// --- pdf --------------------------------------------------------------------
//
// Hand-built, because the point of each is its dictionary, and no library will emit a
// deliberately awkward one. Minimal but valid: catalog, pages, one page, the image
// XObject, a content stream that draws it.
// A two-page CCITT Group 4 scan — the office-scanner case (HARD-30).
//
// Generated, like the rest, and for the reason at the top of this file: the specimen that
// prompted the work is a filled card carrying twelve players' names and both captains'
// signatures, and this repository is public. The structural facts are what matter and they
// are all here — `/CCITTFaxDecode`, K=-1, one strip, BlackIs1 absent, and **two pages with
// one image**, which is the duplex scanner giving you the blank back of the sheet.
//
// ImageMagick does the G4 encoding because `sharp` will not write CCITT without 1-bit
// input and this is a dev script, not production. Nothing in the app shells out for this —
// extraction rewraps the bytes and lets libtiff decode them.
function buildCcittPdf(ccitt, width, height) {
  const objects = [];
  const add = body => { objects.push(body); return objects.length; };

  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>');
  add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
      '/Resources << /XObject << /Im0 6 0 R >> >> /Contents 5 0 R >>');
  add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
      '/Resources << >> /Contents 7 0 R >>');     // the blank back of the sheet
  const content = Buffer.from(`q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`);
  add({ dict: '<< /Length ' + content.length + ' >>', stream: content });
  add({
    dict: '<< /Type /XObject /Subtype /Image ' +
          `/Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 1 ` +
          '/Filter /CCITTFaxDecode ' +
          `/DecodeParms << /K -1 /Columns ${width} /Rows ${height} /BlackIs1 false >> ` +
          '/Length ' + ccitt.length + ' >>',
    stream: ccitt,
  });
  add({ dict: '<< /Length 0 >>', stream: Buffer.alloc(0) });

  const chunks = [Buffer.from('%PDF-1.7\n')];
  const offsets = [];
  let pos = chunks[0].length;
  objects.forEach((o, i) => {
    offsets.push(pos);
    const head = Buffer.from((i + 1) + ' 0 obj\n');
    const body = typeof o === 'string'
      ? Buffer.from(o + '\nendobj\n')
      : Buffer.concat([Buffer.from(o.dict + '\nstream\n'), o.stream, Buffer.from('\nendstream\nendobj\n')]);
    chunks.push(head, body);
    pos += head.length + body.length;
  });
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach(o => { xref += String(o).padStart(10, '0') + ' 00000 n \n'; });
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref));
  return Buffer.concat(chunks);
}

// Pull the CCITT strip straight back out of a Group 4 TIFF.
function ccittFromTiff(tiff) {
  const rd16 = o => tiff.readUInt16LE(o);
  const rd32 = o => tiff.readUInt32LE(o);
  const ifd = rd32(4);
  const tags = {};
  for (let i = 0; i < rd16(ifd); i++) {
    const e = ifd + 2 + i * 12;
    const tag = rd16(e), type = rd16(e + 2);
    tags[tag] = type === 3 ? rd16(e + 8) : rd32(e + 8);
  }
  return { bytes: tiff.subarray(tags[273], tags[273] + tags[279]), width: tags[256], height: tags[257] };
}

// The raw-pixel fixtures' picture: gradients with a checkerboard over them, so a row
// shifted by a predictor mistake or a wrong channel count is nowhere near it.
// __tests__/unit/document-image.test.js recomputes it to compare against.
const { flatePattern } = require('./flate-pattern');

// The encoder's side of the predictors that utils/documentImage.js undoes.
function pngFilter(raw, rowBytes, bpp, height) {
  const out = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const type = y % 5;
    out[y * (rowBytes + 1)] = type;
    for (let x = 0; x < rowBytes; x++) {
      const cur = raw[y * rowBytes + x];
      const a = x >= bpp ? raw[y * rowBytes + x - bpp] : 0;
      const b = y > 0 ? raw[(y - 1) * rowBytes + x] : 0;
      const c = x >= bpp && y > 0 ? raw[(y - 1) * rowBytes + x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : (pb <= pc ? b : c)][type];
      out[y * (rowBytes + 1) + 1 + x] = (cur - pred) & 0xff;
    }
  }
  return out;
}

function tiffFilter(raw, rowBytes, bpp, height) {
  const out = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const x = i % rowBytes;
    out[i] = (raw[i] - (x >= bpp ? raw[i - bpp] : 0)) & 0xff;
  }
  return out;
}

// `extra` adds more /DCTDecode images after the content stream, as objects 6, 7, ... —
// CamScanner's badge, or the second half of a sliced scan.
function buildPdf(imageBytes, { filter, reorderKeys, eol, extra = [], imageTail, iccN }) {
  const EOL = eol || '\n';
  const objects = [];
  const add = body => { objects.push(body); return objects.length; };

  const xobjects = ['/Im0 4 0 R', ...extra.map((_, i) => '/Im' + (i + 1) + ' ' + (6 + i) + ' 0 R')];
  const catalog = add('<< /Type /Catalog /Pages 2 0 R >>');
  const pages   = add('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  const page    = add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] ' +
                      '/Resources << /XObject << ' + xobjects.join(' ') + ' >> >> /Contents 5 0 R >>');

  // The dictionary under test. `reorderKeys` puts /Filter BEFORE /Subtype, which is legal
  // (PDF dictionary keys are unordered) and is what an extractor that scans only after
  // /Subtype silently misses.
  const dictParts = reorderKeys
    ? ['/Filter ' + filter, '/Type /XObject', '/Subtype /Image']
    : ['/Type /XObject', '/Subtype /Image', '/Filter ' + filter];
  // `imageTail` replaces the size and colour keys, for the raw-pixel (/FlateDecode)
  // shapes, whose dictionary has to describe the pixels exactly.
  const imageDict = '<< ' + dictParts.join(' ') +
    (imageTail || ' /Width 600 /Height 400 /ColorSpace /DeviceRGB /BitsPerComponent 8 ') +
    '/Length ' + imageBytes.length + ' >>';
  const image   = add({ dict: imageDict, stream: imageBytes });
  const content = Buffer.from('q 600 0 0 400 0 0 cm /Im0 Do Q');
  add({ dict: '<< /Length ' + content.length + ' >>', stream: content });
  // An ICC profile object for `/ColorSpace [/ICCBased 6 0 R]`: only its /N is read, so
  // the profile itself is empty. Object 6, so not with `extra`.
  if (iccN) add({ dict: '<< /N ' + iccN + ' /Length 0 >>', stream: Buffer.alloc(0) });
  for (const x of extra) {
    add({ dict: '<< /Type /XObject /Subtype /Image /Width ' + x.width + ' /Height ' + x.height +
                ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ' + x.bytes.length +
                ' /Filter\n/DCTDecode >>', stream: x.bytes });
  }

  const chunks = [Buffer.from('%PDF-1.4\n')];
  const offsets = [];
  let pos = chunks[0].length;
  objects.forEach((o, i) => {
    offsets.push(pos);
    const head = Buffer.from((i + 1) + ' 0 obj\n');
    let body;
    if (typeof o === 'string') {
      body = Buffer.concat([Buffer.from(o), Buffer.from('\nendobj\n')]);
    } else {
      body = Buffer.concat([
        Buffer.from(o.dict), Buffer.from(EOL + 'stream' + EOL), o.stream,
        Buffer.from(EOL + 'endstream' + EOL + 'endobj' + EOL),
      ]);
    }
    chunks.push(head, body);
    pos += head.length + body.length;
  });

  let xref = 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  offsets.forEach(o => { xref += String(o).padStart(10, '0') + ' 00000 n \n'; });
  xref += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' +
          pos + '\n%%EOF\n';
  chunks.push(Buffer.from(xref));
  return Buffer.concat(chunks);
}

(async () => {
  const sizes = {};
  sizes['scorecard-docx-jpeg.docx'] = await writeDocx('scorecard-docx-jpeg.docx', 'jpeg');
  sizes['scorecard-docx-png.docx']  = await writeDocx('scorecard-docx-png.docx', 'png');

  const jpeg = await testImage('jpeg');

  // The 80% case: the stream IS a jpeg.
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-dct.pdf'),
    buildPdf(jpeg, { filter: '/DCTDecode' }));

  // Same, with /Filter written before /Subtype. Legal, and the shape that held extraction
  // at 48% until the dictionary was parsed properly rather than scanned forwards.
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-dct-keys-reordered.pdf'),
    buildPdf(jpeg, { filter: '/DCTDecode', reorderKeys: true }));

  // The 21-file shape: a bare CR after `stream`, and the filter as a one-element array
  // with spaces inside the brackets. PDF-1.3 from an old scanner driver, which writes CR
  // for every line ending in the file. The spec says CRLF or LF; this says otherwise, and
  // there are 21 of it.
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-dct-bare-cr.pdf'),
    buildPdf(jpeg, { filter: '[ /DCTDecode ]', eol: '\r' }));

  // A jpeg with zlib on top, which Acrobat writes. Bailing on any filter array was right
  // that the raw bytes are not a jpeg, and wrong to give up: one inflate and they are.
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-flate-over-dct.pdf'),
    buildPdf(zlib.deflateSync(jpeg), { filter: '[/FlateDecode /DCTDecode]' }));

  // CamScanner: the photo plus a small "Scanned with CamScanner" badge as a second image,
  // with /Filter and its value on separate lines, as CamScanner writes them. The real one
  // was 240x90 against 1592x2236; this keeps it under 5% of the 600x400 page.
  const badge = await sharp({ create: { width: 120, height: 45, channels: 3, background: '#cccccc' } })
    .jpeg().toBuffer();
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-dct-with-badge.pdf'),
    buildPdf(jpeg, { filter: '/DCTDecode', extra: [{ bytes: badge, width: 120, height: 45 }] }));

  // The shape that must still be refused: a page sliced into pieces of similar size, where
  // keeping the biggest would keep part of the card.
  const half = await sharp(jpeg).extract({ left: 0, top: 0, width: 600, height: 300 }).jpeg().toBuffer();
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-dct-sliced.pdf'),
    buildPdf(jpeg, { filter: '/DCTDecode', extra: [{ bytes: half, width: 600, height: 300 }] }));

  // Raw pixels, deflated (HARD-29). The pattern is `flatePattern`, which the test
  // recomputes, so a predictor or channel mistake shows up as pixels that do not match
  // rather than passing as "an image came out". Plain RGB with no predictor is covered by
  // the real blank form, scorecard-pdf-flate.pdf.
  const W = 600, H = 400;
  const rgb = flatePattern(W, H, 3);
  // PNG predictors, every row's filter type cycling through all five.
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-flate-png-predictor.pdf'),
    buildPdf(zlib.deflateSync(pngFilter(rgb, W * 3, 3, H)), {
      filter: '/FlateDecode',
      imageTail: ' /Width 600 /Height 400 /ColorSpace /DeviceRGB /BitsPerComponent 8 ' +
                 '/DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns 600 >> ',
    }));
  // The TIFF predictor.
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-flate-tiff-predictor.pdf'),
    buildPdf(zlib.deflateSync(tiffFilter(rgb, W * 3, 3, H)), {
      filter: '/FlateDecode',
      imageTail: ' /Width 600 /Height 400 /ColorSpace /DeviceRGB /BitsPerComponent 8 ' +
                 '/DecodeParms << /Predictor 2 /Colors 3 /Columns 600 >> ',
    }));
  // Greyscale, with the colour space given as an ICC profile whose /N says one channel.
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-flate-gray-icc.pdf'),
    buildPdf(zlib.deflateSync(flatePattern(W, H, 1)), {
      filter: '/FlateDecode', iccN: 1,
      imageTail: ' /Width 600 /Height 400 /ColorSpace [/ICCBased 6 0 R] /BitsPerComponent 8 ',
    }));

  // The office-scanner case. ImageMagick encodes G4; see buildCcittPdf above.
  const { execFileSync } = require('child_process');
  const os = require('os');
  const tmp = path.join(os.tmpdir(), 'ccitt-fixture-' + process.pid);
  const bitonal = await sharp({ create: { width: 400, height: 560, channels: 3, background: '#ffffff' } })
    .composite([{ input: Buffer.from(
      '<svg width="400" height="560">' +
      '<rect x="20" y="20" width="360" height="520" fill="none" stroke="black" stroke-width="4"/>' +
      '<text x="40" y="90" font-family="Arial" font-size="26">SCORECARD FIXTURE</text>' +
      '<text x="40" y="150" font-family="Arial" font-size="18">synthetic - no personal data</text>' +
      '</svg>'), top: 0, left: 0 }])
    .png().toBuffer();
  fs.writeFileSync(tmp + '.png', bitonal);
  execFileSync('convert', [tmp + '.png', '-monochrome', '-compress', 'Group4', tmp + '.tiff']);
  const strip = ccittFromTiff(fs.readFileSync(tmp + '.tiff'));
  fs.writeFileSync(path.join(OUT, 'scorecard-pdf-ccitt-g4.pdf'),
    buildCcittPdf(strip.bytes, strip.width, strip.height));
  fs.unlinkSync(tmp + '.png'); fs.unlinkSync(tmp + '.tiff');

  for (const f of fs.readdirSync(OUT).filter(n => /\.(pdf|docx)$/.test(n)).sort()) {
    console.log('  ' + f.padEnd(40) + Math.round(fs.statSync(path.join(OUT, f)).size / 1024) + 'KB');
  }
})().catch(e => { console.error(e); process.exit(1); });
