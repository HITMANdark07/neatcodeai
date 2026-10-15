import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import {
  BUNDLED_SKILLS,
  installClaude,
  installSkills,
  mergeClaudeMd,
  resolveMcpBinaryPath,
  resolveSkillsTemplateDir,
  uninstallClaude,
  uninstallSkills,
} from './install.js';

const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const REAL_TEMPLATES = join(REPO_ROOT, 'packages', 'cli', 'templates', 'skills');

describe('installClaude', () => {
  let workDir: string;
  const fakeMcp = '/abs/path/to/mcp/dist/index.js';

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'neatcode-install-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  function readConfig(): Record<string, unknown> {
    return JSON.parse(readFileSync(join(workDir, '.mcp.json'), 'utf8'));
  }

  it('creates a new .mcp.json when none exists', () => {
    const result = installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    expect(result.created).toBe(true);
    expect(result.overwritten).toBe(false);
    expect(result.configPath).toBe(join(workDir, '.mcp.json'));

    const cfg = readConfig();
    expect(cfg).toEqual({
      mcpServers: {
        neatcode: { command: 'node', args: [fakeMcp] },
      },
    });
  });

  it('preserves other servers when merging into existing .mcp.json', () => {
    writeFileSync(
      join(workDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          other: { command: 'other-cmd', args: ['--flag'] },
        },
      }),
    );

    const result = installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    expect(result.created).toBe(false);
    expect(result.overwritten).toBe(false);

    const cfg = readConfig();
    expect(cfg).toEqual({
      mcpServers: {
        other: { command: 'other-cmd', args: ['--flag'] },
        neatcode: { command: 'node', args: [fakeMcp] },
      },
    });
  });

  it('preserves unrelated top-level keys', () => {
    writeFileSync(
      join(workDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {},
        someOtherSetting: { foo: 'bar' },
      }),
    );

    installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    const cfg = readConfig();
    expect(cfg.someOtherSetting).toEqual({ foo: 'bar' });
    expect((cfg.mcpServers as Record<string, unknown>).neatcode).toEqual({
      command: 'node',
      args: [fakeMcp],
    });
  });

  it('is idempotent and reports overwritten=true on re-run', () => {
    installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    const second = installClaude({
      targetDir: workDir,
      mcpBinaryPath: '/new/path/index.js',
    });
    expect(second.created).toBe(false);
    expect(second.overwritten).toBe(true);

    const cfg = readConfig();
    const servers = cfg.mcpServers as Record<string, { args: string[] }>;
    expect(servers.neatcode!.args).toEqual(['/new/path/index.js']);
  });

  it('reports mcpBinaryExists=false when the binary is missing', () => {
    const result = installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    expect(result.mcpBinaryExists).toBe(false);
  });

  it('throws when existing .mcp.json is malformed JSON', () => {
    writeFileSync(join(workDir, '.mcp.json'), '{not valid json');
    expect(() =>
      installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp }),
    ).toThrow(/Failed to parse/);
  });

  it('throws when existing .mcp.json is a JSON array', () => {
    writeFileSync(join(workDir, '.mcp.json'), '[]');
    expect(() =>
      installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp }),
    ).toThrow(/not a JSON object/);
  });

  it('throws when mcpServers is the wrong type', () => {
    writeFileSync(
      join(workDir, '.mcp.json'),
      JSON.stringify({ mcpServers: 'not-an-object' }),
    );
    expect(() =>
      installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp }),
    ).toThrow(/`mcpServers` is not a JSON object/);
  });
});

