// Stored scorecard photos through the real upload handler, in-process:
// POST /api/analyse-scorecard's `analyse_scorecard` with a req carrying the file, exactly
// as multer hands it over. Covers what the harness's other scripts do not: document
// extraction, the refusal path's status codes and messages, team and fixture matching
// against the live database, and the response the form is filled from.
//
//   node simulate-upload.js --prod [--every N]
//
// Read-only. Vision answers from the cache (a cache miss refuses, never a live call); the
// handler's only writes, storing the photo (success) or the failed image (refusal), are
// stubbed out, and so is Sentry. The database is only read (teams, divisions, fixture
// candidates).
const E = require('./eval.js');   // loads the environment (--prod) and the cached cards
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const R = path.resolve(__dirname, '../..');

const vision = require('@google-cloud/vision');
vision.ImageAnnotatorClient.prototype.documentTextDetection = async function (buf) {
  const f = path.join(__dirname, 'generated', 'vision', crypto.createHash('sha1').update(buf).digest('hex') + '.json');
  if (!fs.existsSync(f)) throw new Error('cache miss — refusing a live call');
  return JSON.parse(fs.readFileSync(f));
};
const uploads = require(R + '/utils/uploads');
uploads.storeImage = async () => ({ key: 'simulated', url: 'simulated' });
const Sentry = require('@sentry/node');
const sentried = [];
Sentry.captureException = err => { sentried.push(err.message); };

require(R + '/db_connect.js').connect();
const { analyse_scorecard } = require(R + '/controllers/scorecardAnalysisController');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const s3 = new S3Client({ region: 'eu-west-1' });

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };

(async () => {
  const everyAt = process.argv.indexOf('--every');
  const every = everyAt > 0 ? +process.argv[everyAt + 1] : 10;
  const pick = new Set([2204, 2205, 2266, 1882, 1883, 1889, 1924, 2508, 1941, 1942, 2441, 2437, 2419]);
  const sample = E.recs.filter((x, i) => x.t.key && (i % every === 0 || pick.has(x.t.id) || x.t.failed));

  const status = {}, refusals = {};
  let ok = 0, teamsRight = 0, teamsN = 0, scores = 0, players = 0, fixtures = 0;
  for (const x of sample) {
    const o = await s3.send(new GetObjectCommand({ Bucket: 'badmintontemp', Key: x.t.key }));
    const buffer = Buffer.from(await o.Body.transformToByteArray());
    const name = path.basename(x.t.key);
    const ext = (name.split('.').pop() || '').toLowerCase();
    const req = { file: { buffer, originalname: name, mimetype: MIME[ext] || 'application/octet-stream', size: buffer.length },
      user: { _json: {} }, body: {}, ip: '127.0.0.1', get: () => '' };
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await analyse_scorecard(req, res);

    status[res.code] = (status[res.code] || 0) + 1;
    if (res.code !== 200) {
      const k = `${res.code} ${String(res.body && res.body.error).slice(0, 60)}`;
      refusals[k] = (refusals[k] || 0) + 1;
      continue;
    }
    ok++;
    const b = res.body;
    scores += b._meta.scoresFound;
    players += Object.entries(b).filter(([k, v]) => /(Man|Lady)\d/i.test(k) && v).length;
    if (b._meta.fixtureId) fixtures++;
    if (!x.t.failed) {
      teamsN += 2;
      if (+b.homeTeam === x.t.homeTeam) teamsRight++;
      if (+b.awayTeam === x.t.awayTeam) teamsRight++;
    }
  }
  console.log(`uploads ${sample.length}: status ${JSON.stringify(status)}`);
  console.log(`refusals:`, refusals);
  console.log(`read: ${ok} cards; teams right ${teamsRight}/${teamsN}; score rows found ${scores} (${(scores / ok).toFixed(1)} a card); player fields filled ${players} (${(players / ok).toFixed(1)} a card); fixture matched on ${fixtures}`);
  console.log(`Sentry (stubbed): ${sentried.length}${sentried.length ? ' — ' + sentried.join(' | ') : ''}`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
