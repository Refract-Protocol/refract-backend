// Covers the sandbox startup banner in src/main.ts: it must reach stderr when
// stdout is redirected, and appear exactly once on an interactive terminal.
jest.mock('./app.module', () => ({ AppModule: class AppModule {} }));
jest.mock('./config/configuration', () => ({
  isSandboxMode: () => ['true', '1', 'yes', 'on'].includes((process.env.SANDBOX_MODE ?? '').trim().toLowerCase()),
}));
jest.mock('./oracle/adapters/http-json', () => ({ destroyHttpJsonAgents: jest.fn() }));
jest.mock('@nestjs/core', () => ({
  // Stop bootstrap right after the banner; the rest of startup is out of scope.
  NestFactory: { create: jest.fn().mockRejectedValue(new Error('stop after banner')) },
}));

const BANNER_LINE = 'SANDBOX_MODE=true — oracle bootstrap skips the Postgres pool';

async function runMain(stdoutIsTty: boolean): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const originalTty = process.stdout.isTTY;
  Object.defineProperty(process.stdout, 'isTTY', { value: stdoutIsTty, configurable: true });
  const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    out.push(String(chunk));
    return true;
  });
  const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => {
    err.push(String(chunk));
    return true;
  });
  const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  });
  const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

  try {
    await new Promise<void>((resolve) => {
      jest.isolateModules(() => {
        require('./main');
      });
      // bootstrap() fails on the mocked NestFactory and calls process.exit.
      exitSpy.mockImplementation(((() => resolve()) as unknown) as never);
    });
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
    Object.defineProperty(process.stdout, 'isTTY', { value: originalTty, configurable: true });
  }
  return { stdout: out.join(''), stderr: err.join('\n') };
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('sandbox startup banner', () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env = { ...env, SANDBOX_MODE: 'true', PROCESS_ROLE: 'api' };
  });

  afterAll(() => {
    process.env = env;
  });

  it('writes the banner to stderr when stdout is redirected', async () => {
    const { stdout, stderr } = await runMain(false);
    expect(occurrences(stderr, BANNER_LINE)).toBe(1);
    expect(stdout).not.toContain('SANDBOX');
  });

  it('shows the banner exactly once on an interactive terminal', async () => {
    const { stdout, stderr } = await runMain(true);
    expect(occurrences(stdout + stderr, 'SANDBOX')).toBe(1);
  });

  it('prints no banner outside sandbox mode', async () => {
    process.env.SANDBOX_MODE = 'false';
    const { stdout, stderr } = await runMain(false);
    expect(stdout + stderr).not.toContain('SANDBOX');
  });
});