describe('resolveMcpBinaryPath', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'neatcode-resolve-')));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writePkg(dir: string, pkg: Record<string, unknown>): void {
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(dir, 'dist', 'index.js'), '');
  }
  const MCP_PKG = { name: '@neatcodeai/mcp', bin: { 'neatcode-mcp': './dist/index.js' } };

  it('resolves mcp nested under the CLI (fresh `npm i -g @neatcodeai/cli`)', () => {
    const cliDir = join(root, 'node_modules', '@neatcodeai', 'cli');
    const mcpDir = join(cliDir, 'node_modules', '@neatcodeai', 'mcp');
    writePkg(cliDir, { name: '@neatcodeai/cli' });
    writePkg(mcpDir, MCP_PKG);
    const cliUrl = pathToFileURL(join(cliDir, 'dist', 'index.js')).href;
    expect(resolveMcpBinaryPath(cliUrl)).toBe(join(mcpDir, 'dist', 'index.js'));
  });

  it('resolves mcp hoisted next to the CLI', () => {
    const cliDir = join(root, 'node_modules', '@neatcodeai', 'cli');
    const mcpDir = join(root, 'node_modules', '@neatcodeai', 'mcp');
    writePkg(cliDir, { name: '@neatcodeai/cli' });
    writePkg(mcpDir, MCP_PKG);
    const cliUrl = pathToFileURL(join(cliDir, 'dist', 'index.js')).href;
    expect(resolveMcpBinaryPath(cliUrl)).toBe(join(mcpDir, 'dist', 'index.js'));
  });

  it('resolves to packages/mcp/dist/index.js in the monorepo', () => {
    const cliUrl = pathToFileURL(join(REPO_ROOT, 'packages', 'cli', 'dist', 'index.js')).href;
    expect(resolveMcpBinaryPath(cliUrl)).toBe(
      join(REPO_ROOT, 'packages', 'mcp', 'dist', 'index.js'),
    );
  });
});

describe('CLAUDE.md merge', () => {
  let workDir: string;
  const fakeMcp = '/abs/path/to/mcp/dist/index.js';

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'neatcode-claudemd-'));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  function readClaudeMd(): string {
    return readFileSync(join(workDir, 'CLAUDE.md'), 'utf8');
  }

  it('install creates CLAUDE.md when none exists (default --instructions on)', () => {
    const r = installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    expect(r.claudeMd.action).toBe('created');
    const content = readClaudeMd();
    expect(content).toContain('<!-- neatcode:start -->');
    expect(content).toContain('<!-- neatcode:end -->');
    expect(content).toContain('propose_rule_from_prompt');
  });

  it('install appends block while preserving existing CLAUDE.md content', () => {
    const prior = '# My Project\n\nSome existing instructions here.\n';
    writeFileSync(join(workDir, 'CLAUDE.md'), prior);
    const r = installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    expect(r.claudeMd.action).toBe('appended');
    const content = readClaudeMd();
    expect(content).toContain('# My Project');
    expect(content).toContain('Some existing instructions here.');
    expect(content).toContain('<!-- neatcode:start -->');
  });

  it('re-running install updates the same delimited block (no duplication)', () => {
    installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    const second = installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    expect(second.claudeMd.action).toBe('updated');
    const content = readClaudeMd();
    const startCount = (content.match(/<!-- neatcode:start -->/g) ?? []).length;
    const endCount = (content.match(/<!-- neatcode:end -->/g) ?? []).length;
    expect(startCount).toBe(1);
    expect(endCount).toBe(1);
  });

  it('--no-instructions skips the CLAUDE.md write', () => {
    const r = installClaude({
      targetDir: workDir,
      mcpBinaryPath: fakeMcp,
      withInstructions: false,
    });
    expect(r.claudeMd.action).toBe('skipped');
    expect(existsSync(join(workDir, 'CLAUDE.md'))).toBe(false);
  });

  it('mergeClaudeMd is callable directly and idempotent', () => {
    const a = mergeClaudeMd(workDir);
    expect(a.action).toBe('created');
    const b = mergeClaudeMd(workDir);
    expect(b.action).toBe('updated');
    const content = readClaudeMd();
    const startCount = (content.match(/<!-- neatcode:start -->/g) ?? []).length;
    expect(startCount).toBe(1);
  });
});

