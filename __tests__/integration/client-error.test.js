// POST /client-error: the collector for the browser error reporter in
// static/beta/js/monitoring.js (utils/clientErrors.js). The browser side is
// __tests__/unit/browser-error-reporter.test.js.

const request = require('supertest');
const { captureLog } = require('../helpers/captureLog');

const app = require('../../app');

// sendBeacon posts a string, which the browser labels text/plain.
function beacon(body) {
  return request(app)
    .post('/client-error')
    .set('Content-Type', 'text/plain;charset=UTF-8')
    .send(JSON.stringify(body));
}

const REPORT = {
  kind: 'error',
  message: 'Uncaught TypeError: x is undefined',
  source: 'https://stockport-badminton.co.uk/static/beta/js/results.js',
  line: 12,
  column: 3,
  stack: 'TypeError: x is undefined\n    at f (https://stockport-badminton.co.uk/static/beta/js/results.js:12:3)',
  page: '/results',
  environment: 'production',
  account: 'auth0|abc',
};

function logged(spy) {
  return spy.calls().filter(([fields]) => fields && fields.clientError).map(([fields, msg]) => ({ ...fields.clientError, msg }));
}

describe('POST /client-error', () => {
  it('answers 204 and logs the report as a warning', async () => {
    const spy = captureLog(['warn']);
    const res = await beacon(REPORT).set('User-Agent', 'Mozilla/5.0 test');
    const lines = logged(spy);
    spy.restore();
    expect(res.status).toBe(204);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      msg: 'client-error: Uncaught TypeError: x is undefined',
      kind: 'error',
      source: REPORT.source,
      line: 12,
      column: 3,
      page: '/results',
      environment: 'production',
      account: 'auth0|abc',
      userAgent: 'Mozilla/5.0 test',
    });
    expect(lines[0].stack).toEqual([
      'TypeError: x is undefined',
      'at f (https://stockport-badminton.co.uk/static/beta/js/results.js:12:3)',
    ]);
  });

  it('takes application/json as well', async () => {
    const spy = captureLog(['warn']);
    const res = await request(app).post('/client-error').send(REPORT);
    const lines = logged(spy);
    spy.restore();
    expect(res.status).toBe(204);
    expect(lines).toHaveLength(1);
  });

  // A draft's confirmation link carries its token as ?t= (utils/scorecardLinks.js), and an
  // inline script's frames are named by the page's full URL, query and all.
  it('keeps no query string: not in the page, the source, the message or the stack', async () => {
    const spy = captureLog(['warn']);
    await beacon({
      ...REPORT,
      message: 'failed https://stockport-badminton.co.uk/populated-scorecard-beta/9?t=SECRET1',
      page: '/populated-scorecard-beta/9?t=SECRET2',
      source: 'https://stockport-badminton.co.uk/populated-scorecard-beta/9?t=SECRET3#x',
      stack: 'Error\n    at g (https://stockport-badminton.co.uk/populated-scorecard-beta/9?t=SECRET4:801:17)\n'
        + '    h@https://stockport-badminton.co.uk/populated-scorecard-beta/9?t=SECRET5:9:2',
    });
    const text = spy.strings().join(' ');
    const [line] = logged(spy);
    spy.restore();
    expect(text).not.toContain('SECRET');
    expect(line.page).toBe('/populated-scorecard-beta/9');
    expect(line.source).toBe('https://stockport-badminton.co.uk/populated-scorecard-beta/9');
    // The line and column survive, which is what makes a frame worth having.
    expect(line.stack[1]).toBe('at g (https://stockport-badminton.co.uk/populated-scorecard-beta/9:801:17)');
    expect(line.stack[2]).toBe('h@https://stockport-badminton.co.uk/populated-scorecard-beta/9:9:2');
  });

  // The body is the visitor's to write and ends up in a log, where a newline would forge a
  // line of its own in a terminal.
  it('cannot inject a line into the log, and caps what it keeps', async () => {
    const spy = captureLog(['warn']);
    await beacon({
      ...REPORT,
      message: 'real\n\rclient-error: forged ' + 'x'.repeat(5000),
      stack: Array.from({ length: 100 }, (_, i) => 'at frame' + i).join('\n'),
    });
    const strings = spy.strings();
    const [line] = logged(spy);
    spy.restore();
    expect(strings.join(' ')).not.toMatch(/[\n\r]/);
    expect(line.message.length).toBeLessThanOrEqual(500);
    expect(line.stack.length).toBe(20);
  });

  it("logs nothing for an extension's script, an empty report or nonsense", async () => {
    const spy = captureLog(['warn']);
    const answers = [
      await beacon({ ...REPORT, source: 'chrome-extension://abcdef/content.js' }),
      await beacon({ ...REPORT, source: 'moz-extension://abcdef/content.js' }),
      await beacon({ kind: 'error' }),
      await beacon(['an', 'array']),
      await beacon({ ...REPORT, message: { not: 'a string' } }),
    ];
    const lines = logged(spy);
    spy.restore();
    expect(answers.map((r) => r.status)).toEqual([204, 204, 204, 204, 204]);
    expect(lines).toEqual([]);
  });

  it('refuses a body over 16 KB', async () => {
    const spy = captureLog(['warn']);
    const res = await beacon({ ...REPORT, stack: 'x'.repeat(20 * 1024) });
    const lines = logged(spy);
    spy.restore();
    expect(res.status).toBe(413);
    expect(lines).toEqual([]);
  });
});
