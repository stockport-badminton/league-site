// The OCR uploader's refusals.
//
// Sentry NODE-Z, 4 Sep 2026: a logged-in captain posted two different files to
// /api/analyse-scorecard a minute apart — 144KB and 94KB, from a Windows desktop, so not
// phone photos — and both came back as a 500. multer's fileFilter error went straight to
// the central HTML error handler, and the uploader reads `xhr.responseJSON.error`, which
// an HTML 500 does not carry. So the captain saw only "Could not read the scorecard.
// Please fill in manually." with nothing to say the FILE TYPE was the problem, which is
// why they tried a second file rather than converting the first.

const request = require('supertest');
const { captureLog } = require('../helpers/captureLog');

// Logged in by default: both routes here are `secured`, and the real caller was. Mutable
// so one case can exercise the anonymous path, following the pattern in
// __tests__/integration/fixture-rearrangement.test.js.
let mockLoggedIn = true;
jest.mock('../../middleware/secured', () => (req, res, next) => {
  if (!mockLoggedIn) {
    return res.redirect('/login?returnTo=' + encodeURIComponent(req.originalUrl));
  }
  req.user = { id: 'auth0|captain', role: 'captain',
  club: 'Mellor' };
  next();
});
afterEach(() => { mockLoggedIn = true; });

jest.mock('../../models/fixture');
jest.mock('../../models/division');
jest.mock('../../models/players');
jest.mock('../../models/teams');
jest.mock('../../models/game');
jest.mock('../../models/club');
jest.mock('../../models/auth.js');
jest.mock('axios');
// The OCR pipeline must never run in a test — it calls out to Vision.
jest.mock('../../controllers/cornerDetection', () => ({ analyseImage: jest.fn() }));
jest.mock('../../controllers/scorecardExtraction', () => ({ extractScorecardData: jest.fn() }));

// S3 must never be real. This is not belt-and-braces: storing the image pulled out of a
// document is a SERVER-side PUT (an image upload uses a presigned PUT from the browser),
// and the first run of this suite without this mock put two objects in the production
// bucket, because `app.js` calls dotenv.config() and so the live credentials are present.
// __tests__/setup.js now also kills the credentials as a backstop; this makes the call
// observable as well as harmless.
const mockS3Puts = [];
let mockPutFails = false;
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    async send(command) {
      if (command.__type === 'PutObject') {
        if (mockPutFails) throw new Error('S3 said no');
        mockS3Puts.push(command.input);
      }
      return {};
    }
  },
  PutObjectCommand: class { constructor(input) { this.input = input; this.__type = 'PutObject'; } },
  GetObjectCommand: class { constructor(input) { this.input = input; this.__type = 'GetObject'; } },
  HeadObjectCommand: class { constructor(input) { this.input = input; this.__type = 'HeadObject'; } },
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn().mockResolvedValue('https://example.invalid/signed?X-Amz-Signature=x'),
}));

const app = require('../../app');

const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');

describe('POST /api/analyse-scorecard — refusing an upload', () => {
  // PDFs are no longer refused at the door - they are accepted and converted (HARD-25
  // Phase 1). One that cannot be converted is refused in the handler instead, with a
  // message that points at what still works. This case is the not-really-a-pdf shape.
  it('explains itself for a pdf whose photo cannot be extracted', async () => {
    const res = await request(app)
      .post('/api/analyse-scorecard')
      .attach('scorecard', Buffer.from('%PDF-1.4 not a photo'), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });

    // Not a 500. The uploader only shows a message it can find in responseJSON.
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/could not be pulled out/i);
    // A route forward, not just a refusal — and one that actually exists. It must NOT
    // offer to attach the document, because /sign-s3 takes images only, so that would
    // send a captain round a loop that cannot close.
    expect(res.body.error).toMatch(/take a photo/i);
    expect(res.body.error).not.toMatch(/attach/i);
  });

  it('answers 400 JSON for any other non-photo, saying what to send', async () => {
    const res = await request(app)
      .post('/api/analyse-scorecard')
      .attach('scorecard', Buffer.from('teams,scores\n'), {
        filename: 'results.csv', contentType: 'text/csv',
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/JPEG, PNG or HEIC/);
  });

  // Some browsers hand a HEIC over as application/octet-stream. Refusing a real photo
  // for the sake of a bad content type is the wrong failure.
  it('accepts a photo whose content type is octet-stream but whose name is not', async () => {
    const res = await request(app)
      .post('/api/analyse-scorecard')
      .attach('scorecard', JPEG, {
        filename: 'IMG_4021.HEIC', contentType: 'application/octet-stream',
      });

    // Past the filter, so the failure is the OCR mock rather than the upload gate.
    expect(res.status).not.toBe(400);
  });

  it('does not answer 500 for any of them', async () => {
    for (const [filename, contentType] of [
      ['card.pdf', 'application/pdf'],
      ['results.csv', 'text/csv'],
      ['notes.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ]) {
      const res = await request(app).post('/api/analyse-scorecard')
        .attach('scorecard', Buffer.from('x'), { filename, contentType });
      expect(res.status).toBe(400);
    }
  });

  it('still refuses when nothing is attached', async () => {
    const res = await request(app).post('/api/analyse-scorecard');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No image uploaded/);
  });
});