describe('uninstallClaude', () => {
  let workDir: string;
  const fakeMcp = '/abs/path/to/mcp/dist/index.js';

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'neatcode-uninstall-'));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('removes neatcode entry from .mcp.json but preserves other servers', () => {
    // Set up: an .mcp.json with both neatcode and another entry.
    writeFileSync(
      join(workDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          neatcode: { command: 'node', args: [fakeMcp] },
          other: { command: 'node', args: ['/other'] },
        },
      }),
    );
    const r = uninstallClaude({ targetDir: workDir });
    expect(r.mcp.action).toBe('removed');
    const cfg = JSON.parse(readFileSync(join(workDir, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(cfg.mcpServers).toHaveProperty('other');
    expect(cfg.mcpServers).not.toHaveProperty('neatcode');
  });

  it('removes the delimited block from CLAUDE.md but preserves the rest', () => {
    const prior = '# My Project\n\nSome existing notes.\n';
    writeFileSync(join(workDir, 'CLAUDE.md'), prior);
    installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    const r = uninstallClaude({ targetDir: workDir });
    expect(r.claudeMd.action).toBe('removed');
    const content = readFileSync(join(workDir, 'CLAUDE.md'), 'utf8');
    expect(content).toContain('# My Project');
    expect(content).toContain('Some existing notes.');
    expect(content).not.toContain('<!-- neatcode:start -->');
    expect(content).not.toContain('propose_rule_from_prompt');
  });

  it('uninstall is idempotent — second run reports nothing to remove', () => {
    installClaude({ targetDir: workDir, mcpBinaryPath: fakeMcp });
    uninstallClaude({ targetDir: workDir });
    const second = uninstallClaude({ targetDir: workDir });
    expect(second.mcp.action).toBe('not-present');
    // CLAUDE.md was created by install, so it still exists (now empty of block)
    expect(['not-present', 'no-file']).toContain(second.claudeMd.action);
  });

  it('handles a repo with no .mcp.json and no CLAUDE.md cleanly', () => {
    const r = uninstallClaude({ targetDir: workDir });
    expect(r.mcp.action).toBe('no-config');
    expect(r.claudeMd.action).toBe('no-file');
  });
});

