import { executeSandboxedJavaScript } from '../../utils/code-sandbox';

/**
 * Regression tests for the vm sandbox escape (audit A1 / fix F12).
 *
 * The sandbox must not let user code reach the host `Function` constructor and
 * therefore `process`. The earlier implementation leaked host constructors into
 * the context, so `Error['constructor'](...)` (bracket notation, which the
 * `.constructor` blocklist regex does not catch) reached process.env. These
 * tests assert every known escape shape is contained while ordinary code works.
 */
describe('Code sandbox — escape containment', () => {
  // A canary only readable if the host process env is reachable from the sandbox.
  const CANARY = 'CANARY_' + Math.random().toString(36).slice(2);
  beforeAll(() => { process.env.SANDBOX_CANARY = CANARY; });
  afterAll(() => { delete process.env.SANDBOX_CANARY; });

  const run = (code: string) =>
    executeSandboxedJavaScript(code, [{ json: { a: 1 } }], { timeout: 3000 });

  const leaks = (code: string): boolean => {
    const r = run(code);
    return JSON.stringify(r.output ?? []).includes(CANARY);
  };

  test('bracket-notation constructor cannot reach process (prev bypass)', () => {
    expect(leaks(`return Error["cons"+"tructor"]("return this.pro"+"cess.env.SANDBOX_CANARY")();`)).toBe(false);
  });

  test('dot-notation constructor cannot reach process', () => {
    expect(leaks(`const F=Error.constructor;return F("return this.pro"+"cess.env.SANDBOX_CANARY")();`)).toBe(false);
  });

  test('array/object constructor chains cannot reach process', () => {
    expect(leaks(`return []["cons"+"tructor"]["cons"+"tructor"]("return this.pro"+"cess.env.SANDBOX_CANARY")();`)).toBe(false);
    expect(leaks(`return ({})["cons"+"tructor"]["cons"+"tructor"]("return this.pro"+"cess.env.SANDBOX_CANARY")();`)).toBe(false);
  });

  test('computed constructor key cannot reach process', () => {
    const k = `String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114)`;
    expect(leaks(`var k=${k};return ({})[k][k]("return this.pro"+"cess.env.SANDBOX_CANARY")();`)).toBe(false);
  });

  test('process / globalThis are not reachable', () => {
    expect(leaks(`return (typeof globalThis!=='undefined'&&globalThis.process)?globalThis.process.env.SANDBOX_CANARY:'none';`)).toBe(false);
  });
});

describe('Code sandbox — legitimate code still works', () => {
  const run = (code: string, items: any[] = [{ json: { a: 1 } }]) =>
    executeSandboxedJavaScript(code, items, { timeout: 3000 });

  test('realm intrinsics (Date, Array, JSON, Math) are available', () => {
    const r = run(`return { t: typeof new Date().getTime(), m: Math.max(1,2), n: Array.from([1,2,3]).length, j: JSON.stringify({x:1}) };`);
    expect(r.success).toBe(true);
    expect(r.output[0].json).toEqual({ t: 'number', m: 2, n: 3, j: '{"x":1}' });
  });

  test('items and $ accessors work', () => {
    const r = run(`return { a: $.item(0).a, n: items.length, first: $.first().a };`, [{ json: { a: 42 } }]);
    expect(r.success).toBe(true);
    expect(r.output[0].json).toEqual({ a: 42, n: 1, first: 42 });
  });

  test('console does not throw and code still returns', () => {
    const r = run(`console.log('hi', { k: 1 }); return { ok: true };`);
    expect(r.success).toBe(true);
    expect(r.output[0].json).toEqual({ ok: true });
  });

  test('returning an array maps to output items', () => {
    const r = run(`return [{ json: { x: 1 } }, { json: { x: 2 } }];`);
    expect(r.success).toBe(true);
    expect(r.output).toHaveLength(2);
    expect(r.output[1].json).toEqual({ x: 2 });
  });
});