// Phase 1 of HARD-25: a document scorecard is converted on the way in, so the OCR reader
// sees a photo and the captain never has to know their file was a wrapper.
describe('POST /api/analyse-scorecard -- document scorecards', () => {
  const fs = require('fs');
  const path = require('path');
  const fixture = n => fs.readFileSync(path.join(__dirname, '..', 'fixtures', n));

  it('accepts a .docx and gets as far as OCR', async () => {
    const res = await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', fixture('scorecard-docx-jpeg.docx'), {
        filename: 'card.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
    // Past the gate and past extraction, so any failure is the mocked OCR rather than the
    // upload being refused.
    expect(res.status).not.toBe(400);
  });

  it('accepts a /DCTDecode .pdf and gets as far as OCR', async () => {
    const res = await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', fixture('scorecard-pdf-dct.pdf'), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });
    expect(res.status).not.toBe(400);
  });

  // What extraction does not handle. It must say so plainly rather than 500, and must
  // point at something that still works. A sliced scan, the commonest shape that still
  // declines (the raw-pixel form used here until HARD-29 made it readable).
  it('explains itself when the photo cannot be pulled out', async () => {
    const res = await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', fixture('scorecard-pdf-dct-sliced.pdf'), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/could not be pulled out/i);
    expect(res.body.error).toMatch(/take a photo/i);
    expect(res.body.error).not.toMatch(/attach/i);
  });

  // ── The storage seam ────────────────────────────────────────────────────────
  //
  // The point of the whole package. `/sign-s3` takes jpeg, png, webp and heic only, so a
  // document cannot go into the bucket and never could since HARD-02 closed the
  // caller-chooses-the-type hole. What goes in is the IMAGE pulled out of it, stored
  // server-side, and the URL comes back for the page to put in `scoresheet-url`.
  describe('storing the extracted photo', () => {
    const { analyseImage } = require('../../controllers/cornerDetection');
    const { extractScorecardData } = require('../../controllers/scorecardExtraction');

    beforeEach(() => {
      mockS3Puts.length = 0;
      mockPutFails = false;
      // Enough of an OCR result to reach the response.
      analyseImage.mockResolvedValue({ textBlocks: [], imageWidth: 600, imageHeight: 400 });
      extractScorecardData.mockResolvedValue({
        metadata: { date: '', division: '', homeTeam: '', awayTeam: '' },
        homePlayers: [], awayPlayers: [], pointsPairs: [],
      });
      require('../../models/teams').getAll.mockResolvedValue([]);
      require('../../models/division').getAll.mockResolvedValue([]);
    });

    it('puts the extracted jpeg in the bucket and hands back its URL', async () => {
      const res = await request(app).post('/api/analyse-scorecard')
        .attach('scorecard', fixture('scorecard-pdf-dct.pdf'), {
          filename: 'card.pdf', contentType: 'application/pdf',
        });

      expect(res.status).toBe(200);
      expect(res.body.photoStored).toBe(true);
      expect(mockS3Puts).toHaveLength(1);
      const put = mockS3Puts[0];

      // The IMAGE, not the pdf.
      expect(put.ContentType).toBe('image/jpeg');
      expect(put.Body.slice(0, 3).toString('hex')).toBe('ffd8ff');
      expect(put.Body.length).toBeLessThan(fixture('scorecard-pdf-dct.pdf').length);

      // Server-generated key under the season prefix, and the extension comes from the
      // content type — so nothing is stored as `.pdf`.
      expect(put.Key).toMatch(/^scorecards\/\d{8}\/[0-9a-f-]{36}-card\.jpg$/);

      // HARD-02b made every object in this bucket private. A public-read object here
      // would be a hole in that, and nothing would report it.
      expect(put.ACL).toBeUndefined();

      // The URL must be one the photo proxy will accept, or the photo is stored and
      // unreachable. This is the actual contract between the two halves.
      const { normalisePhotoUrl } = require('../../utils/scorecardLinks');
      expect(res.body.photoUrl).toContain(put.Key);
      expect(() => normalisePhotoUrl(res.body.photoUrl)).not.toThrow();
    });

    it('stores a docx photo as a jpeg too', async () => {
      const res = await request(app).post('/api/analyse-scorecard')
        .attach('scorecard', fixture('scorecard-docx-jpeg.docx'), {
          filename: 'card.docx',
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        });
      expect(res.body.photoStored).toBe(true);
      expect(mockS3Puts[0].ContentType).toBe('image/jpeg');
      expect(mockS3Puts[0].Key).toMatch(/\.jpg$/);
    });

    // A store failure must not cost the captain the OCR as well. They get the prefill and
    // a flag saying the photo did not save, rather than an error and nothing.
    it('still returns the OCR when the store fails', async () => {
      mockPutFails = true;
      const res = await request(app).post('/api/analyse-scorecard')
        .attach('scorecard', fixture('scorecard-pdf-dct.pdf'), {
          filename: 'card.pdf', contentType: 'application/pdf',
        });
      expect(res.status).toBe(200);
      expect(res.body.photoStored).toBe(false);
      expect(res.body.photoUrl).toBeNull();
      expect(res.body).toHaveProperty('_meta');
    });

    // A card that cannot be READ keeps its image as 14-day scrap, and nothing permanent.
    //
    // The image used to be stored under the ordinary prefix BEFORE the OCR, so every
    // unreadable document left a permanent object attached to no draft — the failure
    // answers with no URL, so the page never picks it up. On 30 Sep that was a Tameside
    // card uploaded to the Stockport form by mistake, while the log said "not stored".
    it('keeps an unreadable document\'s image under failed-analysis only', async () => {
      const err = new Error('could not line up');
      err.status = 422;
      err.detail = 'Recognised card=tameside';
      analyseImage.mockRejectedValueOnce(err);
      const logged = captureLog(['error']);

      const res = await request(app).post('/api/analyse-scorecard')
        .attach('scorecard', fixture('scorecard-docx-jpeg.docx'), {
          filename: 'aerospace-v-mellor-b.docx',
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        });

      expect(res.status).toBe(422);
      expect(mockS3Puts).toHaveLength(1);
      expect(mockS3Puts[0].Key).toMatch(/^scorecards\/failed-analysis\/\d{8}\/[0-9a-f-]{36}-aerospace-v-mellor-b\.jpg$/);
      // The image the reader looked at, not the wrapper.
      expect(mockS3Puts[0].ContentType).toBe('image/jpeg');
      expect(mockS3Puts[0].Body.slice(0, 3).toString('hex')).toBe('ffd8ff');
      // And the log names that key, not "[image: not stored]".
      const line = logged.text().split('\n').find(l => /analysis failed/.test(l));
      expect(line).toContain(mockS3Puts[0].Key);
      logged.restore();
    });

    // An image is stored from the bytes already here, rather than left to a second upload
    // from the phone. On 11 Oct an iPhone sent a 3.6MB photo to this endpoint in six
    // seconds and then could not get the same file to S3, and draft 2465 was filed with no
    // photo. This used to assert the opposite — no PUT, no photoUrl — which is what left
    // the photo's fate to the captain's connection twice over.
    it('stores an image upload and hands back its URL', async () => {
      const res = await request(app).post('/api/analyse-scorecard')
        .attach('scorecard', JPEG, { filename: 'IMG_1334.jpeg', contentType: 'image/jpeg' });
      expect(res.status).toBe(200);
      expect(res.body.photoStored).toBe(true);
      expect(mockS3Puts).toHaveLength(1);
      const put = mockS3Puts[0];
      expect(put.ContentType).toBe('image/jpeg');
      expect(put.Body.equals(JPEG)).toBe(true);
      expect(put.Key).toMatch(/^scorecards\/\d{8}\/[0-9a-f-]{36}-img-1334\.jpg$/);
      expect(put.ACL).toBeUndefined();
      const { normalisePhotoUrl } = require('../../utils/scorecardLinks');
      expect(res.body.photoUrl).toContain(put.Key);
      expect(() => normalisePhotoUrl(res.body.photoUrl)).not.toThrow();
    });

    // The octet-stream HEIC that gets past the upload filter by its name must be stored
    // under a real image type, not refused by the bucket's allowlist for its label.
    it('stores an octet-stream HEIC as image/heic', async () => {
      const res = await request(app).post('/api/analyse-scorecard')
        .attach('scorecard', JPEG, { filename: 'IMG_4021.HEIC', contentType: 'application/octet-stream' });
      expect(res.body.photoStored).toBe(true);
      expect(mockS3Puts[0].ContentType).toBe('image/heic');
      expect(mockS3Puts[0].Key).toMatch(/\.heic$/);
    });

    // The page falls back to its own PUT when this fails, so the OCR must still arrive and
    // the URL must be null rather than absent.
    it('still returns the OCR for an image when the store fails', async () => {
      mockPutFails = true;
      const res = await request(app).post('/api/analyse-scorecard')
        .attach('scorecard', JPEG, { filename: 'card.jpg', contentType: 'image/jpeg' });
      expect(res.status).toBe(200);
      expect(res.body.photoStored).toBe(false);
      expect(res.body.photoUrl).toBeNull();
      expect(res.body).toHaveProperty('_meta');
    });
  });

  it('refuses a zip by name, without reading it', async () => {
    const res = await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', Buffer.from('PK pretend archive'), {
        filename: 'card.zip', contentType: 'application/zip',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Zip files are not accepted/);
  });

  // Three of the five objects over the old 10MB cap were genuine scorecards a captain
  // filed, so the cap was refusing real cards. 25MB clears the largest (20.3MB) and still
  // refuses the 25.2MB zip.
  it('accepts a file over the old 10MB limit', async () => {
    const twelveMb = Buffer.alloc(12 * 1024 * 1024, 0x41);
    twelveMb.set([0xff, 0xd8, 0xff], 0);
    const res = await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', twelveMb, { filename: 'big.jpg', contentType: 'image/jpeg' });
    // Not refused *for its size*. Deliberately does not require an error at all: whether
    // the OCR behind it succeeds is another test's business, and asserting on
    // `res.body.error` being a string tied this case to the mock happening to reject.
    expect(res.status).not.toBe(413);
    expect(String(res.body.error || '')).not.toMatch(/larger than/i);
  }, 30000);

  it('still refuses something far over the new cap', async () => {
    const res = await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', Buffer.alloc(26 * 1024 * 1024, 0x41), {
        filename: 'huge.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/larger than 25MB/i);
  }, 30000);
});