describe('skills install / uninstall', () => {
  let workDir: string;
  const fakeMcp = '/abs/path/to/mcp/dist/index.js';

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'neatcode-skills-'));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  function readSkill(name: string): string {
    return readFileSync(join(workDir, '.claude', 'skills', name, 'SKILL.md'), 'utf8');
  }

  it('BUNDLED_SKILLS list matches the templates directory on disk', () => {
    expect(BUNDLED_SKILLS.length).toBe(10);
    for (const name of BUNDLED_SKILLS) {
      const path = join(REAL_TEMPLATES, name, 'SKILL.md');
      expect(existsSync(path), `template missing: ${path}`).toBe(true);
    }
  });

  it('installSkills writes all 9 SKILL.md files on a fresh repo', () => {
    const r = installSkills(workDir, REAL_TEMPLATES);
    expect(r.created.sort()).toEqual([...BUNDLED_SKILLS].sort());
    expect(r.preserved).toEqual([]);
    expect(r.action).toBe('installed');
    for (const name of BUNDLED_SKILLS) {
      const content = readSkill(name);
      expect(content).toMatch(/^---/);
      expect(content).toContain(`name: ${name}`);
    }
  });

  it('installSkills is idempotent — second run reports nothing new and does not touch files', () => {
    installSkills(workDir, REAL_TEMPLATES);
    const second = installSkills(workDir, REAL_TEMPLATES);
    expect(second.created).toEqual([]);
    expect(second.preserved).toEqual([]);
  });

  it('preserves user-customized SKILL.md content', () => {
    installSkills(workDir, REAL_TEMPLATES);
    const customPath = join(workDir, '.claude', 'skills', 'tdd', 'SKILL.md');
    writeFileSync(customPath, '# my custom tdd skill\n');

    const second = installSkills(workDir, REAL_TEMPLATES);
    expect(second.preserved).toContain('tdd');
    expect(readFileSync(customPath, 'utf8')).toBe('# my custom tdd skill\n');
  });

  it('uninstallSkills removes only the bundled (untouched) skill files', () => {
    installSkills(workDir, REAL_TEMPLATES);
    const customPath = join(workDir, '.claude', 'skills', 'tdd', 'SKILL.md');
    writeFileSync(customPath, '# customized\n');

    const r = uninstallSkills(workDir, REAL_TEMPLATES);
    expect(r.removed.length).toBe(BUNDLED_SKILLS.length - 1);
    expect(r.preserved).toEqual(['tdd']);
    expect(r.action).toBe('partial');
    expect(existsSync(customPath)).toBe(true);
    expect(
      existsSync(join(workDir, '.claude', 'skills', 'brainstorming', 'SKILL.md')),
    ).toBe(false);
  });

  it('uninstallSkills handles no-skills repo cleanly', () => {
    const r = uninstallSkills(workDir, REAL_TEMPLATES);
    expect(r.action).toBe('no-skills');
    expect(r.removed).toEqual([]);
    expect(r.preserved).toEqual([]);
  });

  it('uninstallSkills prunes empty skill directories', () => {
    installSkills(workDir, REAL_TEMPLATES);
    uninstallSkills(workDir, REAL_TEMPLATES);
    for (const name of BUNDLED_SKILLS) {
      expect(
        existsSync(join(workDir, '.claude', 'skills', name)),
        `${name} dir should be pruned`,
      ).toBe(false);
    }
  });

  it('preserves additional files alongside SKILL.md when uninstalling', () => {
    installSkills(workDir, REAL_TEMPLATES);
    const stashedNote = join(workDir, '.claude', 'skills', 'brainstorming', 'NOTES.md');
    writeFileSync(stashedNote, 'private notes\n');

    uninstallSkills(workDir, REAL_TEMPLATES);
    expect(existsSync(stashedNote)).toBe(true);
    // SKILL.md gone, dir kept because of NOTES.md
    expect(
      existsSync(join(workDir, '.claude', 'skills', 'brainstorming', 'SKILL.md')),
    ).toBe(false);
  });

  it('installClaude wires skills install when withInstructions and skillsTemplateDir are set', () => {
    const r = installClaude({
      targetDir: workDir,
      mcpBinaryPath: fakeMcp,
      skillsTemplateDir: REAL_TEMPLATES,
    });
    expect(r.skills.action).toBe('installed');
    expect(r.skills.created.length).toBe(BUNDLED_SKILLS.length);
  });

  it('installClaude --no-instructions skips skill copy', () => {
    const r = installClaude({
      targetDir: workDir,
      mcpBinaryPath: fakeMcp,
      withInstructions: false,
      skillsTemplateDir: REAL_TEMPLATES,
    });
    expect(r.skills.action).toBe('skipped');
    expect(existsSync(join(workDir, '.claude', 'skills'))).toBe(false);
  });

  it('uninstallClaude removes skills when skillsTemplateDir is supplied', () => {
    installClaude({
      targetDir: workDir,
      mcpBinaryPath: fakeMcp,
      skillsTemplateDir: REAL_TEMPLATES,
    });
    const r = uninstallClaude({ targetDir: workDir, skillsTemplateDir: REAL_TEMPLATES });
    expect(r.skills.action).toBe('removed');
    expect(r.skills.removed.length).toBe(BUNDLED_SKILLS.length);
  });

  it('throws if a bundled skill template is missing', () => {
    const stubDir = mkdtempSync(join(tmpdir(), 'neatcode-stub-templates-'));
    try {
      // Create only some of the expected skills; installer should fail loudly.
      mkdirSync(join(stubDir, 'brainstorming'), { recursive: true });
      writeFileSync(join(stubDir, 'brainstorming', 'SKILL.md'), '# stub\n');
      expect(() => installSkills(workDir, stubDir)).toThrow(/Bundled skill template missing/);
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
    }
  });
});

describe('resolveSkillsTemplateDir', () => {
  it('resolves to packages/cli/templates/skills next to the dist binary', () => {
    const cliUrl = 'file:///Users/shekhar/Desktop/neatcode/packages/cli/dist/index.js';
    const dir = resolveSkillsTemplateDir(cliUrl);
    expect(dir).toBe(
      '/Users/shekhar/Desktop/neatcode/packages/cli/templates/skills',
    );
  });
});
