const fs = require('fs');
const os = require('os');
const path = require('path');

describe('lib/config coverage env mapping', () => {
  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();

    delete process.env.SCRY_COVERAGE_ENABLED;
    delete process.env.SCRY_COVERAGE_FAIL_ON_THRESHOLD;
    delete process.env.SCRY_COVERAGE_BASE;
    delete process.env.SCRY_COVERAGE_REPORT;
  });

  function mockNoConfigFile() {
    const realFs = jest.requireActual('fs');

    jest.doMock('fs', () => ({
      ...realFs,
      existsSync: jest.fn((p) => {
        if (typeof p === 'string' && p.endsWith('.storybook-deployer.json')) return false;
        return realFs.existsSync(p);
      }),
      readFileSync: jest.fn((...args) => realFs.readFileSync(...args)),
    }));
  }

  test('coverage defaults to true', () => {
    mockNoConfigFile();
    const { loadConfig } = require('../lib/config.js');

    const cfg = loadConfig({ dir: './storybook-static' });

    expect(cfg.coverage).toBe(true);
    expect(cfg.coverageFailOnThreshold).toBe(false);
    expect(cfg.coverageBase).toBe('main');
  });

  test('SCRY_COVERAGE_ENABLED=false disables coverage', () => {
    mockNoConfigFile();
    process.env.SCRY_COVERAGE_ENABLED = 'false';

    const { loadConfig } = require('../lib/config.js');
    const cfg = loadConfig({ dir: './storybook-static' });

    expect(cfg.coverage).toBe(false);
  });

  test('SCRY_COVERAGE_FAIL_ON_THRESHOLD=true enables fail on threshold', () => {
    mockNoConfigFile();
    process.env.SCRY_COVERAGE_FAIL_ON_THRESHOLD = 'true';

    const { loadConfig } = require('../lib/config.js');
    const cfg = loadConfig({ dir: './storybook-static' });

    expect(cfg.coverageFailOnThreshold).toBe(true);
  });

  test('SCRY_COVERAGE_BASE sets coverageBase', () => {
    mockNoConfigFile();
    process.env.SCRY_COVERAGE_BASE = 'develop';

    const { loadConfig } = require('../lib/config.js');
    const cfg = loadConfig({ dir: './storybook-static' });

    expect(cfg.coverageBase).toBe('develop');
  });
});

// The default used to be a made-up address, https://api.default-service.com/v1, so any command
// with no address set failed with ENOTFOUND. Old config files can still hold it.
describe('lib/config upload address', () => {
  const PLACEHOLDER_ADDRESS = 'https://api.default-service.com/v1';
  const REAL_ADDRESS = 'https://storybook-deployment-service.epinnock.workers.dev';
  const CUSTOM_ADDRESS = 'https://uploads.example.test';

  const ADDRESS_VARIABLES = ['SCRY_API_URL', 'STORYBOOK_DEPLOYER_API_URL'];
  const originalEnvironment = process.env;
  const originalFolder = process.cwd();
  let projectFolder;
  let warn;

  beforeEach(() => {
    jest.dontMock('fs'); // The tests above replace fs, and that outlives them.
    jest.resetModules();
    process.env = { ...originalEnvironment };
    ADDRESS_VARIABLES.forEach((name) => delete process.env[name]);

    projectFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'scry-config-'));
    process.chdir(projectFolder);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(originalFolder);
    process.env = originalEnvironment;
    fs.rmSync(projectFolder, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  function saveConfigFile(config) {
    fs.writeFileSync(path.join(projectFolder, '.storybook-deployer.json'), JSON.stringify(config));
  }

  function loadApiUrl(cliArgs = {}) {
    const { loadConfig } = require('../lib/config.js');
    return loadConfig(cliArgs).apiUrl;
  }

  test('uses the real upload address when none is set', () => {
    expect(loadApiUrl()).toBe(REAL_ADDRESS);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a new config file is saved with the real upload address', () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const { createDefaultConfig, getConfigFilePath } = require('../lib/config.js');

    createDefaultConfig();

    const savedConfig = JSON.parse(fs.readFileSync(getConfigFilePath(), 'utf8'));
    expect(savedConfig.apiUrl).toBe(REAL_ADDRESS);
  });

  test.each([
    ['as it was saved', PLACEHOLDER_ADDRESS],
    ['without its path', 'https://api.default-service.com'],
    ['with a slash at the end', 'https://api.default-service.com/v1/'],
  ])('replaces a placeholder in an old config file, %s', (_description, savedAddress) => {
    saveConfigFile({ apiUrl: savedAddress });

    expect(loadApiUrl()).toBe(REAL_ADDRESS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(savedAddress);
  });

  test('replaces a placeholder given as an environment variable or a flag', () => {
    process.env.SCRY_API_URL = PLACEHOLDER_ADDRESS;
    expect(loadApiUrl()).toBe(REAL_ADDRESS);

    delete process.env.SCRY_API_URL;
    expect(loadApiUrl({ apiUrl: PLACEHOLDER_ADDRESS })).toBe(REAL_ADDRESS);
  });

  test("keeps the user's own address from the config file, environment or flag", () => {
    saveConfigFile({ apiUrl: CUSTOM_ADDRESS });
    expect(loadApiUrl()).toBe(CUSTOM_ADDRESS);

    saveConfigFile({ apiUrl: PLACEHOLDER_ADDRESS });
    process.env.SCRY_API_URL = CUSTOM_ADDRESS;
    expect(loadApiUrl()).toBe(CUSTOM_ADDRESS);

    delete process.env.SCRY_API_URL;
    expect(loadApiUrl({ apiUrl: CUSTOM_ADDRESS })).toBe(CUSTOM_ADDRESS);

    expect(warn).not.toHaveBeenCalled();
  });

  test('init and every other command share one default address', () => {
    const { DEFAULT_API_URL, DEFAULT_CONFIG } = require('../lib/config.js');
    const cliSource = fs.readFileSync(path.join(__dirname, '..', 'bin', 'cli.js'), 'utf8');

    expect(DEFAULT_API_URL).toBe(REAL_ADDRESS);
    expect(DEFAULT_CONFIG.apiUrl).toBe(DEFAULT_API_URL);
    expect(cliSource).toContain('default: DEFAULT_API_URL');
    expect(cliSource).not.toContain(REAL_ADDRESS);
  });
});
