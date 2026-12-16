// Read-only: filed drafts' photos -> S3 -> the reader's own autoRotate + runOCR, with every
// Vision response cached by image hash, so later runs cost nothing.
// node fetch.js --prod [--limit N]
const R = require('path').resolve(__dirname, '../..');
process.chdir(R);
require(R + '/tools/lib/loadEnv').loadEnv({ prodOnly: 'reads production drafts and bucket' });
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const HERE = __dirname;
const vision = require(R + '/node_modules/@google-cloud/vision');

const orig = vision.ImageAnnotatorClient.prototype.documentTextDetection;
let liveCalls = 0, cacheHits = 0;
vision.ImageAnnotatorClient.prototype.documentTextDetection = async function (buf) {
  const h = crypto.createHash('sha1').update(buf).digest('hex');
  const f = path.join(HERE, 'generated', 'vision', h + '.json');
  if (fs.existsSync(f)) { cacheHits++; return JSON.parse(fs.readFileSync(f)); }
  liveCalls++;
  const res = await orig.call(this, buf);
  if (!(res[0] && res[0].error && res[0].error.code)) fs.writeFileSync(f, JSON.stringify(res));
  return res;
};

// autoRotate and runOCR are private to the reader; HARD-53 left them unchanged, and the
// Vision cache is keyed on their output.
const cd = require(HERE + '/cd_before.js');
const { S3Client, GetObjectCommand } = require(R + '/node_modules/@aws-sdk/client-s3');
const { photoKeyFromStored } = require(R + '/utils/scorecardPhoto');
const { extractEmbeddedImage } = require(R + '/utils/documentImage');
const db = require(R + '/db_connect.js');

const s3 = new S3Client({ region: 'eu-west-1' });
const limitAt = process.argv.indexOf('--limit');
const LIMIT = limitAt > -1 ? +process.argv[limitAt + 1] : Infinity;

async function getObj(key) {
  const o = await s3.send(new GetObjectCommand({ Bucket: 'badmintontemp', Key: key }));
  return Buffer.from(await o.Body.transformToByteArray());
}

async function main() {
  db.connect();
  const conn = await db.otherConnect();
  const [rows] = await conn.query(`
    SELECT s.*, ht.name AS "homeName", at.name AS "awayName"
      FROM scorecardstore s
      LEFT JOIN team ht ON ht.id = s."homeTeam"
      LEFT JOIN team at ON at.id = s."awayTeam"
     WHERE COALESCE(TRIM(s."scoresheet-url"),'') <> '' AND s."supersededBy" IS NULL
       AND s.date >= '2024-08-01'
     ORDER BY s.id DESC`);
  const ids = new Set();
  const SLOTS = ['homeMan1','homeMan2','homeMan3','homeLady1','homeLady2','homeLady3',
                 'awayMan1','awayMan2','awayMan3','awayLady1','awayLady2','awayLady3'];
  rows.forEach(r => SLOTS.forEach(s => r[s] && ids.add(r[s])));
  const [players] = await conn.query(
    `SELECT id, first_name, family_name FROM player WHERE id = ANY(?::int[])`, [[...ids]]);
  const [teams] = await conn.query(`SELECT id, name, division FROM team`);
  const byId = Object.fromEntries(players.map(p => [p.id, p]));

  const truth = rows.map(r => {
    const games = [];
    for (let n = 1; n <= 18; n++) games.push([r[`Game${n}homeScore`], r[`Game${n}awayScore`]]);
    const slot = {};
    SLOTS.forEach(s => { slot[s] = r[s] ? byId[r[s]] || { id: r[s] } : null; });
    return { id: r.id, date: r.date, url: r['scoresheet-url'], key: photoKeyFromStored(r['scoresheet-url']),
             homeTeam: r.homeTeam, awayTeam: r.awayTeam, homeName: r.homeName, awayName: r.awayName, games, slot };
  });
  // The two refused photos of 13 Dec (no draft attached to them).
  for (const key of [
    'scorecards/failed-analysis/20262027/695cfc86-dd10-43cd-a4ee-dbee9de69233-whatsapp-image-2026-12-13-at-21-48-52.jpg',
    'scorecards/failed-analysis/20262027/c4042097-b1d1-4554-ba8d-ade2963ecb7b-whatsapp-image-2026-12-13-at-21-47-35.jpg',
  ]) truth.push({ id: 'failed:' + key.slice(-24), key, failed: true });
  fs.writeFileSync(path.join(HERE, 'generated', 'truth.json'), JSON.stringify({ truth, teams }));

  const todo = truth.slice(0, LIMIT);
  let done = 0;
  const work = async (t) => {
    const out = path.join(HERE, 'generated', 'blocks', String(t.id).replace(/[^\w.-]/g, '_') + '.json');
    if (fs.existsSync(out)) return;
    const rec = { id: t.id, key: t.key };
    try {
      if (!t.key) throw new Error('no key');
      let buf = await getObj(t.key);
      if (/\.(pdf|docx)$/i.test(t.key)) {
        const ex = await extractEmbeddedImage(buf, t.key);
        if (!ex) throw new Error('no embedded image');
        buf = ex.buffer;
      }
      const rotated = await cd.autoRotate(buf);
      const { textBlocks, imgW, imgH } = await cd.runOCR(rotated);
      Object.assign(rec, { textBlocks, imgW, imgH });
    } catch (err) {
      rec.error = String(err.message || err).slice(0, 200);
    }
    fs.writeFileSync(out, JSON.stringify(rec));
  };
  const queue = [...todo];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      await work(queue.shift());
      if (++done % 25 === 0) console.log(`${done}/${todo.length} live=${liveCalls} cached=${cacheHits}`);
    }
  }));
  console.log(`done ${done} live Vision calls=${liveCalls} cache hits=${cacheHits}`);
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
