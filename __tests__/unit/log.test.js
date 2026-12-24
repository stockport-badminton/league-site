// utils/log.js as Cloud Run runs it: production config, JSON lines out of pino.
//
// captureLog() spies on the methods, so it never sees what pino serialises. This loads the
// real logger with Cloud Run's config and catches the lines pino.destination(1) would write.

function loadLogger() {
  const lines = [];
  let log;
  jest.isolateModules(() => {
    jest.doMock('../../config', () => ({
      NODE_ENV: 'production', K_SERVICE: 'league-site', LOG_LEVEL: 'info', GCP_PROJECT: 'test-project',
    }));
    jest.doMock('pino', () => {
      const real = jest.requireActual('pino');
      const wrapped = (opts, _stream) => real(opts, { write: line => lines.push(JSON.parse(line)) });
      return Object.assign(wrapped, real, { destination: () => null });
    });
    log = require('../../utils/log');
  });
  return { log, lines };
}

afterEach(() => {
  jest.dontMock('../../config');
  jest.dontMock('pino');
});

describe('utils/log request context', () => {
  test("a line carries its request's ids", () => {
    const { log, lines } = loadLogger();
    log.requestIds({ get: () => '0123456789abcdef0123456789abcdef/1;o=1' }, null, () => log.info('hello'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      severity: 'INFO',
      message: 'hello',
      requestId: '0123456789abcdef0123456789abcdef',
      'logging.googleapis.com/trace': 'projects/test-project/traces/0123456789abcdef0123456789abcdef',
    });
  });

  // pino merges a line's fields into the object mixin returns. Returning the request's
  // stored context made every field of one line stick to the rest of the request.
  test('a later line in the same request carries nothing from an earlier one', () => {
    const { log, lines } = loadLogger();
    log.requestIds({ get: () => undefined }, null, () => {
      log.error({ err: new Error('boom'), fixtureId: 42 }, 'retry failed');
      log.info('saved');
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ fixtureId: 42, err: { message: 'boom' } });
    expect(lines[1].requestId).toBe(lines[0].requestId);
    expect(lines[1]).not.toHaveProperty('fixtureId');
    expect(lines[1]).not.toHaveProperty('err');
    expect(lines[1].severity).toBe('INFO');
  });
});