// The no-OCR route. The scorecard form keeps two upload boxes on purpose: the auto-fill
// one reads the card, this one does not. Some captains would rather a machine did not
// read their card, and until the OCR has a season behind it that is a preference worth
// honouring rather than designing away.
// A scorecard the reader cannot line up.
//
// This is what an old form looks like to the OCR: the reader locates the card from its
// printed words, and a card that predates them has too few. It is an ordinary
// outcome, not a fault — but it used to come back as `500 {"error":"Missing corner
// anchors: STOCKPORT, LEAGUE, RULE18"}`, which reads as a crash. The captain it happened
// to gave up on the auto-fill and uploaded the photo by hand.
describe('POST /api/analyse-scorecard — a card the reader cannot line up', () => {
  const { analyseImage } = require('../../controllers/cornerDetection');
  const Sentry = require('@sentry/node');

  function anchorFailure() {
    const err = new Error('friendly text set by cornerDetection');
    err.status = 422;
    err.detail = 'Template fit: 9/58 inliers (need 20); words: HOME, AWAY, TEAM';
    return err;
  }

  const photo = () => Buffer.from('\xff\xd8\xff\xe0 not really a jpeg', 'binary');

  it('answers 422, not 500', async () => {
    analyseImage.mockRejectedValueOnce(anchorFailure());
    const res = await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', photo(), { filename: 'card.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(422);
  });

  it('passes the message through, since it is written for the captain', async () => {
    analyseImage.mockRejectedValueOnce(anchorFailure());
    const res = await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', photo(), { filename: 'card.jpg', contentType: 'image/jpeg' });

    expect(res.body.error).toBe('friendly text set by cornerDetection');
    // The fit's numbers belong in the log, not in front of a captain.
    expect(res.body.error).not.toMatch(/inliers/i);
  });

  it('does not report it to Sentry, because it is not a fault', async () => {
    Sentry.captureException.mockClear && Sentry.captureException.mockClear();
    analyseImage.mockRejectedValueOnce(anchorFailure());
    await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', photo(), { filename: 'card.jpg', contentType: 'image/jpeg' });

    if (jest.isMockFunction(Sentry.captureException)) {
      expect(Sentry.captureException).not.toHaveBeenCalled();
    }
  });

  // The other half of the same rule: an UNEXPECTED throw is still a 500, and its message
  // must not reach the client. The /api/ rule in the `rosters` skill — 4xx messages pass
  // through, 5xx ones do not, since they can carry SQL.
  it('still answers 500 for an unexpected failure, without leaking its message', async () => {
    analyseImage.mockRejectedValueOnce(new Error('relation "player" does not exist'));
    const res = await request(app).post('/api/analyse-scorecard')
      .attach('scorecard', photo(), { filename: 'card.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(500);
    expect(res.body.error).not.toMatch(/relation|does not exist/);
    expect(res.body.error).toMatch(/nothing is lost/i);
  });
});

describe('POST /api/convert-scorecard-document', () => {
  const fs = require('fs');
  const path = require('path');
  const fixture = n => fs.readFileSync(path.join(__dirname, '..', 'fixtures', n));
  const { analyseImage } = require('../../controllers/cornerDetection');
  const { extractScorecardData } = require('../../controllers/scorecardExtraction');

  beforeEach(() => {
    mockS3Puts.length = 0;
    mockPutFails = false;
    analyseImage.mockClear();
    extractScorecardData.mockClear();
  });

  it('converts a pdf, stores the image and returns its URL', async () => {
    const res = await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', fixture('scorecard-pdf-dct.pdf'), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });

    expect(res.status).toBe(200);
    expect(res.body.contentType).toBe('image/jpeg');

    expect(mockS3Puts).toHaveLength(1);
    expect(mockS3Puts[0].ContentType).toBe('image/jpeg');
    expect(mockS3Puts[0].Body.slice(0, 3).toString('hex')).toBe('ffd8ff');
    expect(mockS3Puts[0].Key).toMatch(/^scorecards\/\d{8}\/[0-9a-f-]{36}-card\.jpg$/);
    expect(mockS3Puts[0].ACL).toBeUndefined();

    // Must be servable by the photo proxy, or it is stored and unreachable.
    const { normalisePhotoUrl } = require('../../utils/scorecardLinks');
    expect(res.body.url).toContain(mockS3Puts[0].Key);
    expect(() => normalisePhotoUrl(res.body.url)).not.toThrow();
  });

  // Raw pixels (HARD-29): the real blank form, refused here until Dec 2026.
  it('converts a raw-pixel /FlateDecode pdf and stores it as a jpeg', async () => {
    const res = await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', fixture('scorecard-pdf-flate.pdf'), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });
    expect(res.status).toBe(200);
    expect(mockS3Puts).toHaveLength(1);
    expect(mockS3Puts[0].ContentType).toBe('image/jpeg');
    expect(mockS3Puts[0].Key).toMatch(/^scorecards\/\d{8}\/[0-9a-f-]{36}-card\.jpg$/);
  });

  // THE point of this endpoint. If it ever starts reading the card, the promise the form
  // makes to a captain who chose the non-OCR box is broken, and nothing else would say so.
  it('does not read the card', async () => {
    await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', fixture('scorecard-pdf-dct.pdf'), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });
    expect(analyseImage).not.toHaveBeenCalled();
    expect(extractScorecardData).not.toHaveBeenCalled();
  });

  it('converts a docx too', async () => {
    const res = await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', fixture('scorecard-docx-jpeg.docx'), {
        filename: 'card.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
    expect(res.status).toBe(200);
    expect(mockS3Puts[0].Key).toMatch(/\.jpg$/);
  });

  // An image needs no conversion and must not be routed here: /sign-s3 gives the browser
  // a presigned PUT, so the bytes never pass through the server at all.
  it('turns away an image', async () => {
    const res = await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', JPEG, { filename: 'card.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not a PDF or Word file/i);
    expect(mockS3Puts).toHaveLength(0);
  });

  it('explains itself for a document it cannot read', async () => {
    const res = await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', fixture('scorecard-pdf-dct-sliced.pdf'), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/could not be pulled out/i);
    expect(res.body.error).toMatch(/take a photo/i);
    // No CONVERTED image, because none could be extracted — that is the failure. The one
    // put is the document itself, kept as diagnostic scrap under the 14-day prefix so the
    // refusal can be checked against the file that caused it (HARD-36). This assertion
    // used to be `toHaveLength(0)`, which was really "nothing was converted" written the
    // loose way; naming the prefixes says which of the two it means.
    expect(mockS3Puts.filter(p => !p.Key.startsWith('scorecards/failed-analysis/'))).toHaveLength(0);
    expect(mockS3Puts.filter(p => p.Key.startsWith('scorecards/failed-analysis/'))).toHaveLength(1);
  });

  // Unlike the analysis endpoint there is no prefill to fall back on, so a failed store
  // IS the failure and must be reported as one rather than answering 200 with no URL.
  it('reports a failed store rather than pretending', async () => {
    mockPutFails = true;
    const res = await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', fixture('scorecard-pdf-dct.pdf'), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/could not be saved/i);
    expect(res.body.url).toBeUndefined();
  });

  // It puts an object in the bucket on every call, so it must not be reachable
  // anonymously. `/add-scorecard-photo/:id` is deliberately unauthenticated for the
  // emailed-link flow, and it would have been easy to follow that precedent here by
  // mistake — but no emailed page has a file input, so nothing needs it.
  it('is not reachable without logging in', async () => {
    mockLoggedIn = false;
    const res = await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', fixture('scorecard-pdf-dct.pdf'), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
    expect(mockS3Puts).toHaveLength(0);
  });

  it('refuses a zip by name, and the same size cap applies', async () => {
    const zip = await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', Buffer.from('PK pretend'), {
        filename: 'card.zip', contentType: 'application/zip',
      });
    expect(zip.status).toBe(400);
    expect(zip.body.error).toMatch(/zip|archive/i);

    const big = await request(app).post('/api/convert-scorecard-document')
      .attach('scorecard', Buffer.alloc(26 * 1024 * 1024, 1), {
        filename: 'card.pdf', contentType: 'application/pdf',
      });
    expect(big.status).toBe(400);
    expect(big.body.error).toMatch(/larger than/i);
  }, 30000);
});

