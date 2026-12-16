const R = require('path').resolve(__dirname, '../..');
process.chdir(R);
require(R + '/tools/lib/loadEnv').loadEnv({ prodOnly: 'x' });
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const vision = require(R + '/node_modules/@google-cloud/vision');
vision.ImageAnnotatorClient.prototype.documentTextDetection = async function (buf) {
  const f = path.join(__dirname, 'generated', 'vision', crypto.createHash('sha1').update(buf).digest('hex') + '.json');
  if (!fs.existsSync(f)) throw new Error('cache miss — refusing a live call');
  return JSON.parse(fs.readFileSync(f));
};
const { analyseImage } = require(R + '/controllers/cornerDetection');
const E = require(__dirname + '/eval.js');
const { S3Client, GetObjectCommand } = require(R + '/node_modules/@aws-sdk/client-s3');
const { extractEmbeddedImage } = require(R + '/utils/documentImage');
const s3 = new S3Client({ region: 'eu-west-1' });
(async () => {
  let same = 0, diff = 0;
  const sample = E.recs.filter(x => x.r.textBlocks).filter((_, i) => i % 15 === 0).slice(0, 25);
  for (const x of sample) {
    const o = await s3.send(new GetObjectCommand({ Bucket: 'badmintontemp', Key: x.t.key }));
    let buf = Buffer.from(await o.Body.transformToByteArray());
    if (/\.(pdf|docx)$/i.test(x.t.key)) buf = (await extractEmbeddedImage(buf, x.t.key)).buffer;
    let real; try { real = await analyseImage(buf); } catch (e) { real = { err: e.detail || e.message }; }
    const mine = E.after(x.r);   // the cached words through today's locateCard
    const ok = real.err ? !mine.ok : (mine.ok && real.imageWidth === mine.out.imageWidth && real.imageHeight === mine.out.imageHeight
      && Math.abs(real.textBlocks[5].centerX - mine.out.textBlocks[5].centerX) < 1e-6);
    ok ? same++ : diff++;
    if (!ok) console.log('DIFF', x.t.id, real.err || real.imageWidth, mine.ok ? mine.out.imageWidth : mine.detail);
  }
  console.log(`identical ${same}, different ${diff}`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