// ── What the endpoint fills in for the header ────────────────────────────────
//
// The rules themselves are in __tests__/unit/scorecard-matching.test.js. These are the
// two that live in the endpoint, and each one produced a BLANK on the page rather than an
// error, because the form loads its team dropdown from the division.
describe('the header the page is given', () => {
  const { analyseImage } = require('../../controllers/cornerDetection');
  const { extractScorecardData } = require('../../controllers/scorecardExtraction');
  const Team = require('../../models/teams');
  const Division = require('../../models/division');
  const Fixture = require('../../models/fixture');

  const analyse = header => {
    analyseImage.mockResolvedValue({ textBlocks: [], imageWidth: 600, imageHeight: 400 });
    extractScorecardData.mockResolvedValue({
      metadata: { date: '', division: '', homeTeam: '', awayTeam: '', ...header },
      homePlayers: [], awayPlayers: [], homeSlots: null, awaySlots: null, pointsPairs: [],
    });
    return request(app).post('/api/analyse-scorecard')
      .attach('scorecard', JPEG, { filename: 'card.jpg', contentType: 'image/jpeg' });
  };

  beforeEach(() => {
    // Syddal Park B exists twice: the retired row (no division, lower id) that HARD-11
    // reinstated so old fixtures resolve, and the live one.
    Team.getAll.mockResolvedValue([
      { id: 9, name: 'Syddal Park B', division: null },
      { id: 20, name: 'Syddal Park B', division: 8 },
      { id: 30, name: 'Shell B', division: 8 },
    ]);
    Division.getAll.mockResolvedValue([{ id: 7, name: 'Premier' }, { id: 8, name: 'Division 1' }]);
    Fixture.getScorecardCandidates.mockResolvedValue([]);
  });

  // A tie went to the lower id — the retired team, which is not in the dropdown.
  it('never matches a retired team, even one with the same name', async () => {
    const res = await analyse({ homeTeam: 'Syddal Park B v', awayTeam: 'Shell B' });
    expect(res.status).toBe(200);
    expect(res.body.homeTeam).toBe('20');
  });

  // The box is often blank, and a division that disagrees with the team empties the team.
  it('takes the division from the team, whatever the box says', async () => {
    const res = await analyse({ homeTeam: 'Syddal Park B', awayTeam: 'Shell B', division: 'Prem' });
    expect(res.body.division).toBe('8');
  });

  it('prefers the fixture when there is one', async () => {
    Fixture.getScorecardCandidates.mockResolvedValue([{ id: 7300, homeId: 20, homeName: 'Syddal Park B',
      awayId: 30, awayName: 'Shell B', divisionId: 8 }]);
    const res = await analyse({ homeTeam: 'SYDALL', awayTeam: 'SHELL B' });
    expect(res.body).toMatchObject({ homeTeam: '20', awayTeam: '30', division: '8' });
    expect(res.body._meta.fixtureId).toBe(7300);
  });

  // The candidates are a hint; losing them must not lose the auto-fill.
  it('still reads the card when the fixture query fails', async () => {
    Fixture.getScorecardCandidates.mockRejectedValue(new Error('connection reset'));
    const res = await analyse({ homeTeam: 'Shell B', awayTeam: 'Syddal Park B' });
    expect(res.status).toBe(200);
    expect(res.body.homeTeam).toBe('30');
  });
});

// 14 Oct, 500 [85FE5E]: the reader matched the card to fixture 7298 but read nothing in the
// date box, so the page was handed `date: null`, the field stayed blank, and the submit
// failed on the INSERT. A matched fixture has a date we already hold.
describe('POST /api/analyse-scorecard — the date', () => {
  const { analyseImage } = require('../../controllers/cornerDetection');
  const { extractScorecardData } = require('../../controllers/scorecardExtraction');
  const Fixture = require('../../models/fixture');

  const cardWithDate = date => ({
    metadata: { date, division: '', homeTeam: 'AEROSPACE A', awayTeam: 'DOMEB' },
    homePlayers: [], awayPlayers: [], pointsPairs: [],
  });

  beforeEach(() => {
    mockS3Puts.length = 0;
    mockPutFails = false;
    analyseImage.mockResolvedValue({ textBlocks: [], imageWidth: 600, imageHeight: 400 });
    require('../../models/teams').getAll.mockResolvedValue([
      { id: 24, name: 'Aerospace A', division: 9 },
      { id: 38, name: 'Dome B', division: 9 },
    ]);
    require('../../models/division').getAll.mockResolvedValue([{ id: 9, name: 'Division 2' }]);
    // As pg hands back a `timestamp without time zone`: local midnight on the day.
    Fixture.getScorecardCandidates.mockResolvedValue([{
      id: 7298, date: new Date(2026, 9, 13),
      homeId: 24, homeName: 'Aerospace A', awayId: 38, awayName: 'Dome B', divisionId: 9,
    }]);
  });

  const analyse = () => request(app).post('/api/analyse-scorecard')
    .attach('scorecard', JPEG, { filename: 'card.jpg', contentType: 'image/jpeg' });

  it('falls back to the matched fixture\'s date when none was read', async () => {
    extractScorecardData.mockResolvedValue(cardWithDate(''));
    const res = await analyse();
    expect(res.status).toBe(200);
    expect(res.body._meta.fixtureId).toBe(7298);
    expect(res.body.date).toBe('2026-10-13');
  });

  it('prefers the date written on the card', async () => {
    extractScorecardData.mockResolvedValue(cardWithDate('14/10/2026'));
    const res = await analyse();
    expect(res.body.date).toBe('2026-10-14');
  });

  // 24 Nov 2026: 24/11/2026 read as 24/11/2016 was filed as written (draft 2502).
  it('overrules a misread year with the matched fixture\'s date', async () => {
    extractScorecardData.mockResolvedValue(cardWithDate('13/10/2016'));
    const res = await analyse();
    expect(res.body._meta.fixtureId).toBe(7298);
    expect(res.body.date).toBe('2026-10-13');
  });

  it('still answers null when there is neither', async () => {
    extractScorecardData.mockResolvedValue(cardWithDate(''));
    Fixture.getScorecardCandidates.mockResolvedValue([]);
    const res = await analyse();
    expect(res.body.date).toBeNull();
  });
});
